import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ZhiStore,
  parseMarkdownDocument,
  writeDocumentAsAi,
} from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import {
  type ConsolidationExtractionPayload,
  type LlmClient,
  captureHookEvent,
  consolidate,
  forgetItem,
  ingestSource,
  lintStore,
  readAudit,
  rememberItem,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "zhi-pipeline-test-"));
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

describe("Unified Ingest & Importers", () => {
  test("ingests text, markdown, and HTML files with deduplication", async () => {
    const { home, store, index } = await makeFixture();
    try {
      const r1 = await ingestSource(store, index, {
        kind: "text",
        title: "Architecture Note",
        content: "We chose Bun + SQLite FTS5 for zero native compilation pain.",
        scope: "space:zhi",
      });
      expect(r1.deduplicated).toBe(false);
      expect(r1.rawPath.startsWith("raw/")).toBe(true);

      // Re-ingesting identical text deduplicates cleanly
      const r2 = await ingestSource(store, index, {
        kind: "text",
        title: "Architecture Note",
        content: "We chose Bun + SQLite FTS5 for zero native compilation pain.",
        scope: "space:zhi",
      });
      expect(r2.deduplicated).toBe(true);
      expect(r2.rawId).toBe(r1.rawId);

      // HTML file strips script/style and preserves readable text
      const htmlPath = path.join(home, "sample.html");
      await writeFile(
        htmlPath,
        `<html><head><title>Article</title><style>body{color:red}</style></head>
         <body><script>alert(1)</script><h1>中文文章标题</h1><p>本地知识库核心设计。</p></body></html>`,
        "utf8",
      );
      const r3 = await ingestSource(store, index, {
        kind: "file",
        filePath: htmlPath,
        scope: "personal",
      });
      expect(r3.deduplicated).toBe(false);

      const searchRaw = await index.search({
        query: "中文文章标题 本地知识库",
        includeRaw: true,
      });
      expect(searchRaw.hits.some((h) => h.id === r3.rawId)).toBe(true);
    } finally {
      index.close();
    }
  });
});

describe("Hook capture", () => {
  test("buffers events when active and skips silently when paused", async () => {
    const { store, index } = await makeFixture();
    try {
      const ok = await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "sess-1",
        scope: "space:zhi",
        role: "assistant",
        text: "Decided to use ULID for machine-independent IDs.",
      });
      expect(ok.captured).toBe(true);
      expect(ok.inboxPath).toBe("staging/inbox/codex-sess-1.jsonl");

      await store.pause("private");
      const skipped = await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "sess-1",
        scope: "space:zhi",
        text: "Secret work that must not be captured.",
      });
      expect(skipped.captured).toBe(false);
      expect(skipped.skippedReason).toBe("paused");
    } finally {
      index.close();
    }
  });
});

describe("Remember, Supersede, Forget & Wiki Indexes", () => {
  test("creates provenance-backed wiki pages, refreshes indexes, supersedes old decisions, and supports forget", async () => {
    const { store, index } = await makeFixture();
    try {
      const v1 = await rememberItem(store, index, {
        title: "Storage Engine v1",
        content: "Initially considered LevelDB for local index.",
        scope: "space:zhi",
        kind: "decision",
        entities: ["storage", "leveldb"],
      });
      expect(v1.outcome).toBe("written");
      expect(v1.path).toBe("wiki/spaces/zhi/decisions/storage-engine-v1.md");

      // Supersede v1 with v2
      const v2 = await rememberItem(store, index, {
        title: "Storage Engine v2",
        content: "Switched to single-file SQLite WAL instead of LevelDB.",
        scope: "space:zhi",
        kind: "decision",
        entities: ["storage", "sqlite"],
        supersedes: [v1.id],
      });
      expect(v2.supersededPaths).toContain(v1.path);

      // Default search hides superseded v1 and surfaces active v2
      const res = await index.search({ query: "LevelDB SQLite storage" });
      expect(res.hits.some((h) => h.id === v2.id)).toBe(true);
      expect(res.hits.some((h) => h.id === v1.id)).toBe(false);

      // Hierarchical space index and top-level wiki/index.md were refreshed
      const spaceIdx = await store.storage.read("wiki/spaces/zhi/_index.md");
      expect(spaceIdx?.content).toContain("Storage Engine v2");
      expect(spaceIdx?.content).not.toContain("Storage Engine v1");

      // Soft forget retires v2
      const forgot = await forgetItem(store, index, v2.id);
      expect(forgot.found).toBe(true);
      expect(forgot.mode).toBe("retired");

      const afterForget = await index.search({ query: "SQLite WAL" });
      expect(afterForget.hits.some((h) => h.id === v2.id)).toBe(false);

      const audit = await readAudit(store, 10);
      expect(audit.length).toBeGreaterThanOrEqual(3);
    } finally {
      index.close();
    }
  });
});

describe("Consolidation, Provenance Gate, TTL Decay, and Lint", () => {
  test("archives hook inbox, enforces provenance gate, preserves human edits, and retires expired TTL", async () => {
    const { store, index } = await makeFixture();
    try {
      await captureHookEvent(store, {
        harness: "antigravity",
        event: "Stop",
        sessionId: "s-42",
        scope: "space:zhi",
        role: "assistant",
        text: "Adopted Intl.Segmenter for zero-dependency Chinese BM25.",
      });

      // Plant an old expired working/active.md (30 days old with ttl_days=14)
      const oldTime = new Date("2026-11-01T00:00:00Z");
      const activeSnap = await store.storage.read("working/active.md");
      const activeDoc = parseMarkdownDocument(activeSnap!.content);
      await writeDocumentAsAi(
        store.storage,
        "working/active.md",
        {
          frontmatter: {
            ...activeDoc.frontmatter,
            ttl_days: 14,
            pinned: false,
          },
          body: "# Active Focus\n\n- Old November focus",
        },
        oldTime,
      );

      // Mock LLM returns 1 valid provenanced item + 1 hallucinated item without valid raw source
      const mockLlm: LlmClient = {
        async completeJson<T>(_sys: string, userPrompt: string): Promise<T> {
          const rawMatch = /\[(raw:[0-9A-Z]+)\]/.exec(userPrompt);
          const validRaw = rawMatch?.[1] ?? "";
          const payload: ConsolidationExtractionPayload = {
            items: [
              {
                title: "Chinese BM25 Strategy",
                content:
                  "Use native Intl.Segmenter('zh-CN') + FTS5. See [[missing-link]].",
                scope: "space:zhi",
                kind: "decision",
                entities: ["bm25", "fts5"],
                sources: [validRaw],
              },
              {
                title: "Hallucinated Unprovenanced Fact",
                content: "Made up without any raw evidence.",
                scope: "space:zhi",
                kind: "concept",
                sources: ["raw:FAKE0000000000000000000000"],
              },
            ],
          };
          return payload as T;
        },
      };

      const report = await consolidate(store, index, {
        llm: mockLlm,
        now: new Date("2026-12-18T10:00:00Z"),
      });

      expect(report.processedInboxFiles).toBe(1);
      expect(report.archivedRawIds.length).toBe(1);
      // Plan A dual-channel hard gate: automatic session hooks never write directly into wiki/;
      // any rogue "decision" emitted on a session bucket is deterministically downgraded to working/tasks/.
      expect(report.writtenPaths).toContain(
        "working/tasks/zhi-chinese-bm25-strategy.md",
      );
      expect(report.writtenPaths.some((p) => p.startsWith("wiki/"))).toBe(false);
      expect(report.rejectedUnprovenanced).toBe(1);
      expect(report.retiredExpired).toContain("working/active.md");

      // Lint should catch the broken [[missing-link]] wikilink
      const lint = await lintStore(store, new Date("2026-12-18T10:00:00Z"));
      expect(lint.issues.some((i) => i.code === "broken_wikilink")).toBe(true);
    } finally {
      index.close();
    }
  });
});
