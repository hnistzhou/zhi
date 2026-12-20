import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore } from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import {
  type ConsolidationExtractionPayload,
  type LlmClient,
  applyConsolidation,
  assembleFirstTurnPreRecall,
  assembleStartupContext,
  captureHookEvent,
  consolidate,
  createHarnessLlmResolver,
  createHostCliLlmClient,
  getScheduleStatus,
  installSchedule,
  loadProfileCandidates,
  prepareConsolidation,
  readPlistContent,
  rememberItem,
  uninstallSchedule,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "zhi-loop-test-"));
  tempDirs.push(home);
  const store = ZhiStore.openLocal(home);
  await store.init();
  const index = ZhiIndex.openForStore(store);
  await index.reindex(store);
  return { home, store, index };
}

afterEach(async () => {
  delete process.env.ZHI_CAPTURE_DISABLED;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Loop Slice A: HostCliLlmRunner & anti-recursion guard", () => {
  test("invokes codex-exec with read-only ephemeral flags + ZHI_CAPTURE_DISABLED=1 and falls back to dsh-headless", async () => {
    const calls: Array<{ bin: string; args: string[]; captureDisabled: string | undefined }> = [];

    const client = createHostCliLlmClient({
      runners: ["codex-exec", "dsh-headless"],
      executor: async (input) => {
        calls.push({
          bin: path.basename(input.bin),
          args: input.args,
          captureDisabled: input.env.ZHI_CAPTURE_DISABLED,
        });
        if (calls.length === 1) {
          throw new Error("simulated codex timeout");
        }
        return {
          stdout: '```json\n{"daily_summary":"Done","items":[]}\n```',
          stderr: "",
        };
      },
    });

    const result = await client.completeJson<ConsolidationExtractionPayload>(
      "sys",
      "user",
    );
    expect(result.daily_summary).toBe("Done");
    expect(calls.length).toBe(2);

    // First call was codex exec with strict safety flags & anti-recursion env
    expect(calls[0]!.args).toContain("exec");
    expect(calls[0]!.args).toContain("--ephemeral");
    expect(calls[0]!.args).toContain("--sandbox");
    expect(calls[0]!.args).toContain("read-only");
    expect(calls[0]!.args).toContain("--ignore-user-config");
    expect(calls[0]!.args).toContain("--output-schema");
    expect(calls[0]!.captureDisabled).toBe("1");

    // Second call fell back cleanly to dsh --profile headless with anti-recursion env
    expect(calls[1]!.args[0]).toBe("--profile");
    expect(calls[1]!.args[1]).toBe("headless");
    expect(calls[1]!.args).toContain("--approval-policy");
    expect(calls[1]!.captureDisabled).toBe("1");
  });

  test("opencode-run parses NDJSON text events with ZHI_CAPTURE_DISABLED=1", async () => {
    const calls: Array<{ bin: string; args: string[]; captureDisabled: string | undefined }> = [];

    const client = createHostCliLlmClient({
      runners: ["opencode-run"],
      executor: async (input) => {
        calls.push({
          bin: path.basename(input.bin),
          args: input.args,
          captureDisabled: input.env.ZHI_CAPTURE_DISABLED,
        });
        const ndjson = [
          JSON.stringify({ type: "step_start", timestamp: 1 }),
          JSON.stringify({
            type: "text",
            part: { text: '{"daily_summary":"OpenCode summary","items":[]}' },
          }),
          JSON.stringify({ type: "step_finish", timestamp: 2 }),
        ].join("\n");
        return { stdout: ndjson, stderr: "" };
      },
    });

    const res = await client.completeJson<ConsolidationExtractionPayload>("sys", "usr");
    expect(res.daily_summary).toBe("OpenCode summary");
    expect(calls.length).toBe(1);
    expect(calls[0]!.args).toContain("run");
    expect(calls[0]!.args).toContain("--archived");
    expect(calls[0]!.args).toContain("--format");
    expect(calls[0]!.args).toContain("json");
    expect(calls[0]!.captureDisabled).toBe("1");
  });

  test("source-affinity bucketing isolates failures, defers antigravity in-host, and auto-promotes cross-harness via prepare/apply", async () => {
    const { store, index } = await makeFixture();
    try {
      await store.saveConfig({
        ...(await store.getConfig()),
        models: {
          extract: {
            provider: "host",
            base_url: "",
            model: "host-default",
            api_key_env: "",
            runners: ["opencode-run", "dsh-headless", "codex-exec"],
            harness_runners: {
              codex: "codex-exec",
              dsh: "dsh-headless",
              opencode: "opencode-run",
              antigravity: "in-host",
            },
          },
          consolidate: {
            provider: "host",
            base_url: "",
            model: "host-default",
            api_key_env: "",
            runners: ["opencode-run", "dsh-headless", "codex-exec"],
            harness_runners: {
              codex: "codex-exec",
              dsh: "dsh-headless",
              opencode: "opencode-run",
              antigravity: "in-host",
            },
          },
          embed: null,
        },
      });

      // Capture 3 separate harness sessions
      await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "dsh-s1",
        scope: "space:zhi",
        text: "技术回复请结论先行，命令放后面。",
      });
      await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "codex-s1",
        scope: "space:zhi",
        text: "Codex private debugging session.",
      });
      await captureHookEvent(store, {
        harness: "antigravity",
        event: "Stop",
        sessionId: "agy-s1",
        scope: "space:zhi",
        text: "写技术回复先给结论，不要客套。",
      });

      const calledRunners: string[] = [];
      const resolver = createHarnessLlmResolver(
        (await store.getConfig()).models.consolidate,
        {
          executor: async (input) => {
            const bin = path.basename(input.bin);
            calledRunners.push(bin);

            // Simulate Codex out-of-quota failure
            if (bin === "codex") {
              throw new Error("429 quota exceeded");
            }

            // DSH succeeds and extracts preference candidate #1
            if (bin === "dsh") {
              const promptText = input.stdin ?? "";
              // Privacy invariant: DSH must NEVER see Codex or Antigravity transcripts
              expect(promptText).not.toContain("Codex private debugging session");
              expect(promptText).not.toContain("写技术回复先给结论");
              const rawMatch = /\[(raw:[0-9A-Z]+)\]/.exec(promptText);
              const rawRef = rawMatch?.[1] ?? "";
              return {
                stdout: JSON.stringify({
                  daily_summary: "DSH session summary",
                  items: [
                    {
                      title: "技术回复结论先行",
                      content: "技术回复先给结论，命令放后面。",
                      scope: "personal",
                      kind: "preference",
                      entities: [],
                      supersedes: [],
                      sources: [rawRef],
                      ttl_days: null,
                    },
                  ],
                }),
                stderr: "",
              };
            }

            throw new Error(`Unexpected runner invoked: ${bin}`);
          },
        },
      );

      // Nightly unattended consolidate runs all buckets independently
      const nightly = await consolidate(store, index, {
        mode: "daily",
        llmResolver: resolver,
        now: new Date("2026-12-19T23:00:00Z"),
      });

      // DSH succeeded, Codex failed independently, Antigravity was deferred in-host
      expect(nightly.processedHarnesses).toEqual(["dsh"]);
      expect(nightly.failedHarnesses.codex).toContain("429 quota exceeded");
      expect(nightly.deferredHarnesses.antigravity).toBe(1);
      expect(nightly.candidateRecorded).toBe(1);
      expect(nightly.autoPromotedPreferences).toEqual([]);

      // Only DSH inbox file was removed; Codex (failed) & Antigravity (deferred) remain safely queued
      const remainingInbox = (await store.storage.list("staging/inbox")).map((f) => f.path);
      expect(remainingInbox.length).toBe(2);
      expect(remainingInbox.some((p) => p.includes("codex"))).toBe(true);
      expect(remainingInbox.some((p) => p.includes("antigravity"))).toBe(true);
      expect(remainingInbox.some((p) => p.includes("dsh"))).toBe(false);

      // Startup context inside Antigravity now reminds the user of 1 pending session
      const agyCtxBefore = await assembleStartupContext(store, {
        currentSpace: "space:zhi",
        harness: "antigravity",
        now: new Date("2026-12-20T09:00:00Z"),
      });
      expect(agyCtxBefore.pendingConsolidationCount).toBe(1);
      expect(agyCtxBefore.text).toContain("Pending Consolidation");
      expect(agyCtxBefore.text).toContain("consolidate_prepare");

      // User runs /zhi-consolidate inside Antigravity: prepare -> Gemini extracts -> apply
      const prepared = await prepareConsolidation(store, index, {
        harness: "antigravity",
        now: new Date("2026-12-20T09:05:00Z"),
      });
      expect(prepared.inboxFiles.length).toBe(1);
      expect(prepared.rawIds.length).toBe(1);
      expect(prepared.userPrompt).toContain("写技术回复先给结论");
      expect(prepared.userPrompt).toContain("技术回复结论先行"); // existing candidate hint injected
      expect(prepared.userPrompt).not.toContain("Codex private debugging session");

      const applied = await applyConsolidation(
        store,
        index,
        {
          daily_summary: "Antigravity in-host summary",
          items: [
            {
              title: "技术回复结论先行",
              content: "所有技术回复先给结论，不写客套。",
              scope: "personal",
              kind: "preference",
              sources: [`raw:${prepared.rawIds[0]}`],
            },
          ],
        },
        {
          harness: "antigravity",
          now: new Date("2026-12-20T09:05:30Z"),
        },
      );

      // Cross-harness merge (Day 1 DSH + Day 2 Antigravity) auto-promotes to profile/preferences.md!
      expect(applied.processedHarnesses).toEqual(["antigravity"]);
      expect(applied.autoPromotedPreferences).toContain("技术回复结论先行");
      expect((await loadProfileCandidates(store)).length).toBe(0);

      const prefs = await store.storage.read("profile/preferences.md");
      expect(prefs?.content).toContain("技术回复结论先行");
      expect(prefs?.content).toContain("auto-promoted");

      // After apply, Antigravity startup reminder disappears while Codex's failed inbox is untouched
      const agyCtxAfter = await assembleStartupContext(store, {
        currentSpace: "space:zhi",
        harness: "antigravity",
        now: new Date("2026-12-20T09:10:00Z"),
      });
      expect(agyCtxAfter.pendingConsolidationCount).toBe(0);
      expect(agyCtxAfter.text).not.toContain("Pending Consolidation");

      const finalInbox = (await store.storage.list("staging/inbox")).map((f) => f.path);
      expect(finalInbox.length).toBe(1);
      expect(finalInbox[0]).toContain("codex");

      // Default mapping treats both antigravity and dsh as in-host for cross-user stability
      const defaultResolver = createHarnessLlmResolver({
        provider: "host",
        base_url: "",
        model: "host-default",
        api_key_env: "",
      });
      expect(defaultResolver("antigravity").mode).toBe("in-host");
      expect(defaultResolver("dsh").mode).toBe("in-host");
      expect(defaultResolver("codex").mode).toBe("llm");
      expect(defaultResolver("opencode").mode).toBe("llm");
    } finally {
      index.close();
    }
  });

  test("captureHookEvent skips immediately when ZHI_CAPTURE_DISABLED=1", async () => {
    const { store, index } = await makeFixture();
    try {
      process.env.ZHI_CAPTURE_DISABLED = "1";
      const res = await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "recursive-loop",
        scope: "space:zhi",
        text: "Should never be captured during consolidation",
      });
      expect(res.captured).toBe(false);
      expect(res.skippedReason).toBe("capture_disabled_env");
    } finally {
      index.close();
    }
  });

  test("captureHookEvent preserves full long turns untruncated, filters tool/maintenance/shell noise, and keeps short preferences", async () => {
    const { store, index } = await makeFixture();
    try {
      // 1. Long 12,000-char architecture turn must NOT be truncated at 2500 chars
      const longTailMarker = "FINAL_ARCHITECTURE_DECISION_MARKER_2026";
      const longTurn = `User: 设计 AI Agent 架构文章大纲\n\nAssistant: ${"架构背景分析。".repeat(1800)}\n${longTailMarker}`;
      expect(longTurn.length).toBeGreaterThan(10_000);
      const longRes = await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "long-arch",
        scope: "personal",
        role: "assistant",
        text: longTurn,
      });
      expect(longRes.captured).toBe(true);
      const savedSnap = await store.storage.read(longRes.inboxPath!);
      expect(savedSnap?.content).toContain(longTailMarker);

      // 2. Filter tool events, /zhi-garden maintenance turns, and mechanical `git pull`
      const toolRes = await captureHookEvent(store, {
        harness: "codex",
        event: "PostToolUse",
        sessionId: "s-noise",
        scope: "space:zhi",
        role: "tool",
        toolName: "bash",
        text: "huge raw tool output",
      });
      expect(toolRes.captured).toBe(false);
      expect(toolRes.skippedReason).toBe("tool_event");

      const reviewRes = await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "s-noise",
        scope: "personal",
        role: "assistant",
        text: "User: 帮我运行 `/zhi-review`，先看驾驶舱\n\nAssistant: 驾驶舱已刷新，冲突 0。",
      });
      expect(reviewRes.captured).toBe(false);
      expect(reviewRes.skippedReason).toBe("maintenance_meta_turn");

      const gitPullRes = await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "s-noise",
        scope: "space:t3code",
        role: "assistant",
        text: "User: git pull\n\nAssistant: Already up to date.",
      });
      expect(gitPullRes.captured).toBe(false);
      expect(gitPullRes.skippedReason).toBe("low_signal_command");

      // 3. Short high-signal user preference MUST be preserved
      const shortPrefRes = await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "s-pref",
        scope: "personal",
        role: "assistant",
        text: "User: 以后直接给结论，不要恭维开场\n\nAssistant: 收到，后续直接给结论。",
      });
      expect(shortPrefRes.captured).toBe(true);
    } finally {
      index.close();
    }
  });

  test("consolidate and prepareConsolidation batch >60K char buckets without dropping tail conclusions and inject existing spaces", async () => {
    const { store, index } = await makeFixture();
    try {
      // Seed an existing topic space so buildConsolidationUserPrompt surfaces it
      await store.storage.write(
        "wiki/spaces/ai-engineering/_index.md",
        "---\nid: 01MA7DF9FQTW8T2TKDZBMBDHX6\nuri: zhi://space/ai-engineering/index\nscope: space:ai-engineering\nkind: index\nstatus: active\npinned: true\nttl_days: null\nsupersedes: []\nsuperseded_by: null\nsources: []\nentities: []\ncreated_at: 2026-12-19T00:00:00Z\nupdated_at: 2026-12-19T00:00:00Z\nlast_ai_hash: null\n---\n\n# Space: ai-engineering\n",
      );

      // Two large 35,000-char sessions (> 60K combined -> must split into 2 batches)
      const tail1 = "BATCH_ONE_TAIL_CONCLUSION";
      const tail2 = "BATCH_TWO_TAIL_CONCLUSION";
      await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "big-1",
        scope: "personal",
        role: "assistant",
        text: `User: Session 1\n\nAssistant: ${"A".repeat(34_000)}\n${tail1}`,
        timestamp: "2026-12-19T10:00:00.000Z",
      });
      await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "big-2",
        scope: "personal",
        role: "assistant",
        text: `User: Session 2\n\nAssistant: ${"B".repeat(34_000)}\n${tail2}`,
        timestamp: "2026-12-19T11:00:00.000Z",
      });

      // Verify prepareConsolidation takes 1 batch and reports remainingInboxCount = 1
      const prepared = await prepareConsolidation(store, index, { harness: "codex" });
      expect(prepared.inboxFiles.length).toBe(1);
      expect(prepared.remainingInboxCount).toBe(1);
      expect(prepared.userPrompt).toContain(tail1);
      expect(prepared.userPrompt).toContain("space:ai-engineering");

      // Verify unattended consolidate processes BOTH batches sequentially (2 LLM calls)
      const seenPrompts: string[] = [];
      const mockLlm: LlmClient = {
        async completeJson<T>(_sys: string, userPrompt: string): Promise<T> {
          seenPrompts.push(userPrompt);
          return { daily_summary: "- Batch processed.", items: [] } as T;
        },
      };
      const report = await consolidate(store, index, {
        mode: "daily",
        llm: mockLlm,
        now: new Date("2026-12-19T23:00:00Z"),
      });
      expect(seenPrompts.length).toBe(2);
      expect(seenPrompts[0]).toContain(tail1);
      expect(seenPrompts[1]).toContain(tail2);
      expect(report.processedInboxFiles).toBe(2);
      expect((await store.storage.list("staging/inbox")).length).toBe(0);
    } finally {
      index.close();
    }
  });
});

describe("Loop Slice B: Two-stage preference auto-promotion & first-turn pre-recall", () => {
  test("holds first implicit preference in candidate pool and auto-promotes on 2nd session confirmation", async () => {
    const { store, index } = await makeFixture();
    try {
      const makeMockLlm = (summary: string): LlmClient => ({
        async completeJson<T>(_sys: string, userPrompt: string): Promise<T> {
          const rawMatch = /\[(raw:[0-9A-Z]+)\]/.exec(userPrompt);
          const rawRef = rawMatch?.[1] ?? "";
          const payload: ConsolidationExtractionPayload = {
            daily_summary: summary,
            items: [
              {
                title: "Concise Engineering Prose",
                content: "Prefer concise, direct conclusions without AI fluff.",
                scope: "personal",
                kind: "preference",
                sources: [rawRef],
              },
            ],
          };
          return payload as T;
        },
      });

      // Day 1 (DSH session s1): first observation stays as candidate (count=1)
      await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "s1",
        scope: "space:zhi",
        text: "请去掉文档里的 AI 味，直接给结论。",
      });

      const day1 = await consolidate(store, index, {
        mode: "daily",
        llm: makeMockLlm("- Worked on zhi constitution and style cleanup."),
        now: new Date("2026-12-18T23:00:00Z"),
      });

      expect(day1.candidateRecorded).toBe(1);
      expect(day1.autoPromotedPreferences).toEqual([]);
      expect(day1.writtenPaths).toContain("working/daily/2026-12-18.md");

      const pendingAfterDay1 = await loadProfileCandidates(store);
      expect(pendingAfterDay1.length).toBe(1);
      expect(pendingAfterDay1[0]?.evidence_count).toBe(1);

      const prefAfterDay1 = await store.storage.read("profile/preferences.md");
      expect(prefAfterDay1?.content).not.toContain("Concise Engineering Prose");

      // Day 2 (Antigravity session s2): 2nd observation across distinct session -> auto-promoted!
      await captureHookEvent(store, {
        harness: "antigravity",
        event: "Stop",
        sessionId: "s2",
        scope: "space:zhi",
        text: "保持精炼，少写套话。",
      });

      const day2 = await consolidate(store, index, {
        mode: "daily",
        llm: makeMockLlm("- Completed knowledge loop implementation."),
        now: new Date("2026-12-19T23:00:00Z"),
      });

      expect(day2.autoPromotedPreferences).toContain("Concise Engineering Prose");
      expect(day2.writtenPaths).toContain("profile/preferences.md");
      expect((await loadProfileCandidates(store)).length).toBe(0);

      const prefAfterDay2 = await store.storage.read("profile/preferences.md");
      expect(prefAfterDay2?.content).toContain("Concise Engineering Prose");
      expect(prefAfterDay2?.content).toContain("auto-promoted");
    } finally {
      index.close();
    }
  });

  test("first-turn pre-recall returns compact high-confidence hits and skips irrelevant prompts", async () => {
    const { store, index } = await makeFixture();
    try {
      const dec = await rememberItem(store, index, {
        title: "SQLite WAL Concurrency",
        content: "Always enable WAL mode and atomic rename for multi-agent safety.",
        scope: "space:zhi",
        kind: "decision",
        entities: ["sqlite", "wal"],
      });

      const hitRes = await assembleFirstTurnPreRecall(store, index, {
        query: "SQLite WAL multi-agent concurrency",
        currentSpace: "space:zhi",
        minScore: 0.01,
      });
      expect(hitRes.hitIds).toContain(dec.id);
      expect(hitRes.text).toContain("SQLite WAL Concurrency");

      // Deduplication via excludeIds suppresses already-injected IDs
      const dedupRes = await assembleFirstTurnPreRecall(store, index, {
        query: "SQLite WAL multi-agent concurrency",
        currentSpace: "space:zhi",
        excludeIds: [dec.id],
        minScore: 0.01,
      });
      expect(dedupRes.hitIds).not.toContain(dec.id);

      // Unrelated query returns empty text (zero prompt pollution)
      const missRes = await assembleFirstTurnPreRecall(store, index, {
        query: "quantum banana recipe",
        currentSpace: "space:zhi",
      });
      expect(missRes.text).toBe("");
      expect(missRes.hitIds).toEqual([]);
    } finally {
      index.close();
    }
  });
});

describe("Loop Slice C: Weekly maintenance & macOS launchd scheduler", () => {
  test("weekly mode prunes stale candidates and rotates oversized wiki/log.md", async () => {
    const { store, index } = await makeFixture();
    try {
      // Seed an old single-observation candidate (> 40 days old)
      await store.storage.write(
        "staging/candidates/profile.json",
        JSON.stringify({
          candidates: [
            {
              key: "preference:old-one-off",
              kind: "preference",
              title: "Old One-Off",
              statement: "Temporary formatting request",
              evidence_count: 1,
              sessions: ["dsh:old"],
              sources: ["raw:01JXYZ00000000000000000000"],
              first_seen: "2026-10-01T00:00:00Z",
              last_seen: "2026-10-01T00:00:00Z",
            },
          ],
        }),
      );

      // Seed oversized wiki/log.md (> 300 lines)
      const bigLog = Array.from({ length: 340 }, (_, i) => `- log line ${i}`).join("\n");
      await store.storage.write("wiki/log.md", `# Zhi Wiki Change Log\n\n${bigLog}\n`);

      const report = await consolidate(store, index, {
        mode: "weekly",
        now: new Date("2026-12-20T23:30:00Z"),
      });

      expect(report.prunedCandidates).toBe(1);
      expect(report.rotatedLogPath).toBe("wiki/logs/log-2026-12.md");
      expect(await store.storage.exists("wiki/logs/log-2026-12.md")).toBe(true);
    } finally {
      index.close();
    }
  });

  test("installs, inspects, and uninstalls launchd plists in isolated directory", async () => {
    const tmpAgents = await mkdtemp(path.join(os.tmpdir(), "zhi-launchagents-"));
    tempDirs.push(tmpAgents);
    const home = await mkdtemp(path.join(os.tmpdir(), "zhi-sched-home-"));
    tempDirs.push(home);

    const installed = await installSchedule({
      homeDir: home,
      repoRoot: path.resolve(import.meta.dir, "../../.."),
      dailyHour: 23,
      weeklyDay: 0,
      launchAgentsDir: tmpAgents,
      loadWithLaunchctl: false,
    });

    const dailyXml = await readPlistContent(installed.dailyPlist);
    expect(dailyXml).toContain("com.zhi.consolidate.daily");
    expect(dailyXml).toContain("--daily");
    expect(dailyXml).toContain("ZHI_CAPTURE_DISABLED");
    expect(dailyXml).toContain("<integer>23</integer>");

    const weeklyXml = await readPlistContent(installed.weeklyPlist);
    expect(weeklyXml).toContain("com.zhi.consolidate.weekly");
    expect(weeklyXml).toContain("--weekly");
    expect(weeklyXml).toContain("<key>Weekday</key>");

    const status = await getScheduleStatus(tmpAgents);
    expect(status.dailyInstalled).toBe(true);
    expect(status.weeklyInstalled).toBe(true);

    const removed = await uninstallSchedule({
      launchAgentsDir: tmpAgents,
      loadWithLaunchctl: false,
    });
    expect(removed.removed.length).toBe(2);

    const afterStatus = await getScheduleStatus(tmpAgents);
    expect(afterStatus.dailyInstalled).toBe(false);
    expect(afterStatus.weeklyInstalled).toBe(false);
  });
});
