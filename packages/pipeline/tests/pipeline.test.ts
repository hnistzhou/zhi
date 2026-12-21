import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ZhiStore,
  parseMarkdownDocument,
  serializeMarkdownDocument,
  writeDocumentAsAi,
} from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import {
  type ConsolidationExtractionPayload,
  type LlmClient,
  archiveStaleActiveSections,
  assembleStartupContext,
  captureHookEvent,
  consolidate,
  convertPdfXmlToMarkdown,
  forgetItem,
  generateDashboard,
  ingestSource,
  lintStore,
  readAudit,
  rememberItem,
  restoreItem,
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

  test("preserves Markdown formatting and extracts images into <id>.assets/ for HTML, Markdown, and PDF XML", async () => {
    const { home, store, index } = await makeFixture();
    try {
      const dummyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const imgFile = path.join(home, "diagram.png");
      await writeFile(imgFile, dummyPng);

      // 1. Local HTML with headings, lists, links, code block, and local <img>
      const htmlPath = path.join(home, "rich.html");
      await writeFile(
        htmlPath,
        `<html><head><title>Rich Guide</title></head><body>
          <article>
            <h1>System Overview</h1>
            <p>See <a href="https://example.com/docs">Official Docs</a> for details.</p>
            <img src="diagram.png" alt="Architecture Diagram" />
            <ul><li>Point A</li><li>Point B</li></ul>
            <pre><code class="language-ts">const x = 1;</code></pre>
          </article>
        </body></html>`,
        "utf8",
      );
      const htmlRes = await ingestSource(store, index, {
        kind: "file",
        filePath: htmlPath,
        scope: "space:zhi",
      });
      expect(htmlRes.assetsCount).toBe(1);
      const htmlRawSnap = await store.storage.read(htmlRes.rawPath);
      expect(htmlRawSnap?.content).toContain("# System Overview");
      expect(htmlRawSnap?.content).toContain("[Official Docs](https://example.com/docs)");
      expect(htmlRawSnap?.content).toContain(`![Architecture Diagram](${htmlRes.rawId}.assets/diagram.png)`);
      expect(htmlRawSnap?.content).toContain("- Point A");
      expect(htmlRawSnap?.content).toContain("```ts\nconst x = 1;\n```");
      const htmlAssetPath = `${htmlRes.rawPath.replace(/\.raw\.md$/, ".assets")}/diagram.png`;
      expect(await store.storage.exists(htmlAssetPath)).toBe(true);

      // 2. Local Markdown with relative image -> copied into <id>.assets/
      const mdPath = path.join(home, "note.md");
      await writeFile(mdPath, `# Local Note\n\n![Flow](diagram.png)\n\nKey insight.\n`, "utf8");
      const mdRes = await ingestSource(store, index, {
        kind: "file",
        filePath: mdPath,
        scope: "space:zhi",
      });
      expect(mdRes.assetsCount).toBe(1);
      const mdRawSnap = await store.storage.read(mdRes.rawPath);
      expect(mdRawSnap?.content).toContain(`![Flow](${mdRes.rawId}.assets/diagram.png)`);
      expect(
        await store.storage.exists(`${mdRes.rawPath.replace(/\.raw\.md$/, ".assets")}/diagram.png`),
      ).toBe(true);

      // 3. PDF XML conversion: preserves H1/H2, merges wrapped links, strips repeated headers/footers, places images in-place
      const fakePdfXml = `<?xml version="1.0" encoding="UTF-8"?>
<pdf2xml>
<page number="1" height="1000" width="800">
  <fontspec id="0" size="28" family="Head+Bold" color="#000000"/>
  <fontspec id="1" size="19" family="Head+Bold" color="#000000"/>
  <fontspec id="2" size="16" family="Body+Regular" color="#000000"/>
  <fontspec id="3" size="10" family="Margin+Regular" color="#666666"/>
  <text top="20" left="30" width="200" height="12" font="3">Repeated Header Title</text>
  <text top="100" left="80" width="400" height="32" font="0">Agent Architecture 2027</text>
  <text top="160" left="80" width="500" height="18" font="2">Intro line with <a href="https://example.com/a">wrapped link</a></text>
  <text top="182" left="80" width="500" height="18" font="2"><a href="https://example.com/a">continued here</a> and body text.</text>
  <image top="240" left="80" width="600" height="300" src="${imgFile}"/>
  <image top="240" left="10" width="24" height="24" src="${imgFile}"/>
  <text top="580" left="80" width="300" height="22" font="1">Key Predictions</text>
  <text top="620" left="80" width="500" height="18" font="2">1. First bullet item.</text>
  <text top="960" left="700" width="40" height="12" font="3">1/2</text>
</page>
<page number="2" height="1000" width="800">
  <text top="20" left="30" width="200" height="12" font="3">Repeated Header Title</text>
  <text top="100" left="80" width="500" height="18" font="2">2. Second bullet item.</text>
  <text top="960" left="700" width="40" height="12" font="3">2/2</text>
</page>
</pdf2xml>`;

      const pdfOut = await convertPdfXmlToMarkdown(fakePdfXml);
      expect(pdfOut.title).toBe("Agent Architecture 2027");
      expect(pdfOut.assets.length).toBe(1); // 24x24 tiny icon skipped; 600x300 chart kept
      expect(pdfOut.body).toContain("# Agent Architecture 2027");
      expect(pdfOut.body).toContain("## Key Predictions");
      expect(pdfOut.body).toContain("[wrapped link continued here](https://example.com/a)");
      expect(pdfOut.body).toContain("![Page 1 Figure 1]({{ASSET:page-01-img-01.png}})");
      expect(pdfOut.body).not.toContain("Repeated Header Title");
      expect(pdfOut.body).not.toContain("1/2");
      expect(pdfOut.body).not.toContain("2/2");
      // Image appears between intro paragraph and Key Predictions heading
      expect(pdfOut.body.indexOf("wrapped link continued here")).toBeLessThan(
        pdfOut.body.indexOf("![Page 1 Figure 1]"),
      );
      expect(pdfOut.body.indexOf("![Page 1 Figure 1]")).toBeLessThan(
        pdfOut.body.indexOf("## Key Predictions"),
      );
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

      // Plant an old working/active.md (ongoing active items must NEVER auto-retire by age when active_auto_retire=false)
      // plus an old >30d working/daily file that SHOULD soft-archive and be restorable.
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
            task_state: "ongoing",
            pinned: false,
          },
          body: "# Active Focus\n\n- Ongoing November focus",
        },
        oldTime,
      );
      await writeDocumentAsAi(
        store.storage,
        "working/daily/2026-11-01.md",
        {
          frontmatter: {
            ...activeDoc.frontmatter,
            id: "01KWB3AES5PE41V75RKCJVHN99",
            uri: "zhi://working/daily/2026-11-01",
            kind: "daily",
            ttl_days: null,
            pinned: false,
          },
          body: "# Daily Summary (2026-11-01)\n\n- Old November daily log",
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
      // Ongoing active items are NEVER auto-retired by age when lifecycle.active_auto_retire=false
      expect(report.retiredExpired).not.toContain("working/active.md");
      // Historical daily > 30d IS soft-archived (and reversible via restoreItem)
      expect(report.retiredExpired).toContain("working/daily/2026-11-01.md");

      // Lint should catch the broken [[missing-link]] wikilink
      const lint = await lintStore(store, new Date("2026-12-18T10:00:00Z"));
      expect(lint.issues.some((i) => i.code === "broken_wikilink")).toBe(true);
    } finally {
      index.close();
    }
  });

  test("working/active.md appends & refreshes without overwriting, and archives stale inactive sections reversibly", async () => {
    const { store, index } = await makeFixture();

    try {
      // Seed working/active.md with: 1 human undated note + 1 stale dated section (>30d) + 1 recent dated section
      const activeSnap = await store.storage.read("working/active.md");
      const activeDoc = parseMarkdownDocument(activeSnap!.content);
      await store.storage.write(
        "working/active.md",
        serializeMarkdownDocument({
          frontmatter: { ...activeDoc.frontmatter, last_ai_hash: null },
          body: [
            "# Active Focus",
            "",
            "- 人工手写常驻提醒：本周重点关注稳定性。",
            "",
            "## 长期未推进的旧调研 (2026-10-15)",
            "",
            "超过 60 天未更新的搁置事项，应被自动移出 active.md 并留档。",
            "",
            "## 渐进式加载重构 (2026-12-15)",
            "",
            "已完成 Batch 1-3，待补充最终压测。",
          ].join("\n"),
        }),
      );

      await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "s-active-1",
        scope: "space:zhi",
        role: "assistant",
        text: "Continue progressive loading refactor and also track new RDMA tuning workstream.",
      });

      const mockLlm: LlmClient = {
        async completeJson<T>(_sys: string, userPrompt: string): Promise<T> {
          const rawMatch = /\[(raw:[0-9A-Z]+)\]/.exec(userPrompt);
          const validRaw = rawMatch?.[1] ?? "";
          const payload: ConsolidationExtractionPayload = {
            items: [
              {
                // Matches existing title -> should refresh date & content in-place without duplicating
                title: "渐进式加载重构",
                content: "已完成 Batch 4 与全量测试，待观察两周线上效果。",
                scope: "personal",
                kind: "active",
                sources: [validRaw],
              },
              {
                // Brand new ongoing workstream -> should append cleanly
                title: "RDMA 拥塞调优",
                content: "待下周压测验证双通道限速策略。",
                scope: "personal",
                kind: "active",
                sources: [validRaw],
              },
            ],
          };
          return payload as T;
        },
      };

      const now = new Date("2026-12-20T12:00:00Z");
      const report = await consolidate(store, index, { llm: mockLlm, now });

      const updatedActive = parseMarkdownDocument(
        (await store.storage.read("working/active.md"))!.content,
      ).body;

      // 1. Human undated note preserved verbatim
      expect(updatedActive).toContain("人工手写常驻提醒：本周重点关注稳定性。");
      // 2. Existing active title refreshed in-place (not duplicated!)
      expect(updatedActive.match(/## 渐进式加载重构/g)?.length).toBe(1);
      expect(updatedActive).toContain("## 渐进式加载重构 (2026-12-20)");
      expect(updatedActive).toContain("待观察两周线上效果");
      // 3. New active item appended cleanly
      expect(updatedActive).toContain("## RDMA 拥塞调优 (2026-12-20)");
      // 4. Stale >30d section pruned out of active.md and archived reversibly into working/tasks/ + raw/
      expect(updatedActive).not.toContain("长期未推进的旧调研");
      const archivedTaskPath = report.retiredExpired.find((p) =>
        p.includes("active-archived-"),
      );
      expect(archivedTaskPath).toBeTruthy();

      // Default search hides archived stale item; includeHistory finds it; restoreItem reactivates it
      const defaultHits = await index.search({
        query: "长期未推进的旧调研 搁置事项",
        includeHistory: false,
      });
      expect(defaultHits.hits.some((h) => h.path === archivedTaskPath)).toBe(false);

      const historyHits = await index.search({
        query: "长期未推进的旧调研 搁置事项",
        includeHistory: true,
      });
      expect(historyHits.hits.some((h) => h.path === archivedTaskPath)).toBe(true);

      const restored = await restoreItem(store, index, archivedTaskPath!, { now });
      expect(restored.restored).toBe(true);

      // Direct helper sanity check: no remaining stale sections -> returns empty
      const secondSweep = await archiveStaleActiveSections(store, index, 30, now);
      expect(secondSweep).toEqual([]);
    } finally {
      index.close();
    }
  });

  test("personal-scoped wiki pages lazily route into wiki/spaces/general without top-level wiki/general", async () => {
    const { home, store, index } = await makeFixture();
    try {
      const { existsSync } = await import("node:fs");
      // Fresh store should not create wiki/general or empty wiki/spaces/general eagerly
      expect(existsSync(path.join(home, "wiki", "general"))).toBe(false);
      expect(existsSync(path.join(home, "wiki", "spaces", "general"))).toBe(false);
      const initialIndex = (await store.storage.read("wiki/index.md"))!.content;
      expect(initialIndex).not.toContain("## General");

      // Explicitly remembering a personal-scoped concept writes lazily to wiki/spaces/general/
      const res = await rememberItem(store, index, {
        title: "Cross Space Heuristic",
        content: "Measure latency percentiles (p50/p95/p99) instead of averages.",
        scope: "personal",
        kind: "concept",
        entities: ["latency", "percentiles"],
      });

      expect(res.path).toBe("wiki/spaces/general/concepts/cross-space-heuristic.md");
      expect(existsSync(path.join(home, "wiki", "general"))).toBe(false);

      const savedDoc = parseMarkdownDocument((await store.storage.read(res.path))!.content);
      expect(savedDoc.frontmatter.uri).toBe(
        "zhi://space/general/concepts/cross-space-heuristic",
      );

      // Sub-index, top index, dashboard, and A-tier routing card all treat `general` uniformly
      const subIdx = await store.storage.read("wiki/spaces/general/_index.md");
      expect(subIdx?.content).toContain("# Space: general");
      expect(subIdx?.content).toContain("Cross Space Heuristic");

      const topIdx = (await store.storage.read("wiki/index.md"))!.content;
      expect(topIdx).toContain("## Space: general");
      expect(topIdx).not.toContain("## General");

      await generateDashboard(store, index);
      const dashboard = (await store.storage.read("wiki/_dashboard.md"))!.content;
      expect(dashboard).toContain("[[spaces/general/_index|general]]");

      const startup = await assembleStartupContext(store, { currentSpace: "personal" });
      expect(startup.text).toContain("**space:general**");
      expect(startup.text).toContain("Cross Space Heuristic");
    } finally {
      index.close();
    }
  });
});
