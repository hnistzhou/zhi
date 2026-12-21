import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore } from "@zhi/core";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-conformance-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function runScript(
  scriptPath: string,
  args: string[],
  options: { stdin?: string; env?: Record<string, string> } = {},
) {
  const proc = Bun.spawn(["bash", scriptPath, ...args], {
    cwd: REPO_ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      ZHI_REPO_ROOT: REPO_ROOT,
      ...(options.env ?? {}),
    },
  });
  if (options.stdin !== undefined) {
    proc.stdin.write(options.stdin);
  }
  proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}

describe("Architecture Purity Gate (Constitution Rule 11)", () => {
  test("packages/core never imports adapters/*", async () => {
    const glob = new Bun.Glob("packages/core/src/**/*.ts");
    for await (const rel of glob.scan(REPO_ROOT)) {
      const content = await readFile(path.join(REPO_ROOT, rel), "utf8");
      expect(content).not.toContain("adapters/");
      expect(content).not.toContain("@deepseek-ai/");
    }
  });

  test("all three host adapters ship valid manifests", async () => {
    const agyManifest = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/antigravity/plugin.json"), "utf8"),
    );
    const agyHooks = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/antigravity/hooks.json"), "utf8"),
    );
    const agyMcp = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/antigravity/mcp_config.json"), "utf8"),
    );
    expect(agyManifest.name).toBe("zhi");
    expect(agyHooks.zhi.SessionStart).toBeDefined();
    expect(agyHooks.zhi.PreInvocation).toBeDefined();
    expect(agyHooks.zhi.Stop).toBeDefined();
    expect(agyMcp.mcpServers.zhi).toBeDefined();

    const codexManifest = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/codex/.codex-plugin/plugin.json"), "utf8"),
    );
    const codexHooks = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/codex/hooks/hooks.json"), "utf8"),
    );
    const codexMcp = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/codex/.mcp.json"), "utf8"),
    );
    expect(codexManifest.name).toBe("zhi");
    expect(codexHooks.hooks.SessionStart).toBeDefined();
    expect(codexMcp.mcpServers.zhi).toBeDefined();

    const dshPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "adapters/dsh/package.json"), "utf8"),
    );
    expect(dshPkg.name).toBe("zhi-dsh");
    expect(dshPkg.dsh.bundle.patch).toBe("./cordis.patch.yml");
  });
});

describe("Cross-Harness Conformance (Antigravity + Codex + DeepSeek Harness)", () => {
  test("shares one store consistently across all three hosts, respects supersede & pause, and fails open", async () => {
    const home = await makeTempHome();
    const store = ZhiStore.openLocal(home);
    await store.init();

    // 1. Mount DeepSeek Harness thin Cordis plugin against the isolated store
    const dshMod = await import(
      path.join(REPO_ROOT, "adapters/dsh/src/index.mjs")
    );
    const registeredTools = new Map<
      string,
      { execute: (args: Record<string, unknown>) => Promise<string> }
    >();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();

    await dshMod.apply(
      {
        tools: {
          register: (tool: {
            name: string;
            execute: (args: Record<string, unknown>) => Promise<string>;
          }) => {
            registeredTools.set(tool.name, tool);
          },
        },
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(event, fn);
        },
      },
      { home, repoRoot: REPO_ROOT },
    );

    expect(Array.from(registeredTools.keys())).toEqual([
      "zhi_search",
      "zhi_read",
      "zhi_remember",
      "zhi_ingest",
      "zhi_forget",
      "zhi_status",
    ]);

    // 2. Write a preference + decision v1 -> superseded by v2 via DSH tools
    await registeredTools.get("zhi_remember")!.execute({
      title: "Direct Prose",
      content: "Keep technical documentation concise and human.",
      kind: "preference",
    });

    const v1 = JSON.parse(
      await registeredTools.get("zhi_remember")!.execute({
        title: "Cache Strategy v1",
        content: "Use in-memory LRU cache only.",
        kind: "decision",
        scope: "space:zhi",
      }),
    );
    const v2 = JSON.parse(
      await registeredTools.get("zhi_remember")!.execute({
        title: "Cache Strategy v2",
        content: "Use SQLite WAL derived index instead of in-memory LRU.",
        kind: "decision",
        scope: "space:zhi",
        supersedes: v1.id,
      }),
    );

    // Search via DSH sees v2 and excludes superseded v1
    const dshSearch = JSON.parse(
      await registeredTools.get("zhi_search")!.execute({
        query: "LRU SQLite cache",
      }),
    );
    expect(dshSearch.hits.some((h: { id: string }) => h.id === v2.id)).toBe(true);
    expect(dshSearch.hits.some((h: { id: string }) => h.id === v1.id)).toBe(false);

    // 3. Startup context injection matches across DSH, Antigravity, and Codex
    const assembleHandler = handlers.get("system-prompt/assemble") as (
      input: unknown,
      ctx: { signal?: AbortSignal },
      next: () => Promise<{ contexts: Array<{ name: string; text: string }> }>,
    ) => Promise<{ contexts: Array<{ name: string; text: string }> }>;

    const dshPrompt = await assembleHandler({}, {}, async () => ({ contexts: [] }));
    const dshContextText = dshPrompt.contexts.find((c) => c.name === "zhi:context")?.text ?? "";
    expect(dshContextText).toContain("Direct Prose");
    expect(dshContextText).toContain("Cache Strategy v2");

    // Antigravity SessionStart -> strict protojson injectSteps format
    const agyStart = await runScript(
      path.join(REPO_ROOT, "adapters/antigravity/hooks/run-hook.sh"),
      ["SessionStart"],
      {
        stdin: JSON.stringify({ conversationId: "agy-1", workspacePaths: [REPO_ROOT] }),
        env: { ZHI_HOME: home },
      },
    );
    expect(agyStart.exitCode).toBe(0);
    const agyStartJson = JSON.parse(agyStart.stdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    const agyContext = agyStartJson.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(agyContext).toContain("Direct Prose");
    expect(agyContext).toContain("Cache Strategy v2");

    // Antigravity PreInvocation with invocationNum > 0 must debounce immediately to {}
    const agyMidTurn = await runScript(
      path.join(REPO_ROOT, "adapters/antigravity/hooks/run-hook.sh"),
      ["PreInvocation"],
      {
        stdin: JSON.stringify({
          conversationId: "agy-1",
          cwd: REPO_ROOT,
          invocationNum: 2,
          lastUserInput: "Cache Strategy v2",
        }),
        env: { ZHI_HOME: home },
      },
    );
    expect(agyMidTurn.exitCode).toBe(0);
    expect(JSON.parse(agyMidTurn.stdout)).toEqual({});

    const codexStart = await runScript(
      path.join(REPO_ROOT, "adapters/codex/hooks/run-hook.sh"),
      ["SessionStart"],
      { stdin: JSON.stringify({ cwd: REPO_ROOT }), env: { ZHI_HOME: home } },
    );
    expect(codexStart.exitCode).toBe(0);
    const codexContext = JSON.parse(codexStart.stdout).hookSpecificOutput.additionalContext;
    expect(codexContext).toContain("Direct Prose");
    expect(codexContext).toContain("Cache Strategy v2");

    // 4. Hook capture from Antigravity (real camelCase conversationId + lastUserInput + transcriptPath) & Codex
    const agyTranscriptPath = path.join(home, "mock-agy-transcript.jsonl");
    await writeFile(
      agyTranscriptPath,
      [
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          content: "<USER_REQUEST>\n帮我推进年度述职材料\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          thinking: "Internal private reasoning should never be captured.",
          tool_calls: [{ name: "read_file" }],
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          thinking: "Finalizing visible answer.",
          content: "Captured final visible reply from Antigravity.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const agyStop = await runScript(
      path.join(REPO_ROOT, "adapters/antigravity/hooks/run-hook.sh"),
      ["Stop"],
      {
        stdin: JSON.stringify({
          conversationId: "agy-1",
          cwd: REPO_ROOT,
          lastUserInput: "帮我推进年度述职材料",
          transcriptPath: agyTranscriptPath,
          terminationReason: "NO_TOOL_CALL",
        }),
        env: { ZHI_HOME: home },
      },
    );
    expect(agyStop.exitCode).toBe(0);
    expect(JSON.parse(agyStop.stdout)).toEqual({ decision: "allow" });

    const agyInboxContent = (
      await store.storage.read("staging/inbox/antigravity-agy-1.jsonl")
    )?.content ?? "";
    expect(agyInboxContent).toContain("帮我推进年度述职材料");
    expect(agyInboxContent).toContain("Captured final visible reply from Antigravity.");
    expect(agyInboxContent).not.toContain("Internal private reasoning");

    const codexPrompt = await runScript(
      path.join(REPO_ROOT, "adapters/codex/hooks/run-hook.sh"),
      ["UserPromptSubmit"],
      {
        stdin: JSON.stringify({
          session_id: "codex-1",
          cwd: REPO_ROOT,
          prompt: "Captured from Codex.",
        }),
        env: { ZHI_HOME: home },
      },
    );
    expect(codexPrompt.exitCode).toBe(0);

    const inboxBeforePause = await store.storage.list("staging/inbox");
    expect(inboxBeforePause.map((f) => f.path)).toContain("staging/inbox/antigravity-agy-1.jsonl");
    expect(inboxBeforePause.map((f) => f.path)).toContain("staging/inbox/codex-codex-1.jsonl");

    // 5. Pausing via DSH silences Antigravity & Codex capture
    await registeredTools.get("zhi_status")!.execute({
      action: "pause",
      reason: "conformance-check",
    });

    await runScript(
      path.join(REPO_ROOT, "adapters/codex/hooks/run-hook.sh"),
      ["Stop"],
      {
        stdin: JSON.stringify({
          session_id: "codex-paused",
          cwd: REPO_ROOT,
          last_assistant_message: "Should NOT be captured.",
        }),
        env: { ZHI_HOME: home },
      },
    );
    expect(await store.storage.exists("staging/inbox/codex-codex-paused.jsonl")).toBe(false);

    // 6. Fail-Open: malformed stdin + uninitialized home still exits 0 without blocking host
    const failOpen = await runScript(
      path.join(REPO_ROOT, "adapters/antigravity/hooks/run-hook.sh"),
      ["Stop"],
      {
        stdin: "{not valid json",
        env: { ZHI_HOME: path.join(home, "nonexistent-subhome") },
      },
    );
    expect(failOpen.exitCode).toBe(0);
  });

  test("DSH adapter strips reasoning blocks, keeps final visible assistant reply only, and skips maintenance turns without dropping the next turn", async () => {
    const home = await makeTempHome();
    const store = ZhiStore.openLocal(home);
    await store.init();

    const dshMod = await import(path.join(REPO_ROOT, "adapters/dsh/src/index.mjs"));
    const registeredTools = new Map<string, { execute: (args: Record<string, unknown>) => Promise<string> }>();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();

    dshMod.apply(
      {
        tools: {
          register: (tool: { name: string; execute: (args: Record<string, unknown>) => Promise<string> }) => {
            registeredTools.set(tool.name, tool);
          },
        },
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(event, fn);
        },
      },
      { home, repoRoot: REPO_ROOT },
    );

    const onSessionEvent = handlers.get("session/event") as (session: Record<string, unknown>, event: Record<string, unknown>) => void;
    const { mkdir } = await import("node:fs/promises");
    const workspaceDir = path.join(home, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const session = { id: "dsh-clean-capture", header: { cwd: workspaceDir } };

    // Turn 1: maintenance turn invoking zhi_status(action="dashboard") -> must be skipped
    onSessionEvent(session, { type: "turn/start" });
    onSessionEvent(session, {
      type: "user/message",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "帮我运行 `/zhi-garden`" }] },
    });
    await registeredTools.get("zhi_status")!.execute({ action: "dashboard" });
    onSessionEvent(session, {
      type: "assistant/message",
      data: { content: [{ type: "reasoning", text: "Secret chain of thought" }, { type: "text", text: "驾驶舱已刷新" }] },
    });
    onSessionEvent(session, { type: "turn/end" });

    // Turn 2: real architecture discussion with reasoning + intermediate narration + final answer
    onSessionEvent(session, { type: "turn/start" });
    onSessionEvent(session, {
      type: "user/message",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "设计 AI Agent 架构文章大纲" }] },
    });
    onSessionEvent(session, {
      type: "assistant/message",
      data: {
        content: [
          { type: "reasoning", text: "INTERNAL_REASONING_MUST_NOT_LEAK" },
          { type: "text", text: "INTERMEDIATE_TOOL_NARRATION_MUST_BE_REPLACED" },
        ],
      },
    });
    onSessionEvent(session, {
      type: "assistant/message",
      data: {
        content: [
          { type: "reasoning", text: "SECOND_REASONING_MUST_NOT_LEAK" },
          { type: "text", text: "最终文章大纲：一、Harness 控制面；二、上下文工程与冷热分层。" },
        ],
      },
    });
    onSessionEvent(session, { type: "turn/end" });

    // Wait briefly for fire-and-forget hook subprocess to flush inbox
    const inboxFile = "staging/inbox/dsh-dsh-clean-capture.jsonl";
    for (let i = 0; i < 40; i++) {
      if (await store.storage.exists(inboxFile)) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const snap = await store.storage.read(inboxFile);
    expect(snap).not.toBeNull();
    const lines = snap!.content.trim().split("\n").map((l) => JSON.parse(l) as { text: string; scope: string });
    expect(lines.length).toBe(1);
    expect(lines[0]!.scope).toBe("personal");
    expect(lines[0]!.text).toContain("设计 AI Agent 架构文章大纲");
    expect(lines[0]!.text).toContain("最终文章大纲：一、Harness 控制面");
    expect(lines[0]!.text).not.toContain("INTERNAL_REASONING_MUST_NOT_LEAK");
    expect(lines[0]!.text).not.toContain("SECOND_REASONING_MUST_NOT_LEAK");
    expect(lines[0]!.text).not.toContain("INTERMEDIATE_TOOL_NARRATION_MUST_BE_REPLACED");
    expect(lines[0]!.text).not.toContain("驾驶舱已刷新");
  });
});
