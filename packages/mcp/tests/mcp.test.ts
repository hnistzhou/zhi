import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore, writeDocumentAsHuman } from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import { assembleStartupContext, rememberItem } from "@zhi/pipeline";
import {
  MCP_TOOLS,
  type McpRuntimeContext,
  handleMcpRequest,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "zhi-mcp-test-"));
  tempDirs.push(home);
  const store = ZhiStore.openLocal(home);
  await store.init();
  const index = ZhiIndex.openForStore(store);
  await index.reindex(store);
  const ctx: McpRuntimeContext = {
    store,
    index,
    cwd: process.cwd(),
    harness: "test-mcp",
  };
  return { home, store, index, ctx };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("MCP Server protocol & 6 tools (Slice 4)", () => {
  test("initialize, tools/list, and full remember -> search -> read -> status -> forget loop", async () => {
    const { index, ctx } = await makeFixture();
    try {
      const initResp = await handleMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "initialize" },
        ctx,
      );
      expect(initResp?.result).toBeDefined();

      const listResp = await handleMcpRequest(
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ctx,
      );
      const tools = (listResp?.result as { tools: typeof MCP_TOOLS }).tools;
      expect(tools.map((t) => t.name)).toEqual([
        "zhi_search",
        "zhi_read",
        "zhi_remember",
        "zhi_ingest",
        "zhi_forget",
        "zhi_status",
      ]);

      // Remember a decision
      const remResp = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "zhi_remember",
            arguments: {
              title: "MCP Stdio Transport",
              content: "Use newline-delimited JSON-RPC 2.0 over stdio for all hosts.",
              kind: "decision",
              scope: "space:zhi",
              entities: ["mcp", "jsonrpc"],
            },
          },
        },
        ctx,
      );
      const remData = JSON.parse(
        (remResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(remData.outcome).toBe("written");

      // Search hits it and records an audit entry
      const searchResp = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "zhi_search",
            arguments: { query: "JSON-RPC stdio MCP" },
          },
        },
        ctx,
      );
      const searchData = JSON.parse(
        (searchResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(searchData.hits.some((h: { id: string }) => h.id === remData.id)).toBe(true);

      // Read returns full document + raw provenance
      const readResp = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "zhi_read", arguments: { target: remData.id } },
        },
        ctx,
      );
      const readData = JSON.parse(
        (readResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(readData.sources).toContain(`raw:${remData.rawId}`);

      // Status audit shows the search call
      const auditResp = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "zhi_status", arguments: { action: "audit", limit: 10 } },
        },
        ctx,
      );
      const auditEntries = JSON.parse(
        (auditResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(auditEntries.some((e: { action: string }) => e.action === "search")).toBe(true);

      // Forget retires it
      const forgetResp = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "zhi_forget", arguments: { target: remData.id } },
        },
        ctx,
      );
      const forgetData = JSON.parse(
        (forgetResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(forgetData.found).toBe(true);
      expect(forgetData.mode).toBe("retired");
    } finally {
      index.close();
    }
  });

  test("spawns real stdio MCP process and exchanges JSON-RPC messages", async () => {
    const { home, index } = await makeFixture();
    index.close();

    const proc = Bun.spawn(
      ["bun", "run", path.resolve(import.meta.dir, "../src/bin.ts"), "--home", home],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );

    const payload = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ].join("\n") + "\n";

    proc.stdin.write(payload);
    proc.stdin.end();

    const stdoutText = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);

    const responses = stdoutText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(responses.length).toBe(2);
    expect(responses[0].result.serverInfo.name).toBe("zhi-mcp");
    expect(responses[1].result.tools.length).toBe(6);
  });
});

describe("Budgeted startup context assembler", () => {
  test("respects hard token budget and prioritizes profile + active + space index", async () => {
    const { store, index } = await makeFixture();
    try {
      await rememberItem(store, index, {
        title: "Concise Style",
        content: "Always prefer concise engineering prose without fluff.",
        scope: "personal",
        kind: "preference",
        author: "human",
      });
      await rememberItem(store, index, {
        title: "SQLite Decision",
        content: "Use bun:sqlite with Intl.Segmenter FTS5.",
        scope: "space:zhi",
        kind: "decision",
        author: "human",
      });

      const ctx = await assembleStartupContext(store, {
        currentSpace: "space:zhi",
        maxTokens: 300,
      });
      expect(ctx.includedPaths).toContain("profile/preferences.md");
      expect(ctx.includedPaths).toContain("wiki/spaces/zhi/_index.md");
      expect(ctx.estimatedTokens).toBeLessThanOrEqual(310);

      // Oversized content gets strictly truncated at budget ceiling
      const prefSnap = await store.storage.read("profile/preferences.md");
      const bigBody = `# Preferences\n\n${"Preference rule line.\n".repeat(200)}`;
      await writeDocumentAsHuman(
        store.storage,
        "profile/preferences.md",
        {
          frontmatter: {
            id: "01JXYZ00000000000000000001",
            uri: "zhi://personal/preferences",
            scope: "personal",
            kind: "preference",
            status: "active",
            pinned: true,
            ttl_days: null,
            supersedes: [],
            superseded_by: null,
            sources: [],
            entities: [],
            created_at: "2026-12-18T00:00:00Z",
            updated_at: "2026-12-18T00:00:00Z",
            last_ai_hash: null,
          },
          body: bigBody,
        },
        prefSnap?.etag,
      );

      const capped = await assembleStartupContext(store, {
        currentSpace: "space:zhi",
        maxTokens: 150,
      });
      expect(capped.truncated).toBe(true);
      expect(capped.estimatedTokens).toBeLessThanOrEqual(165);
    } finally {
      index.close();
    }
  });
});
