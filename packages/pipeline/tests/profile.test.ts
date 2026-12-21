import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore, parseMarkdownDocument } from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import { runCli } from "../../cli/src/index.ts";
import {
  type ConsolidationExtractionPayload,
  type LlmClient,
  assembleStartupContext,
  captureHookEvent,
  consolidate,
  filterProfileSectionsForStartup,
  loadProfileCandidates,
  rememberItem,
  stripDuplicateLeadingHeading,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "zhi-profile-test-"));
  tempDirs.push(home);
  const store = ZhiStore.openLocal(home);
  await store.init();
  const index = ZhiIndex.openForStore(store);
  await index.reindex(store);
  return { home, store, index };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Open-ended universal profile & preferences", () => {
  test("strips empty default sections, （on-demand） sections, and HTML comments from A-tier startup", async () => {
    const { store, index } = await makeFixture();
    try {
      // Fresh store seeds only empty comment-only sections -> 0 profile tokens in A-tier
      const emptyStartup = await assembleStartupContext(store);
      expect(emptyStartup.includedPaths).not.toContain("profile/profile.md");
      expect(emptyStartup.includedPaths).not.toContain("profile/preferences.md");

      // Add a normal custom section + an on-demand section
      await rememberItem(store, index, {
        title: "决策风格",
        content: "重要决策先给 3 条反方理由。",
        kind: "preference",
        scope: "personal",
        section: "决策准则", // custom non-default H2
      });
      await rememberItem(store, index, {
        title: "家庭",
        content: "一家四口，住在深圳。",
        kind: "profile",
        scope: "personal",
        section: "个人背景",
        onDemand: true,
      });

      const startup = await assembleStartupContext(store);
      expect(startup.text).toContain("## 决策准则");
      expect(startup.text).toContain("重要决策先给 3 条反方理由");
      expect(startup.text).not.toContain("个人背景");
      expect(startup.text).not.toContain("一家四口");
      expect(startup.text).not.toContain("verified:");
      // Empty default H2 sections must not leak into startup
      expect(startup.text).not.toContain("## 常用工具与环境");
      expect(startup.text).not.toContain("## 协作与边界");

      const stripped = filterProfileSectionsForStartup(
        "# User Profile\n\n## 空章节\n<!-- comment only -->\n\n## 自定义\n- 有效条目 <!-- meta -->\n\n## 隐私(on-demand)\n- 秘密",
      );
      expect(stripped).toContain("## 自定义");
      expect(stripped).not.toContain("## 空章节");
      expect(stripped).not.toContain("## 隐私");
      expect(stripped).not.toContain("<!-- meta -->");
    } finally {
      index.close();
    }
  });

  test("strips duplicate leading heading and supports reinforce / dedup / conflict patch ops", async () => {
    const { store, index } = await makeFixture();
    try {
      expect(
        stripDuplicateLeadingHeading(
          "周波：个人基本信息",
          "# 周波 — 个人基本信息\n\n- **称呼**：周波",
        ),
      ).toBe("- **称呼**：周波");

      await rememberItem(store, index, {
        title: "对比表必带适用边界",
        content: "所有技术对比表最右列固定为「适用边界」。",
        kind: "preference",
        scope: "personal",
        section: "表达与格式",
      });

      await captureHookEvent(store, {
        harness: "dsh",
        event: "Stop",
        sessionId: "s-patch-1",
        scope: "personal",
        role: "user",
        text: "记得对比表还是加适用边界；另外以后写周报用三段式；其实我更想改为先写过程再写结论。",
      });

      let capturedPrompt = "";
      const mockLlm: LlmClient = {
        async completeJson<T>(_sys: string, userPrompt: string): Promise<T> {
          capturedPrompt = userPrompt;
          const rawMatch = /\[(raw:[0-9A-Z]{26})\]/.exec(userPrompt);
          const rawId = rawMatch?.[1] ?? "";
          const payload: ConsolidationExtractionPayload = {
            items: [
              {
                // Intentionally emit "add" even though it already exists -> programmatic dedup must reinforce instead!
                title: "对比表末列固定为适用边界",
                content: "对比表最右列固定为「适用边界」。",
                scope: "personal",
                kind: "preference",
                section: "表达与格式",
                profile_op: "add",
                sources: [rawId],
              },
              {
                // Brand new custom-section rule
                title: "周报三段式",
                content: "周报统一按结论/进展/风险三段书写。",
                scope: "personal",
                kind: "preference",
                section: "写作习惯",
                profile_op: "add",
                sources: [rawId],
              },
              {
                // Conflict -> must NOT overwrite preferences.md, must write to staging/conflicts/
                title: "先写过程再写结论",
                content: "建议回复改为先展开过程细节再给结论。",
                scope: "personal",
                kind: "preference",
                section: "表达与格式",
                profile_op: "conflict",
                sources: [rawId],
              },
            ],
          };
          return payload as T;
        },
      };

      const now = new Date("2026-12-21T08:00:00Z");
      const report = await consolidate(store, index, { llm: mockLlm, now });

      // Prompt MUST include existing active profile/preferences summary
      expect(capturedPrompt).toContain("Existing active profile & preferences");
      expect(capturedPrompt).toContain("对比表必带适用边界");

      // Duplicate already-active rule must NOT enter candidate pool!
      const candidates = await loadProfileCandidates(store);
      expect(candidates.some((c) => c.title.includes("适用边界"))).toBe(false);
      // Brand new rule stays in candidate pool (count=1)
      expect(candidates.some((c) => c.title === "周报三段式")).toBe(true);
      // Conflict goes to staging/conflicts/ without mutating human text
      expect(report.conflictPaths.length).toBe(1);
      expect(report.conflictPaths[0]).toContain("staging/conflicts/");
      const prefs = parseMarkdownDocument(
        (await store.storage.read("profile/preferences.md"))!.content,
      ).body;
      expect(prefs).toContain("verified: 2026-12-21");
      expect(prefs).not.toContain("先写过程再写结论");
    } finally {
      index.close();
    }
  });

  test("zhi profile CLI supports custom sections, --on-demand, show, and candidates", async () => {
    const { home, index } = await makeFixture();
    index.close();

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    const addCode = await runCli(
      [
        "profile",
        "add",
        "--home",
        home,
        "--kind",
        "profile",
        "--section",
        "健康与作息",
        "--on-demand",
        "--title",
        "作息",
        "尽量 23:30 前休息",
      ],
      io,
    );
    expect(addCode).toBe(0);
    expect(err).toEqual([]);

    out.length = 0;
    const showCode = await runCli(["profile", "show", "--home", home, "--full"], io);
    expect(showCode).toBe(0);
    const showText = out.join("\n");
    expect(showText).toContain("## 健康与作息（on-demand） [on-demand]");
    expect(showText).toContain("尽量 23:30 前休息");
    expect(showText).toContain("[empty, 0t]");

    out.length = 0;
    const candCode = await runCli(["profile", "candidates", "--home", home], io);
    expect(candCode).toBe(0);
    expect(out.join("\n")).toContain("No pending profile/preference candidates.");
  });

  test("updates matching bold fields in-place across sections without duplicating or leaking on-demand fields", async () => {
    const { store, index } = await makeFixture();
    try {
      // Seed personal background under （on-demand）
      await rememberItem(store, index, {
        title: "出生年份",
        content: "约 1987（待确认）",
        kind: "profile",
        scope: "personal",
        section: "个人背景",
        onDemand: true,
      });
      await rememberItem(store, index, {
        title: "家庭",
        content: "一家四口，有一对双胞胎女儿",
        kind: "profile",
        scope: "personal",
        section: "个人背景",
        onDemand: true,
      });

      // Simulate an agent confirming personal background WITHOUT passing `section`
      await rememberItem(store, index, {
        title: "用户个人背景",
        content: "- **出生年份**：1987\n- **性别**：男\n- **家庭**：一家四口，有一对双胞胎女儿",
        kind: "profile",
        scope: "personal",
      });

      const body = parseMarkdownDocument(
        (await store.storage.read("profile/profile.md"))!.content,
      ).body;

      // Exact single occurrence of each field — zero duplicates!
      expect(body.match(/\*\*出生年份\*\*/g)?.length).toBe(1);
      expect(body.match(/\*\*性别\*\*/g)?.length).toBe(1);
      expect(body.match(/\*\*家庭\*\*/g)?.length).toBe(1);
      expect(body).toContain("- **出生年份**：1987");
      expect(body).not.toContain("待确认");

      // None of them leaked into A-tier startup context!
      const startup = await assembleStartupContext(store);
      expect(startup.text).not.toContain("1987");
      expect(startup.text).not.toContain("双胞胎");
      expect(startup.text).not.toContain("性别");
    } finally {
      index.close();
    }
  });
});
