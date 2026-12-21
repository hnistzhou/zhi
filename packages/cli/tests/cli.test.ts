import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  };
}

describe("zhi CLI (Slice 1)", () => {
  test("init -> status -> pause -> resume -> doctor end-to-end", async () => {
    const home = await makeTempHome();

    const initCap = captureIo();
    expect(await runCli(["init", "--home", home, "--json"], initCap.io)).toBe(0);
    const initJson = JSON.parse(initCap.out.join("\n"));
    expect(initJson.location).toBe(home);
    expect(initJson.created).toContain("config.yaml");

    const pauseCap = captureIo();
    expect(
      await runCli(
        ["pause", "--home", home, "--reason", "testing", "--json"],
        pauseCap.io,
      ),
    ).toBe(0);
    expect(JSON.parse(pauseCap.out.join("\n")).paused).toBe(true);

    const statusCap = captureIo();
    expect(await runCli(["status", "--home", home, "--json"], statusCap.io)).toBe(0);
    const statusJson = JSON.parse(statusCap.out.join("\n"));
    expect(statusJson.paused).toBe(true);
    expect(statusJson.counts.profile).toBe(2);

    const resumeCap = captureIo();
    expect(await runCli(["resume", "--home", home, "--json"], resumeCap.io)).toBe(0);
    expect(JSON.parse(resumeCap.out.join("\n")).paused).toBe(false);

    const doctorCap = captureIo();
    expect(await runCli(["doctor", "--home", home, "--json"], doctorCap.io)).toBe(0);
    const doctorJson = JSON.parse(doctorCap.out.join("\n"));
    expect(doctorJson.ok).toBe(true);
  });

  test("returns exit code 1 for unknown command", async () => {
    const cap = captureIo();
    expect(await runCli(["nonexistent"], cap.io)).toBe(1);
    expect(cap.err.join("\n")).toContain("Unknown command");
  });

  test("UserPromptSubmit triggers B-tier prerecall once per session and context falls back to wiki/index.md universally", async () => {
    const home = await makeTempHome();

    const initCap = captureIo();
    expect(await runCli(["init", "--home", home, "--json"], initCap.io)).toBe(0);

    // Remember a concept in space:ai-engineering (creates wiki/spaces/ai-engineering/_index.md + updates wiki/index.md)
    const remCap = captureIo();
    expect(
      await runCli(
        [
          "remember",
          "--home",
          home,
          "--title",
          "RDMA Prefill Routing",
          "--kind",
          "concept",
          "--scope",
          "space:ai-engineering",
          "--text",
          "Use dual-lane RDMA queues to prevent KV cache P99 spikes across prefill nodes.",
          "--json",
        ],
        remCap.io,
      ),
    ).toBe(0);

    // 1. Universal wiki/index.md fallback when opening in an unrelated workspace (no harness-specific logic)
    const ctxCap = captureIo();
    expect(
      await runCli(
        ["context", "--home", home, "--scope", "space:unrelated-workspace", "--json"],
        ctxCap.io,
      ),
    ).toBe(0);
    const ctxJson = JSON.parse(ctxCap.out.join("\n")) as {
      includedPaths: string[];
      text: string;
    };
    expect(ctxJson.includedPaths).toContain("wiki/index.md");
    expect(ctxJson.text).toContain("ai-engineering");

    // 2. UserPromptSubmit turn 1 -> injects B-tier pre-recall additionalContext
    const payload = JSON.stringify({
      session_id: "codex-sess-001",
      prompt: "How do we prevent KV cache P99 spikes with RDMA prefill routing?",
    });
    const turn1 = captureIo();
    expect(
      await runCli(["hook", "UserPromptSubmit", "--home", home, "--harness", "codex", "--json"], {
        ...turn1.io,
        readStdin: async () => payload,
      }),
    ).toBe(0);
    const turn1Out = JSON.parse(turn1.out.join("\n")) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(turn1Out.hookSpecificOutput?.additionalContext).toContain("RDMA Prefill Routing");

    // 3. UserPromptSubmit turn 2 (same session_id) -> deduplicated, no duplicate pre-recall injection
    const turn2 = captureIo();
    expect(
      await runCli(["hook", "UserPromptSubmit", "--home", home, "--harness", "codex", "--json"], {
        ...turn2.io,
        readStdin: async () => payload,
      }),
    ).toBe(0);
    expect(turn2.out.join("\n").trim()).toBe("");
  });
});
