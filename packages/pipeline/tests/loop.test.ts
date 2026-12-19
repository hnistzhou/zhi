import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore } from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import {
  type ConsolidationExtractionPayload,
  type LlmClient,
  assembleFirstTurnPreRecall,
  captureHookEvent,
  consolidate,
  createHostCliLlmClient,
  getScheduleStatus,
  installSchedule,
  loadProfileCandidates,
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
    expect(calls[1]!.captureDisabled).toBe("1");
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
