import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ZhiDocument,
  ZhiStore,
  generateUlid,
  writeDocumentAsAi,
} from "@zhi/core";
import {
  type EmbeddingProvider,
  ZhiIndex,
  buildFtsQuery,
  segmentText,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempStore(): Promise<{ store: ZhiStore; home: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), "zhi-index-test-"));
  tempDirs.push(home);
  const store = ZhiStore.openLocal(home);
  await store.init();
  return { store, home };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Deterministic toy embedder mapping semantic concept buckets to 4D unit vectors.
 * Allows testing vector cosine recall without calling an external API.
 */
class MockEmbedder implements EmbeddingProvider {
  async embed(texts: string[]) {
    const vectors = texts.map((text) => {
      const lower = text.toLowerCase();
      const v = new Float32Array([
        lower.includes("database") || lower.includes("sqlite") || lower.includes("索引") ? 1 : 0.05,
        lower.includes("deploy") || lower.includes("release") || lower.includes("发布") ? 1 : 0.05,
        lower.includes("latency") || lower.includes("cache") || lower.includes("性能") ? 1 : 0.05,
        lower.includes("obsidian") || lower.includes("markdown") || lower.includes("笔记") ? 1 : 0.05,
      ]);
      const norm = Math.sqrt(v[0]! ** 2 + v[1]! ** 2 + v[2]! ** 2 + v[3]! ** 2);
      for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm;
      return v;
    });
    return { model: "mock-embed-v1", vectors };
  }
}

function makeWikiDoc(overrides: Partial<ZhiDocument["frontmatter"]> & { body: string }): ZhiDocument {
  const id = overrides.id ?? generateUlid();
  return {
    frontmatter: {
      id,
      uri: overrides.uri ?? `zhi://space/zhi/decisions/${id.toLowerCase()}`,
      scope: overrides.scope ?? "space:zhi",
      kind: overrides.kind ?? "decision",
      status: overrides.status ?? "active",
      pinned: overrides.pinned ?? false,
      ttl_days: overrides.ttl_days ?? null,
      supersedes: overrides.supersedes ?? [],
      superseded_by: overrides.superseded_by ?? null,
      sources: overrides.sources ?? ["raw:01JXYZ00000000000000000000"],
      entities: overrides.entities ?? [],
      created_at: overrides.created_at ?? "2026-12-18T08:00:00Z",
      updated_at: overrides.updated_at ?? "2026-12-18T08:00:00Z",
      last_ai_hash: null,
    },
    body: overrides.body,
  };
}

describe("tokenizer", () => {
  test("segments mixed Chinese and English cleanly and safely builds FTS queries", () => {
    const seg = segmentText("本地优先的个人知识库使用 bun:sqlite FTS5");
    expect(seg).toContain("本地");
    expect(seg).toContain("知识");
    expect(seg).toContain("bun:sqlite");
    expect(seg).toContain("fts5");

    // Special syntax characters must not break FTS5 MATCH query
    const fts = buildFtsQuery('error: "foo/bar" [baz]* -qux');
    expect(fts).not.toBeNull();
  });
});

describe("ZhiIndex (Slice 2)", () => {
  test("supports Chinese/English BM25, RAG vector fusion, and 1-hop graph expansion", async () => {
    const { store } = await makeTempStore();
    const embedder = new MockEmbedder();

    const sqliteDoc = makeWikiDoc({
      uri: "zhi://space/zhi/decisions/sqlite-engine",
      entities: ["sqlite", "fts5"],
      body: "# 本地 SQLite 中文分词检索引擎选型\n\n采用单文件 SQLite 配合中文分词实现混合检索。参见 [[playbooks/rebuild-index]]。",
    });
    const playbookDoc = makeWikiDoc({
      uri: "zhi://space/zhi/playbooks/rebuild-index",
      kind: "playbook",
      entities: ["sqlite"],
      body: "# 操作手册\n\n当派生文件异常时执行一键清理与恢复步骤。",
    });
    const deployDoc = makeWikiDoc({
      uri: "zhi://space/other/playbooks/release",
      scope: "space:other",
      kind: "playbook",
      entities: ["release"],
      body: "# 发布流程\n\n发版前必须运行全量集成测试并打 tag。",
    });

    await writeDocumentAsAi(store.storage, "wiki/spaces/zhi/decisions/sqlite-engine.md", sqliteDoc);
    await writeDocumentAsAi(store.storage, "wiki/spaces/zhi/playbooks/rebuild-index.md", playbookDoc);
    await writeDocumentAsAi(store.storage, "wiki/spaces/other/playbooks/release.md", deployDoc);

    const idx = ZhiIndex.openForStore(store);
    try {
      const report = await idx.reindex(store, embedder);
      expect(report.indexedDocuments).toBeGreaterThanOrEqual(7);
      expect(report.indexedEmbeddings).toBeGreaterThanOrEqual(7);
      expect(report.skippedFiles).toEqual([]);

      // Hybrid Chinese query should hit sqliteDoc via BM25 + vector AND pull playbookDoc via graph!
      const res = await idx.search(
        { query: "中文分词 SQLite 索引", currentSpace: "space:zhi" },
        embedder,
      );
      expect(res.hits.length).toBeGreaterThanOrEqual(2);
      expect(res.hits[0]?.uri).toBe("zhi://space/zhi/decisions/sqlite-engine");
      expect(res.hits[0]?.matchedVia).toContain("bm25");
      expect(res.hits[0]?.matchedVia).toContain("vector");

      const graphPulled = res.hits.find(
        (h) => h.uri === "zhi://space/zhi/playbooks/rebuild-index",
      );
      expect(graphPulled).toBeDefined();
      expect(graphPulled?.matchedVia).toContain("graph");

      // Read resolves by URI and includes incoming/outgoing links
      const readPlaybook = idx.readDocument("zhi://space/zhi/playbooks/rebuild-index");
      expect(readPlaybook).not.toBeNull();
      expect(readPlaybook?.incomingLinks.some((l) => l.uri === "zhi://space/zhi/decisions/sqlite-engine")).toBe(true);
    } finally {
      idx.close();
    }
  });

  test("filters superseded/retired items by default and exposes them when includeHistory=true", async () => {
    const { store } = await makeTempStore();
    const oldId = generateUlid(1766000000000);
    const newId = generateUlid(1766040000000);

    const oldDecision = makeWikiDoc({
      id: oldId,
      uri: "zhi://space/zhi/decisions/driver-v1",
      status: "superseded",
      superseded_by: newId,
      updated_at: "2026-12-01T00:00:00Z",
      body: "# 数据库驱动 v1\n\n使用旧版驱动 alpha-driver 连接。",
    });
    const newDecision = makeWikiDoc({
      id: newId,
      uri: "zhi://space/zhi/decisions/driver-v2",
      status: "active",
      supersedes: [oldId],
      updated_at: "2026-12-18T00:00:00Z",
      body: "# 数据库驱动 v2\n\n已升级至新版驱动 beta-driver，淘汰 alpha-driver。",
    });

    await writeDocumentAsAi(store.storage, "wiki/spaces/zhi/decisions/driver-v1.md", oldDecision);
    await writeDocumentAsAi(store.storage, "wiki/spaces/zhi/decisions/driver-v2.md", newDecision);

    const idx = ZhiIndex.openForStore(store);
    try {
      await idx.reindex(store);

      // Default search excludes superseded oldDecision
      const currentOnly = await idx.search({ query: "alpha-driver 数据库驱动" });
      expect(currentOnly.hits.some((h) => h.id === newId)).toBe(true);
      expect(currentOnly.hits.some((h) => h.id === oldId)).toBe(false);

      // Explicit includeHistory brings back oldDecision ranked below active newDecision
      const withHistory = await idx.search({
        query: "alpha-driver 数据库驱动",
        includeHistory: true,
      });
      expect(withHistory.hits.some((h) => h.id === oldId)).toBe(true);
      expect(withHistory.hits[0]?.id).toBe(newId);
    } finally {
      idx.close();
    }
  });

  test("rebuilds index losslessly after deleting index/zhi.sqlite", async () => {
    const { store, home } = await makeTempStore();
    const doc = makeWikiDoc({
      uri: "zhi://space/zhi/concepts/rebuildable",
      entities: ["rebuild"],
      body: "# 可重建索引验证\n\n删除数据库后单条命令完整恢复。",
    });
    await writeDocumentAsAi(store.storage, "wiki/spaces/zhi/concepts/rebuildable.md", doc);

    const idx1 = ZhiIndex.openForStore(store);
    await idx1.reindex(store);
    const statsBefore = idx1.stats();
    idx1.close();

    // Physically delete SQLite file and WAL/SHM
    await rm(path.join(home, "index", "zhi.sqlite"), { force: true });
    await rm(path.join(home, "index", "zhi.sqlite-wal"), { force: true });
    await rm(path.join(home, "index", "zhi.sqlite-shm"), { force: true });

    const idx2 = ZhiIndex.openForStore(store);
    try {
      await idx2.reindex(store);
      const statsAfter = idx2.stats();
      expect(statsAfter.documents).toBe(statsBefore.documents);
      expect(statsAfter.chunks).toBe(statsBefore.chunks);
      expect(statsAfter.relations).toBe(statsBefore.relations);

      const res = await idx2.search({ query: "可重建索引" });
      expect(res.hits[0]?.uri).toBe("zhi://space/zhi/concepts/rebuildable");
    } finally {
      idx2.close();
    }
  });
});
