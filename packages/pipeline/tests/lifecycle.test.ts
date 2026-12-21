import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore, parseMarkdownDocument, writeDocumentAsAi } from "@zhi/core";
import { type EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";
import {
  type ConsolidationExtractionPayload,
  type LlmClient,
  assembleFirstTurnPreRecall,
  captureHookEvent,
  consolidate,
  generateDashboard,
  ingestSource,
  lintStore,
  refreshWikiIndexes,
  rememberItem,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "zhi-lifecycle-test-"));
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

describe("L3-004: Hot/Cold Lifecycle, Update-in-Place, Orphan Retirement & Dashboard", () => {
  test("B-tier pre-recall restricts to 90d hot set, C-tier searches full corpus, and zhi_read re-warms cold docs", async () => {
    const { store, index } = await makeFixture();
    try {
      const now = new Date("2026-12-19T12:00:00Z");
      const oldDate = new Date("2026-07-01T12:00:00Z"); // ~171 days old -> cold
      const recentDate = new Date("2026-12-15T12:00:00Z"); // 4 days old -> hot

      const coldDoc = await rememberItem(
        store,
        index,
        {
          title: "Cert Signing Pitfall",
          content: "Codesign certificate error errSecInternalComponent requires unlocking login keychain.",
          scope: "space:zhi",
          kind: "playbook",
        },
        { now: oldDate },
      );

      const hotDoc = await rememberItem(
        store,
        index,
        {
          title: "Cert Signing Automation",
          content: "Codesign certificate automation runs in CI with ephemeral keychain.",
          scope: "space:zhi",
          kind: "playbook",
        },
        { now: recentDate },
      );

      // B-tier pre-recall: hotOnly excludes cold doc, keeps hot doc
      const preBefore = await assembleFirstTurnPreRecall(store, index, {
        query: "Codesign certificate keychain",
        currentSpace: "space:zhi",
        minScore: 0.005,
        now,
      });
      expect(preBefore.hitIds).toContain(hotDoc.id);
      expect(preBefore.hitIds).not.toContain(coldDoc.id);

      // C-tier full search: finds BOTH hot and cold, with hot ranked ahead of cold
      const fullSearch = await index.search({
        query: "Codesign certificate keychain",
        currentSpace: "space:zhi",
        hotWindowDays: 90,
        nowMs: now.getTime(),
      });
      expect(fullSearch.hits.map((h) => h.id)).toContain(hotDoc.id);
      expect(fullSearch.hits.map((h) => h.id)).toContain(coldDoc.id);
      expect(fullSearch.hits[0]?.id).toBe(hotDoc.id);
      expect(fullSearch.hits.find((h) => h.id === coldDoc.id)?.temperature).toBe("cold");

      // Reading the cold doc via zhi_read records recall and re-warms it into the 90d Hot Set
      const readRes = index.readDocument(coldDoc.id, { now });
      expect(readRes?.id).toBe(coldDoc.id);
      expect(index.getTelemetry(coldDoc.id).recallCount).toBe(1);

      const preAfter = await assembleFirstTurnPreRecall(store, index, {
        query: "Codesign certificate keychain",
        currentSpace: "space:zhi",
        minScore: 0.005,
        now,
      });
      expect(preAfter.hitIds).toContain(coldDoc.id);
    } finally {
      index.close();
    }
  });

  test("refreshWikiIndexes caps space _index.md to top hot entries (pinned first) and collapses overflow", async () => {
    const { store, index } = await makeFixture();
    try {
      const cfg = await store.getConfig();
      await store.saveConfig({
        ...cfg,
        loop: { ...cfg.loop, index_hot_limit: 3, hot_window_days: 90 },
      });

      const now = new Date("2026-12-19T12:00:00Z");
      const oldDate = new Date("2026-06-01T12:00:00Z");

      // 1 pinned old doc (always hot & prioritized first)
      await rememberItem(
        store,
        index,
        {
          title: "Pinned Foundation Rule",
          content: "Core architectural invariant.",
          scope: "space:zhi",
          kind: "decision",
          pinned: true,
        },
        { now: oldDate },
      );

      // 4 recent docs
      for (let i = 1; i <= 4; i++) {
        await rememberItem(
          store,
          index,
          {
            title: `Recent Decision ${i}`,
            content: `Decision details number ${i}.`,
            scope: "space:zhi",
            kind: "decision",
          },
          { now: new Date(now.getTime() - i * 86_400_000) },
        );
      }

      await refreshWikiIndexes(store, index, now);
      const subIdx = await store.storage.read("wiki/spaces/zhi/_index.md");
      expect(subIdx).not.toBeNull();
      const hotSection = subIdx!.content.split("## Cold / More")[0] ?? "";
      const coldSection = subIdx!.content.split("## Cold / More")[1] ?? "";
      const hotBullets = hotSection
        .split("\n")
        .filter((l) => l.trim().startsWith("- ["));
      const coldBullets = coldSection
        .split("\n")
        .filter((l) => l.trim().startsWith("- ["));
      // ## Hot caps to index_hot_limit=3 (pinned first), while ## Cold / More preserves remaining 2 active pages on disk (up to 10k)
      expect(hotBullets.length).toBe(3);
      expect(hotBullets[0]).toContain("Pinned Foundation Rule");
      expect(coldBullets.length).toBe(2);
    } finally {
      index.close();
    }
  });

  test("consolidate supports Update-in-Place via update_target_id for curated ingests and hard-blocks automatic sessions from mutating wiki/", async () => {
    const { store, index } = await makeFixture();
    try {
      const now = new Date("2026-12-19T23:00:00Z");
      // Seed an AI-authored wiki page
      const seeded = await rememberItem(
        store,
        index,
        {
          title: "SQLite Locking Playbook",
          content: "Enable WAL mode to avoid reader/writer stalls.",
          scope: "space:zhi",
          kind: "playbook",
          author: "ai",
        },
        { now: new Date("2026-12-18T10:00:00Z") },
      );

      // 1. Curated user ingest (`ingest` bucket) -> gets wiki catalog + Update-in-Place
      await ingestSource(
        store,
        index,
        {
          kind: "text",
          title: "SQLite Concurrency Guide",
          content: "Also set busy_timeout when multiple processes write SQLite.",
          scope: "space:zhi",
        },
        { queueForConsolidation: true, now },
      );

      let sawCatalogInPrompt = false;
      const mockLlm: LlmClient = {
        async completeJson<T>(_sys: string, userPrompt: string): Promise<T> {
          if (userPrompt.includes(seeded.id) && userPrompt.includes("SQLite Locking Playbook")) {
            sawCatalogInPrompt = true;
          }
          const rawMatch = /\[(raw:[0-9A-Z]+)\]/.exec(userPrompt);
          const payload: ConsolidationExtractionPayload = {
            daily_summary: "Updated SQLite locking playbook with busy_timeout.",
            items: [
              {
                title: "SQLite Locking Playbook",
                content: "Also configure busy_timeout for concurrent writers.",
                scope: "space:zhi",
                kind: "playbook",
                sources: [rawMatch![1]!],
                update_target_id: seeded.id,
              },
            ],
          };
          return payload as T;
        },
      };

      const rep1 = await consolidate(store, index, {
        mode: "daily",
        llm: mockLlm,
        now,
      });
      expect(sawCatalogInPrompt).toBe(true);
      expect(rep1.writtenPaths).toContain(seeded.path);
      expect(rep1.conflictPaths).toEqual([]);

      const afterUpdate = await store.storage.read(seeded.path);
      expect(afterUpdate?.content).toContain("Enable WAL mode");
      expect(afterUpdate?.content).toContain("Also configure busy_timeout");

      // 2. Human manually edits that wiki page -> next curated ingest Update-in-Place goes to staging/conflicts/
      await store.storage.write(
        seeded.path,
        `${afterUpdate!.content}\n\nHuman handwritten note.`,
      );
      await ingestSource(
        store,
        index,
        {
          kind: "text",
          title: "SQLite Concurrency Guide Part 2",
          content: "Another SQLite concurrency detail.",
          scope: "space:zhi",
        },
        { queueForConsolidation: true, now: new Date("2026-12-20T10:00:00Z") },
      );

      const rep2 = await consolidate(store, index, {
        mode: "daily",
        llm: mockLlm,
        now: new Date("2026-12-20T23:00:00Z"),
      });
      expect(rep2.conflictPaths.length).toBe(1);
      const humanPreserved = await store.storage.read(seeded.path);
      expect(humanPreserved?.content).toContain("Human handwritten note.");

      // 3. Plan A hard gate: automatic daily session (`codex`) attempting to emit playbook + update_target_id
      // MUST NOT touch wiki/, MUST NOT create conflicts, and cleanly downgrades to working/tasks/.
      sawCatalogInPrompt = false;
      await captureHookEvent(store, {
        harness: "codex",
        event: "Stop",
        sessionId: "session-hard-gate",
        scope: "space:zhi",
        text: "Today we inspected SQLite busy_timeout during a routine debugging task.",
      });

      const rep3 = await consolidate(store, index, {
        mode: "daily",
        llm: mockLlm,
        now: new Date("2026-12-21T23:00:00Z"),
      });
      expect(sawCatalogInPrompt).toBe(false);
      expect(rep3.conflictPaths).toEqual([]);
      expect(rep3.writtenPaths.some((p) => p.startsWith("wiki/"))).toBe(false);
      expect(rep3.writtenPaths.some((p) => p.startsWith("working/tasks/"))).toBe(true);
    } finally {
      index.close();
    }
  });

  test("weekly mode soft-retires 365d orphan cold docs while preserving pinned and wikilinked docs", async () => {
    const { store, index } = await makeFixture();
    try {
      const now = new Date("2026-12-20T23:30:00Z");
      const ancient = new Date("2025-10-01T12:00:00Z"); // > 440 days old

      const orphan = await rememberItem(
        store,
        index,
        {
          title: "Ancient Orphan Note",
          content: "Nobody ever linked or recalled this.",
          scope: "space:zhi",
          kind: "concept",
        },
        { now: ancient },
      );

      const linked = await rememberItem(
        store,
        index,
        {
          title: "Ancient Linked Concept",
          content: "Foundational concept referenced by newer pages.",
          scope: "space:zhi",
          kind: "concept",
        },
        { now: ancient },
      );

      const pinned = await rememberItem(
        store,
        index,
        {
          title: "Ancient Pinned Invariant",
          content: "Manually pinned forever.",
          scope: "space:zhi",
          kind: "decision",
          pinned: true,
        },
        { now: ancient },
      );

      // Recent active doc linking to `linked`
      const relSlug = linked.path.replace(/^wiki\/spaces\/zhi\//, "").replace(/\.md$/, "");
      await rememberItem(
        store,
        index,
        {
          title: "Active Referencing Doc",
          content: `Builds directly on [[${relSlug}|Ancient Linked Concept]].`,
          scope: "space:zhi",
          kind: "decision",
        },
        { now: new Date("2026-12-18T12:00:00Z") },
      );

      const report = await consolidate(store, index, { mode: "weekly", now });
      expect(report.retiredExpired).toContain(orphan.path);
      expect(report.retiredExpired).not.toContain(linked.path);
      expect(report.retiredExpired).not.toContain(pinned.path);

      // Physical file still exists on disk with status: retired
      const orphanSnap = await store.storage.read(orphan.path);
      expect(orphanSnap).not.toBeNull();
      expect(parseMarkdownDocument(orphanSnap!.content).frontmatter.status).toBe("retired");
    } finally {
      index.close();
    }
  });

  test("detects high-similarity duplicate pairs, generates wiki/_dashboard.md, and passes store.doctor()", async () => {
    const { store, index } = await makeFixture();
    try {
      const constantEmbedder: EmbeddingProvider = {
        async embed(texts: string[]) {
          return {
            model: "test-const",
            vectors: texts.map(() => new Float32Array([0.6, 0.8, 0.0])),
          };
        },
      };

      const d1 = await rememberItem(
        store,
        index,
        {
          title: "Proxy Setup Guide A",
          content: "Configure macOS scutil proxy for launchd.",
          scope: "space:zhi",
          kind: "playbook",
        },
        { embedder: constantEmbedder },
      );
      await rememberItem(
        store,
        index,
        {
          title: "Proxy Setup Guide B",
          content: "Configure macOS scutil proxy for launchd background tasks.",
          scope: "space:zhi",
          kind: "playbook",
        },
        { embedder: constantEmbedder },
      );

      index.recordRecall([d1.id]);

      const lint = await lintStore(store, new Date(), index);
      expect(lint.issues.some((i) => i.code === "duplicate_candidate")).toBe(true);

      const dash = await generateDashboard(store, index);
      expect(dash.path).toBe("wiki/_dashboard.md");
      expect(dash.duplicatePairsCount).toBeGreaterThanOrEqual(1);
      expect(dash.topRecalledCount).toBe(1);

      const dashSnap = await store.storage.read("wiki/_dashboard.md");
      expect(dashSnap?.content).toContain("# Zhi Knowledge Dashboard");
      expect(dashSnap?.content).toContain("Proxy Setup Guide A");
      expect(dashSnap?.content).toContain("Proxy Setup Guide B");

      // doctor() must treat wiki/_dashboard.md as derived view and pass with 0 frontmatter errors
      const docReport = await store.doctor();
      const fmCheck = docReport.checks.find((c) => c.name === "markdown_frontmatter");
      expect(fmCheck?.status).toBe("ok");
    } finally {
      index.close();
    }
  });

  test("B-tier prerecall rejects low-similarity vector noise and A-tier preference/daily kinds", async () => {
    const { store, index } = await makeFixture();
    try {
      // Simulate bge-m3 baseline similarity (~0.38) between unrelated query and a hot decision + preference
      const lowSimEmbedder: EmbeddingProvider = {
        async embed(texts: string[]) {
          return {
            model: "test-bge-like",
            vectors: texts.map((t) =>
              t.includes("unrelated quantum")
                ? new Float32Array([1.0, 0.0, 0.0])
                : new Float32Array([0.38, 0.925, 0.0]),
            ),
          };
        },
      };

      await rememberItem(
        store,
        index,
        {
          title: "Native SQLite Storage Decision",
          content: "Use native bun:sqlite without external ORM.",
          scope: "space:zhi",
          kind: "decision",
        },
        { embedder: lowSimEmbedder },
      );
      await rememberItem(
        store,
        index,
        {
          title: "User Preference",
          content: "Prefer concise answers for unrelated quantum topics.",
          scope: "personal",
          kind: "preference",
        },
        { embedder: lowSimEmbedder },
      );

      const pre = await assembleFirstTurnPreRecall(
        store,
        index,
        {
          query: "unrelated quantum",
          currentSpace: "space:zhi",
        },
        lowSimEmbedder,
      );
      // Both unrelated low-cosine decision (0.38 < 0.52) and A-tier preference must be filtered out
      expect(pre.hitIds).toEqual([]);
      expect(pre.text).toBe("");
    } finally {
      index.close();
    }
  });

  test("wiki/index.md and space _index.md surface cold-page coverage tags and top hot pages to prevent cold-doc starvation", async () => {
    const { store, index } = await makeFixture();
    const now = new Date("2026-12-20T00:00:00Z");
    const oldDate = new Date("2026-06-01T00:00:00Z"); // >90d cold

    try {
      await rememberItem(
        store,
        index,
        {
          title: "Hot Context Engineering Guide",
          content: "Active hot page about context budgets.",
          scope: "space:ai-engineering",
          kind: "concept",
          entities: ["context-engineering"],
        },
        { now },
      );

      // Cold doc (>90d) with distinct entities -> must NOT be starved out of navigation tags!
      await rememberItem(
        store,
        index,
        {
          title: "Wasm QuickJS Sandbox",
          content: "Cold architecture note on in-process WASM sandboxing.",
          scope: "space:ai-engineering",
          kind: "concept",
          entities: ["wasm-quickjs-sandbox"],
        },
        { now: oldDate },
      );

      // Cold doc with empty entities -> slug fallback tag must appear!
      await rememberItem(
        store,
        index,
        {
          title: "Prompt Caching Deep Dive",
          content: "Cold architecture note on KV prefix caching.",
          scope: "space:ai-engineering",
          kind: "concept",
          entities: [],
        },
        { now: oldDate },
      );

      await refreshWikiIndexes(store, index, now);

      const topIndex = (await store.storage.read("wiki/index.md"))!.content;
      const spaceIndex = (await store.storage.read("wiki/spaces/ai-engineering/_index.md"))!.content;

      // Top-level wiki/index.md includes full Hot + Cold / More sections AND cold-page coverage tags
      expect(topIndex).toContain("Hot Context Engineering Guide");
      expect(topIndex).toContain("## Space: ai-engineering");
      expect(topIndex).toContain("### Cold / More");
      expect(topIndex).toContain("**tags**:");
      expect(topIndex).toContain("`wasm-quickjs-sandbox`");
      expect(topIndex).toContain("`prompt-caching-deep-dive`");

      // Per-space _index.md also surfaces cold-page coverage tags AND full Cold / More section
      expect(spaceIndex).toContain("**tags (含冷页覆盖)**:");
      expect(spaceIndex).toContain("## Cold / More");
      expect(spaceIndex).toContain("`wasm-quickjs-sandbox`");
      expect(spaceIndex).toContain("`prompt-caching-deep-dive`");

      // A-tier startup context renders the dense Routing Card (<= 800t) with Route guidance + Hot + Cold/More
      const { assembleStartupContext } = await import("../src/context.ts");
      const startup = await assembleStartupContext(store, {
        currentSpace: "space:unrelated-dir",
        now,
      });
      expect(startup.text).toContain("Route: prefer `zhi_search");
      expect(startup.text).toContain("grep`/`glob");
      expect(startup.text).toContain("Hot Context Engineering Guide");
      expect(startup.text).toContain("Wasm QuickJS Sandbox");
      expect(startup.text).toContain("Prompt Caching Deep Dive");
      const mapStat = startup.sectionStats.find((s) => s.bucket === "space_index");
      expect(mapStat?.tokens).toBeLessThanOrEqual(800);
    } finally {
      index.close();
    }
  });
});
