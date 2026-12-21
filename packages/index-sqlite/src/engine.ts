import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  type DocumentKind,
  type DocumentStatus,
  type ScopeRef,
  type TaskState,
  type TokenEncoding,
  type ZhiStore,
  countTokens,
  extractWikiLinks,
  parseMarkdownDocument,
  parseRawDocument,
  truncateToTokenBudget,
} from "@zhi/core";
import { chunkMarkdown, extractSummary, extractTitle } from "./chunker.ts";
import { initializeSchema, resetAllTables } from "./schema.ts";
import { buildFtsQuery, segmentText } from "./tokenizer.ts";

export interface EmbeddingBatchResult {
  model: string;
  vectors: Float32Array[];
}

export interface EmbeddingProvider {
  embed(texts: string[]): Promise<EmbeddingBatchResult>;
}

export interface SearchOptions {
  query: string;
  scope?: ScopeRef | undefined;
  currentSpace?: ScopeRef | undefined;
  kind?: DocumentKind | undefined;
  topK?: number | undefined;
  maxCardRefs?: number | undefined;
  includeHistory?: boolean | undefined;
  includeRaw?: boolean | undefined;
  hotOnly?: boolean | undefined;
  hotWindowDays?: number | undefined;
  minVectorSimilarity?: number | undefined;
  nowMs?: number | undefined;
}

export interface SearchHit {
  id: string;
  uri: string;
  path: string;
  scope: ScopeRef;
  kind: DocumentKind;
  status: DocumentStatus;
  taskState?: TaskState | null | undefined;
  title: string;
  snippet: string;
  sources: string[];
  totalSources?: number | undefined;
  entities: string[];
  totalEntities?: number | undefined;
  links: string[];
  totalLinks?: number | undefined;
  supersedes: string[];
  supersededBy: string | null;
  updatedAt: string;
  score: number;
  vectorScore?: number | undefined;
  matchedVia: Array<"bm25" | "vector" | "graph">;
  temperature: "hot" | "cold";
  recallCount: number;
  lastRecalledAt: string | null;
}

export interface DocTelemetry {
  recallCount: number;
  lastRecalledAt: string | null;
}

export interface DuplicateCandidatePair {
  docA: { id: string; path: string; title: string; scope: string };
  docB: { id: string; path: string; title: string; scope: string };
  similarity: number;
}

export interface SearchResponse {
  query: string;
  notice: string;
  totalCandidates: number;
  scannedEmbeddings?: number | undefined;
  hits: SearchHit[];
}

export interface DocumentOutlineEntry {
  heading: string;
  level: number;
  offsetChars: number;
  lengthChars: number;
  tokens: number;
}

export interface ReadDocumentOptions {
  recordRecall?: boolean | undefined;
  now?: Date | undefined;
  maxTokens?: number | undefined;
  indexMaxTokens?: number | undefined;
  offsetChars?: number | undefined;
  section?: string | undefined;
  encoding?: TokenEncoding | undefined;
}

export interface ReadResult {
  id: string;
  uri: string;
  path: string;
  scope: ScopeRef;
  kind: DocumentKind;
  status: DocumentStatus;
  taskState?: TaskState | null | undefined;
  title: string;
  body: string;
  sources: string[];
  entities: string[];
  supersedes: string[];
  supersededBy: string | null;
  outgoingLinks: string[];
  incomingLinks: Array<{ id: string; uri: string; title: string; relType: string }>;
  createdAt: string;
  updatedAt: string;
  totalChars: number;
  totalTokens: number;
  returnedTokens: number;
  offsetChars: number;
  nextOffsetChars: number | null;
  truncated: boolean;
  truncationNotice: string | null;
  outline: DocumentOutlineEntry[];
}

export interface IndexStats {
  documents: number;
  chunks: number;
  embeddings: number;
  relations: number;
  lastReindexedAt: string | null;
}

export interface ReindexReport {
  indexedDocuments: number;
  indexedChunks: number;
  indexedEmbeddings: number;
  indexedRelations: number;
  skippedFiles: string[];
  durationMs: number;
}

interface DocRow {
  id: string;
  path: string;
  uri: string;
  scope: string;
  kind: string;
  status: string;
  pinned: number;
  ttl_days: number | null;
  task_state: string | null;
  title: string;
  summary: string;
  body: string;
  sources_json: string;
  entities_json: string;
  supersedes_json: string;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
  etag: string;
}

const INDEXABLE_PREFIXES = ["profile", "working", "wiki", "raw"] as const;
const RRF_K = 60;

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function float32ToBuffer(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function bufferToFloat32(bytes: Uint8Array): Float32Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

function normalizeEntityKey(entity: string): string {
  return `entity:${entity.trim().toLowerCase()}`;
}

function normalizeLinkKey(target: string): string {
  return `link:${target.trim().toLowerCase().replace(/\.md$/i, "")}`;
}

function computeRecencyMultiplier(updatedAtIso: string, nowMs: number): number {
  const ts = Date.parse(updatedAtIso);
  if (Number.isNaN(ts)) return 1.0;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  // Smooth decay: 1.25x for brand-new items, ~1.0x around 90 days, floors at 0.85x
  return 0.85 + 0.4 / (1 + ageDays / 45);
}

export function isDocumentHot(params: {
  pinned: boolean;
  taskState?: string | null | undefined;
  createdAt: string;
  updatedAt: string;
  lastRecalledAt: string | null;
  hotWindowDays: number;
  nowMs: number;
}): boolean {
  if (params.pinned || params.taskState === "ongoing") return true;
  const windowMs = Math.max(1, params.hotWindowDays) * 86_400_000;
  const timestamps = [
    Date.parse(params.updatedAt),
    Date.parse(params.createdAt),
    params.lastRecalledAt ? Date.parse(params.lastRecalledAt) : Number.NaN,
  ];
  for (const ts of timestamps) {
    if (!Number.isNaN(ts) && params.nowMs - ts <= windowMs) {
      return true;
    }
  }
  return false;
}

function buildMarkdownOutline(
  body: string,
  encoding: TokenEncoding,
): DocumentOutlineEntry[] {
  const headings: Array<{ heading: string; level: number; offsetChars: number }> = [];
  const regex = /^(#{1,3})\s+(.+?)\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(body)) !== null) {
    headings.push({
      level: m[1]!.length,
      heading: m[2]!.trim(),
      offsetChars: m.index,
    });
  }
  return headings.map((h, idx) => {
    let end = body.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        end = headings[j]!.offsetChars;
        break;
      }
    }
    const slice = body.slice(h.offsetChars, end);
    return {
      heading: h.heading,
      level: h.level,
      offsetChars: h.offsetChars,
      lengthChars: slice.length,
      tokens: countTokens(slice, encoding),
    };
  });
}

function computeScopeMultiplier(
  docScope: string,
  currentSpace?: ScopeRef,
): number {
  if (!currentSpace) return 1.0;
  if (docScope === currentSpace) return 1.3;
  if (docScope.startsWith(`${currentSpace}/`)) return 1.25;
  if (docScope === "personal") return 1.1;
  return 0.9;
}

export class ZhiIndex {
  private readonly db: Database;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    initializeSchema(this.db);
  }

  static openForStore(store: ZhiStore): ZhiIndex {
    const dbPath = path.join(store.storage.location, "index", "zhi.sqlite");
    return new ZhiIndex(dbPath);
  }

  close(): void {
    this.db.close();
  }

  stats(): IndexStats {
    const docCount = (
      this.db.query("SELECT COUNT(*) as c FROM documents").get() as { c: number }
    ).c;
    const chunkCount = (
      this.db.query("SELECT COUNT(*) as c FROM chunks").get() as { c: number }
    ).c;
    const embCount = (
      this.db.query("SELECT COUNT(*) as c FROM chunk_embeddings").get() as {
        c: number;
      }
    ).c;
    const relCount = (
      this.db.query("SELECT COUNT(*) as c FROM relations").get() as { c: number }
    ).c;
    const lastReindexedRow = this.db
      .query("SELECT value FROM meta WHERE key = 'last_reindexed_at'")
      .get() as { value: string } | null;

    return {
      documents: docCount,
      chunks: chunkCount,
      embeddings: embCount,
      relations: relCount,
      lastReindexedAt: lastReindexedRow?.value ?? null,
    };
  }

  recordRecall(docIds: string[], nowIso: string = new Date().toISOString()): void {
    const unique = Array.from(new Set(docIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return;
    const stmt = this.db.query(
      `INSERT INTO doc_telemetry (doc_id, recall_count, last_recalled_at)
       VALUES (?, 1, ?)
       ON CONFLICT(doc_id) DO UPDATE SET
         recall_count = doc_telemetry.recall_count + 1,
         last_recalled_at = CASE
           WHEN doc_telemetry.last_recalled_at IS NULL OR excluded.last_recalled_at > doc_telemetry.last_recalled_at
           THEN excluded.last_recalled_at
           ELSE doc_telemetry.last_recalled_at
         END`,
    );
    const tx = this.db.transaction(() => {
      for (const id of unique) {
        stmt.run(id, nowIso);
      }
    });
    tx();
  }

  getTelemetry(docId: string): DocTelemetry {
    const row = this.db
      .query("SELECT recall_count, last_recalled_at FROM doc_telemetry WHERE doc_id = ?")
      .get(docId) as { recall_count: number; last_recalled_at: string | null } | null;
    return {
      recallCount: row?.recall_count ?? 0,
      lastRecalledAt: row?.last_recalled_at ?? null,
    };
  }

  getAllTelemetry(): Map<string, DocTelemetry> {
    const rows = this.db
      .query("SELECT doc_id, recall_count, last_recalled_at FROM doc_telemetry")
      .all() as Array<{
      doc_id: string;
      recall_count: number;
      last_recalled_at: string | null;
    }>;
    const map = new Map<string, DocTelemetry>();
    for (const r of rows) {
      map.set(r.doc_id, {
        recallCount: r.recall_count,
        lastRecalledAt: r.last_recalled_at,
      });
    }
    return map;
  }

  getTopRecalled(limit: number = 10): Array<{
    id: string;
    uri: string;
    path: string;
    title: string;
    kind: string;
    scope: string;
    recallCount: number;
    lastRecalledAt: string | null;
  }> {
    const rows = this.db
      .query(
        `SELECT d.id, d.uri, d.path, d.title, d.kind, d.scope,
                t.recall_count, t.last_recalled_at
         FROM doc_telemetry t
         JOIN documents d ON d.id = t.doc_id
         WHERE d.status = 'active' AND d.kind NOT IN ('raw', 'index') AND t.recall_count > 0
         ORDER BY t.recall_count DESC, t.last_recalled_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      uri: string;
      path: string;
      title: string;
      kind: string;
      scope: string;
      recall_count: number;
      last_recalled_at: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      uri: r.uri,
      path: r.path,
      title: r.title,
      kind: r.kind,
      scope: r.scope,
      recallCount: r.recall_count,
      lastRecalledAt: r.last_recalled_at,
    }));
  }

  hasActiveIncomingWikilinks(
    docId: string,
    docPath: string,
    docUri: string,
  ): boolean {
    const slug = docPath.toLowerCase().replace(/\.md$/i, "");
    const segments = slug.split("/");
    const linkKeys = new Set<string>([`link:${docUri.toLowerCase()}`]);
    for (let i = 0; i < segments.length; i++) {
      linkKeys.add(`link:${segments.slice(i).join("/")}`);
    }
    const keyList = Array.from(linkKeys);
    const placeholders = keyList.map(() => "?").join(", ");
    const row = this.db
      .query(
        `SELECT 1 AS hit
         FROM relations r
         JOIN documents d ON d.id = r.src_id
         WHERE r.src_id != ?
           AND d.status = 'active'
           AND d.kind != 'index'
           AND r.rel_type = 'wikilink'
           AND r.dst_key IN (${placeholders})
         LIMIT 1`,
      )
      .get(docId, ...keyList) as { hit: number } | null;
    return row !== null;
  }

  /**
   * Detect pairs of active wiki documents with high embedding cosine similarity
   * so weekly maintenance and /zhi-garden can flag duplicate fragments.
   */
  findDuplicateCandidates(options?: {
    minSimilarity?: number | undefined;
    limit?: number | undefined;
  }): DuplicateCandidatePair[] {
    const minSim = options?.minSimilarity ?? 0.88;
    const limit = options?.limit ?? 20;

    const rows = this.db
      .query(
        `SELECT d.id, d.path, d.title, d.scope, e.dims, e.vector
         FROM documents d
         JOIN chunks c ON c.doc_id = d.id AND c.chunk_index = 0
         JOIN chunk_embeddings e ON e.chunk_id = c.chunk_id
         WHERE d.status = 'active'
           AND d.path LIKE 'wiki/%'
           AND d.kind NOT IN ('index', 'raw')`,
      )
      .all() as Array<{
      id: string;
      path: string;
      title: string;
      scope: string;
      dims: number;
      vector: Uint8Array;
    }>;

    const parsed = rows.map((r) => ({
      id: r.id,
      path: r.path,
      title: r.title,
      scope: r.scope,
      dims: r.dims,
      vec: bufferToFloat32(r.vector),
    }));

    const pairs: DuplicateCandidatePair[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const a = parsed[i]!;
      for (let j = i + 1; j < parsed.length; j++) {
        const b = parsed[j]!;
        if (a.dims !== b.dims) continue;
        const sim = cosineSimilarity(a.vec, b.vec);
        if (sim >= minSim) {
          pairs.push({
            docA: { id: a.id, path: a.path, title: a.title, scope: a.scope },
            docB: { id: b.id, path: b.path, title: b.title, scope: b.scope },
            similarity: Number(sim.toFixed(4)),
          });
        }
      }
    }

    pairs.sort((x, y) => y.similarity - x.similarity);
    return pairs.slice(0, limit);
  }

  removePath(logicalPath: string): void {
    const existing = this.db
      .query("SELECT id FROM documents WHERE path = ?")
      .get(logicalPath) as { id: string } | null;
    if (!existing) return;

    this.db.query("DELETE FROM chunks_fts WHERE doc_id = ?").run(existing.id);
    this.db.query("DELETE FROM documents WHERE id = ?").run(existing.id);
  }

  async upsertFile(
    store: ZhiStore,
    logicalPath: string,
    embedder?: EmbeddingProvider,
  ): Promise<{ chunks: number; embeddings: number; relations: number } | null> {
    if (
      !logicalPath.endsWith(".md") ||
      logicalPath === "wiki/log.md" ||
      logicalPath === "wiki/_dashboard.md"
    ) {
      return null;
    }

    const snap = await store.storage.read(logicalPath);
    if (!snap) {
      this.removePath(logicalPath);
      return null;
    }

    const isRaw = logicalPath.startsWith("raw/") && logicalPath.endsWith(".raw.md");

    let docRecord: {
      id: string;
      uri: string;
      scope: string;
      kind: string;
      status: string;
      pinned: number;
      ttlDays: number | null;
      taskState: string | null;
      title: string;
      summary: string;
      body: string;
      sources: string[];
      entities: string[];
      supersedes: string[];
      supersededBy: string | null;
      createdAt: string;
      updatedAt: string;
    };

    if (isRaw) {
      const raw = parseRawDocument(snap.content);
      const fallbackTitle = raw.frontmatter.title ?? path.basename(logicalPath);
      docRecord = {
        id: raw.frontmatter.id,
        uri: raw.frontmatter.uri,
        scope: raw.frontmatter.scope,
        kind: "raw",
        status: "active",
        pinned: 0,
        ttlDays: null,
        taskState: null,
        title: extractTitle(raw.body, fallbackTitle),
        summary: extractSummary(raw.body),
        body: raw.body,
        sources: [`${raw.frontmatter.source_channel}:${raw.frontmatter.source_ref}`],
        entities: [],
        supersedes: [],
        supersededBy: null,
        createdAt: raw.frontmatter.ingested_at,
        updatedAt: raw.frontmatter.ingested_at,
      };
    } else {
      const parsed = parseMarkdownDocument(snap.content);
      const fm = parsed.frontmatter;
      docRecord = {
        id: fm.id,
        uri: fm.uri,
        scope: fm.scope,
        kind: fm.kind,
        status: fm.status,
        pinned: fm.pinned ? 1 : 0,
        ttlDays: fm.ttl_days,
        taskState: fm.task_state ?? null,
        title: extractTitle(parsed.body, path.basename(logicalPath, ".md")),
        summary: extractSummary(parsed.body),
        body: parsed.body,
        sources: fm.sources,
        entities: fm.entities,
        supersedes: fm.supersedes,
        supersededBy: fm.superseded_by,
        createdAt: fm.created_at,
        updatedAt: fm.updated_at,
      };
    }

    const chunks = chunkMarkdown(docRecord.body);
    const wikiLinks = extractWikiLinks(docRecord.body);

    let embeddings: EmbeddingBatchResult | null = null;
    if (embedder && chunks.length > 0) {
      const texts = chunks.map((c) =>
        `${docRecord.title}\n${c.heading}\n${c.content}`.trim(),
      );
      embeddings = await embedder.embed(texts);
    }

    let relationCount = 0;

    const tx = this.db.transaction(() => {
      // Clear any previous record at this path or id
      this.removePath(logicalPath);
      this.db.query("DELETE FROM chunks_fts WHERE doc_id = ?").run(docRecord.id);
      this.db.query("DELETE FROM documents WHERE id = ?").run(docRecord.id);

      this.db
        .query(
          `INSERT INTO documents (
            id, path, uri, scope, kind, status, pinned, ttl_days, task_state,
            title, summary, body, sources_json, entities_json,
            supersedes_json, superseded_by, created_at, updated_at, etag
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          docRecord.id,
          logicalPath,
          docRecord.uri,
          docRecord.scope,
          docRecord.kind,
          docRecord.status,
          docRecord.pinned,
          docRecord.ttlDays,
          docRecord.taskState,
          docRecord.title,
          docRecord.summary,
          docRecord.body,
          JSON.stringify(docRecord.sources),
          JSON.stringify(docRecord.entities),
          JSON.stringify(docRecord.supersedes),
          docRecord.supersededBy,
          docRecord.createdAt,
          docRecord.updatedAt,
          snap.etag,
        );

      const entitiesText = segmentText(docRecord.entities.join(" "));
      const segTitle = segmentText(docRecord.title);

      const insertChunk = this.db.query(
        `INSERT INTO chunks (chunk_id, doc_id, chunk_index, heading, content, segmented_content)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.db.query(
        `INSERT INTO chunks_fts (chunk_id, doc_id, title, heading, segmented_content, entities_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertEmb = this.db.query(
        `INSERT INTO chunk_embeddings (chunk_id, doc_id, model, dims, vector)
         VALUES (?, ?, ?, ?, ?)`,
      );

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const chunkId = `${docRecord.id}#${chunk.index}`;
        const segHeading = segmentText(chunk.heading);
        const segBody = segmentText(chunk.content);

        insertChunk.run(
          chunkId,
          docRecord.id,
          chunk.index,
          chunk.heading,
          chunk.content,
          segBody,
        );
        insertFts.run(
          chunkId,
          docRecord.id,
          segTitle,
          segHeading,
          segBody,
          entitiesText,
        );

        const vec = embeddings?.vectors[i];
        if (embeddings && vec && vec.length > 0) {
          insertEmb.run(
            chunkId,
            docRecord.id,
            embeddings.model,
            vec.length,
            float32ToBuffer(vec),
          );
        }
      }

      const insertRel = this.db.query(
        `INSERT OR IGNORE INTO relations (src_id, dst_key, rel_type, weight)
         VALUES (?, ?, ?, ?)`,
      );

      for (const link of wikiLinks) {
        insertRel.run(docRecord.id, normalizeLinkKey(link), "wikilink", 1.0);
        relationCount++;
      }
      for (const entity of docRecord.entities) {
        insertRel.run(docRecord.id, normalizeEntityKey(entity), "entity", 0.8);
        relationCount++;
      }
      for (const oldId of docRecord.supersedes) {
        insertRel.run(docRecord.id, `id:${oldId}`, "supersedes", 1.0);
        relationCount++;
      }
      for (const source of docRecord.sources) {
        insertRel.run(docRecord.id, source, "source", 0.6);
        relationCount++;
      }
    });

    tx();

    return {
      chunks: chunks.length,
      embeddings: embeddings?.vectors.length ?? 0,
      relations: relationCount,
    };
  }

  /**
   * Drop and rebuild the entire derived index losslessly from Raw + Profile + Working + Wiki.
   */
  async reindex(
    store: ZhiStore,
    embedder?: EmbeddingProvider,
  ): Promise<ReindexReport> {
    const startMs = Date.now();
    resetAllTables(this.db);

    let indexedDocuments = 0;
    let indexedChunks = 0;
    let indexedEmbeddings = 0;
    let indexedRelations = 0;
    const skippedFiles: string[] = [];

    for (const prefix of INDEXABLE_PREFIXES) {
      const files = await store.storage.list(prefix);
      for (const entry of files) {
        if (
          !entry.path.endsWith(".md") ||
          entry.path === "wiki/log.md" ||
          entry.path === "wiki/_dashboard.md"
        ) {
          continue;
        }
        try {
          const res = await this.upsertFile(store, entry.path, embedder);
          if (res) {
            indexedDocuments++;
            indexedChunks += res.chunks;
            indexedEmbeddings += res.embeddings;
            indexedRelations += res.relations;
          }
        } catch {
          skippedFiles.push(entry.path);
        }
      }
    }

    // Best-effort restore recall telemetry from staging/audit/*.jsonl if telemetry table is empty
    const existingTelemetryCount = (
      this.db.query("SELECT COUNT(*) as c FROM doc_telemetry").get() as { c: number }
    ).c;
    if (existingTelemetryCount === 0) {
      const auditFiles = (await store.storage.list("staging/audit")).filter((f) =>
        f.path.endsWith(".jsonl"),
      );
      for (const af of auditFiles) {
        const snap = await store.storage.read(af.path);
        if (!snap) continue;
        for (const line of snap.content.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const ev = JSON.parse(trimmed) as {
              action?: string;
              refs?: string[];
              timestamp?: string;
            };
            if (ev.action === "read" && Array.isArray(ev.refs) && ev.refs.length > 0) {
              this.recordRecall(ev.refs, ev.timestamp ?? new Date().toISOString());
            }
          } catch {
            // Skip malformed audit line
          }
        }
      }
    }

    const nowIso = new Date().toISOString();
    this.db
      .query("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_reindexed_at', ?)")
      .run(nowIso);

    if (await store.isInitialized()) {
      await store.updateState((s) => ({
        ...s,
        last_reindex_at: nowIso,
      }));
    }

    return {
      indexedDocuments,
      indexedChunks,
      indexedEmbeddings,
      indexedRelations,
      skippedFiles,
      durationMs: Date.now() - startMs,
    };
  }

  private matchesFilters(
    doc: DocRow,
    options: SearchOptions,
    telemetryMap: Map<string, DocTelemetry>,
    nowMs: number,
  ): boolean {
    if (!options.includeHistory && (doc.status === "superseded" || doc.status === "retired")) {
      return false;
    }
    if (!options.includeRaw && doc.kind === "raw" && options.kind !== "raw") {
      return false;
    }
    if (options.kind && doc.kind !== options.kind) {
      return false;
    }
    if (options.scope) {
      if (doc.scope !== options.scope && !doc.scope.startsWith(`${options.scope}/`)) {
        return false;
      }
    }
    if (options.hotOnly) {
      const tel = telemetryMap.get(doc.id);
      const hotWindowDays = options.hotWindowDays ?? 90;
      if (
        !isDocumentHot({
          pinned: doc.pinned === 1,
          taskState: doc.task_state,
          createdAt: doc.created_at,
          updatedAt: doc.updated_at,
          lastRecalledAt: tel?.lastRecalledAt ?? null,
          hotWindowDays,
          nowMs,
        })
      ) {
        return false;
      }
    }
    return true;
  }

  async search(
    options: SearchOptions,
    embedder?: EmbeddingProvider,
  ): Promise<SearchResponse> {
    const topK = Math.max(1, Math.min(50, options.topK ?? 6));
    const maxCardRefs = Math.max(1, options.maxCardRefs ?? 5);
    const nowMs = options.nowMs ?? Date.now();
    const hotWindowDays = options.hotWindowDays ?? 90;
    const telemetryMap = this.getAllTelemetry();

    // Build SQL-level WHERE pushdown predicates so archived (retired/superseded)
    // and raw documents are never even scanned during routine hot/active queries (P1-5).
    const docWhereClauses: string[] = [];
    const docWhereParams: Array<string | number> = [];
    if (!options.includeHistory) {
      docWhereClauses.push("d.status NOT IN ('superseded', 'retired')");
    }
    if (!options.includeRaw && options.kind !== "raw") {
      docWhereClauses.push("d.kind != 'raw'");
    }
    if (options.kind) {
      docWhereClauses.push("d.kind = ?");
      docWhereParams.push(options.kind);
    }
    if (options.scope) {
      docWhereClauses.push("(d.scope = ? OR d.scope LIKE ?)");
      docWhereParams.push(options.scope, `${options.scope}/%`);
    }
    const docWhereSql =
      docWhereClauses.length > 0 ? `WHERE ${docWhereClauses.join(" AND ")}` : "";

    const docMap = new Map<string, DocRow>();
    const allDocs = this.db
      .query(`SELECT d.* FROM documents d ${docWhereSql}`)
      .all(...docWhereParams) as DocRow[];
    for (const d of allDocs) {
      docMap.set(d.id, d);
    }

    const rrfScores = new Map<string, number>();
    const bestSnippet = new Map<string, string>();
    const matchedVia = new Map<string, Set<"bm25" | "vector" | "graph">>();

    const recordHit = (
      docId: string,
      rank: number,
      via: "bm25" | "vector" | "graph",
      weight: number,
      snippet?: string,
    ) => {
      const add = weight / (RRF_K + rank + 1);
      rrfScores.set(docId, (rrfScores.get(docId) ?? 0) + add);
      if (!matchedVia.has(docId)) matchedVia.set(docId, new Set());
      matchedVia.get(docId)!.add(via);
      if (snippet && !bestSnippet.has(docId)) {
        bestSnippet.set(docId, snippet);
      }
    };

    // 1. BM25 path via SQLite FTS5
    const ftsQuery = buildFtsQuery(options.query);
    const bm25DocIds: string[] = [];
    if (ftsQuery) {
      const ftsRows = this.db
        .query(
          `SELECT f.chunk_id, f.doc_id, c.content, bm25(chunks_fts, 3.0, 2.0, 1.0, 2.5) AS rank_score
           FROM chunks_fts f
           JOIN chunks c ON c.chunk_id = f.chunk_id
           WHERE chunks_fts MATCH ?
           ORDER BY rank_score ASC
           LIMIT 40`,
        )
        .all(ftsQuery) as Array<{
        chunk_id: string;
        doc_id: string;
        content: string;
        rank_score: number;
      }>;

      const seenBm25 = new Set<string>();
      for (const row of ftsRows) {
        const doc = docMap.get(row.doc_id);
        if (
          !doc ||
          !this.matchesFilters(doc, options, telemetryMap, nowMs) ||
          seenBm25.has(row.doc_id)
        ) {
          continue;
        }
        seenBm25.add(row.doc_id);
        bm25DocIds.push(row.doc_id);
        recordHit(
          row.doc_id,
          bm25DocIds.length - 1,
          "bm25",
          1.2,
          extractSummary(row.content, 220),
        );
      }
    }

    // 2. RAG vector similarity path (SQL-filtered pushdown: excludes raw & archived unless requested)
    const vectorDocIds: string[] = [];
    const vectorScores = new Map<string, number>();
    const minVectorSim = options.minVectorSimilarity ?? 0.35;
    let scannedEmbeddings = 0;
    if (embedder) {
      const embCount = (
        this.db.query("SELECT COUNT(*) as c FROM chunk_embeddings").get() as {
          c: number;
        }
      ).c;

      if (embCount > 0) {
        const qRes = await embedder.embed([options.query]);
        const qVec = qRes.vectors[0];
        if (qVec && qVec.length > 0) {
          const embClauses = ["e.dims = ?", ...docWhereClauses];
          const embParams: Array<string | number> = [qVec.length, ...docWhereParams];
          const embRows = this.db
            .query(
              `SELECT e.chunk_id, e.doc_id, e.vector, c.content
               FROM chunk_embeddings e
               JOIN chunks c ON c.chunk_id = e.chunk_id
               JOIN documents d ON d.id = e.doc_id
               WHERE ${embClauses.join(" AND ")}`,
            )
            .all(...embParams) as Array<{
            chunk_id: string;
            doc_id: string;
            vector: Uint8Array;
            content: string;
          }>;
          scannedEmbeddings = embRows.length;

          const bestPerDoc = new Map<string, { sim: number; content: string }>();
          for (const row of embRows) {
            const doc = docMap.get(row.doc_id);
            if (!doc || !this.matchesFilters(doc, options, telemetryMap, nowMs)) continue;
            const sim = cosineSimilarity(qVec, bufferToFloat32(row.vector));
            if (sim < minVectorSim) continue;
            const prev = bestPerDoc.get(row.doc_id);
            if (!prev || sim > prev.sim) {
              bestPerDoc.set(row.doc_id, { sim, content: row.content });
            }
          }

          const rankedVec = Array.from(bestPerDoc.entries()).sort(
            (a, b) => b[1].sim - a[1].sim,
          );
          for (let i = 0; i < Math.min(40, rankedVec.length); i++) {
            const [docId, info] = rankedVec[i]!;
            vectorDocIds.push(docId);
            vectorScores.set(docId, Number(info.sim.toFixed(4)));
            recordHit(docId, i, "vector", 1.15, extractSummary(info.content, 220));
          }
        }
      }
    }

    // 3. Lightweight Graph expansion path (1-hop via shared entities & wikilinks from top seeds)
    const seedIds = Array.from(new Set([...bm25DocIds.slice(0, 5), ...vectorDocIds.slice(0, 5)]));
    if (seedIds.length > 0) {
      const graphCandidates = new Map<string, number>();

      for (const seedId of seedIds) {
        const seedRels = this.db
          .query("SELECT dst_key, rel_type FROM relations WHERE src_id = ?")
          .all(seedId) as Array<{ dst_key: string; rel_type: string }>;

        for (const rel of seedRels) {
          if (rel.rel_type === "entity") {
            const neighbors = this.db
              .query(
                "SELECT src_id FROM relations WHERE dst_key = ? AND rel_type = 'entity' AND src_id != ?",
              )
              .all(rel.dst_key, seedId) as Array<{ src_id: string }>;
            for (const n of neighbors) {
              graphCandidates.set(n.src_id, (graphCandidates.get(n.src_id) ?? 0) + 0.8);
            }
          } else if (rel.rel_type === "wikilink") {
            const slug = rel.dst_key.slice("link:".length);
            for (const [candidateId, doc] of docMap) {
              if (candidateId === seedId) continue;
              const lowerPath = doc.path.toLowerCase().replace(/\.md$/i, "");
              const lowerUri = doc.uri.toLowerCase();
              if (lowerPath.endsWith(slug) || lowerUri.endsWith(slug)) {
                graphCandidates.set(
                  candidateId,
                  (graphCandidates.get(candidateId) ?? 0) + 1.2,
                );
              }
            }
          }
        }
      }

      const rankedGraph = Array.from(graphCandidates.entries())
        .filter(([id]) => {
          const doc = docMap.get(id);
          return (
            doc !== undefined &&
            this.matchesFilters(doc, options, telemetryMap, nowMs)
          );
        })
        .sort((a, b) => b[1] - a[1]);

      for (let i = 0; i < Math.min(15, rankedGraph.length); i++) {
        const [docId] = rankedGraph[i]!;
        const doc = docMap.get(docId)!;
        recordHit(docId, i, "graph", 0.25, doc.summary);
      }
    }

    // 4. Apply currency & scope boosts and build compact progressive-disclosure cards
    const scoredHits: SearchHit[] = [];

    for (const [docId, baseRrf] of rrfScores.entries()) {
      const doc = docMap.get(docId);
      if (!doc) continue;

      const recencyMult = computeRecencyMultiplier(doc.updated_at, nowMs);
      const scopeMult = computeScopeMultiplier(
        doc.scope,
        options.currentSpace ?? options.scope,
      );
      const statusMult =
        doc.status === "active"
          ? 1.0
          : doc.status === "candidate"
            ? 0.8
            : 0.4; // superseded / retired (only present when includeHistory=true)

      const tel = telemetryMap.get(docId);
      const hot = isDocumentHot({
        pinned: doc.pinned === 1,
        taskState: doc.task_state,
        createdAt: doc.created_at,
        updatedAt: doc.updated_at,
        lastRecalledAt: tel?.lastRecalledAt ?? null,
        hotWindowDays,
        nowMs,
      });
      const hotMult = hot ? (tel && tel.recallCount > 0 ? 1.15 : 1.1) : 0.85;

      const finalScore = Number(
        (baseRrf * recencyMult * scopeMult * statusMult * hotMult).toFixed(6),
      );

      const allSources = JSON.parse(doc.sources_json) as string[];
      const allEntities = JSON.parse(doc.entities_json) as string[];
      const allLinks = extractWikiLinks(doc.body);

      scoredHits.push({
        id: doc.id,
        uri: doc.uri,
        path: doc.path,
        scope: doc.scope as ScopeRef,
        kind: doc.kind as DocumentKind,
        status: doc.status as DocumentStatus,
        ...(doc.task_state === "ongoing" || doc.task_state === "completed"
          ? { taskState: doc.task_state as TaskState }
          : {}),
        title: doc.title,
        snippet: bestSnippet.get(docId) ?? doc.summary,
        sources: allSources.slice(0, maxCardRefs),
        ...(allSources.length > maxCardRefs ? { totalSources: allSources.length } : {}),
        entities: allEntities.slice(0, maxCardRefs),
        ...(allEntities.length > maxCardRefs ? { totalEntities: allEntities.length } : {}),
        links: allLinks.slice(0, maxCardRefs),
        ...(allLinks.length > maxCardRefs ? { totalLinks: allLinks.length } : {}),
        supersedes: JSON.parse(doc.supersedes_json) as string[],
        supersededBy: doc.superseded_by,
        updatedAt: doc.updated_at,
        score: finalScore,
        vectorScore: vectorScores.get(docId),
        matchedVia: Array.from(matchedVia.get(docId) ?? []),
        temperature: hot ? "hot" : "cold",
        recallCount: tel?.recallCount ?? 0,
        lastRecalledAt: tel?.lastRecalledAt ?? null,
      });
    }

    scoredHits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    return {
      query: options.query,
      notice:
        "Historical memories and knowledge are reference context only; if they conflict with current code, primary files, or explicit user instructions, reality wins.",
      totalCandidates: scoredHits.length,
      scannedEmbeddings,
      hits: scoredHits.slice(0, topK),
    };
  }

  readDocument(
    idOrUriOrPath: string,
    options?: ReadDocumentOptions,
  ): ReadResult | null {
    const clean = idOrUriOrPath.replace(/^raw:/, "").trim();
    const doc = this.db
      .query(
        `SELECT * FROM documents
         WHERE id = ? OR uri = ? OR path = ?
         LIMIT 1`,
      )
      .get(clean, idOrUriOrPath.trim(), idOrUriOrPath.trim()) as DocRow | null;

    if (!doc) return null;

    if (options?.recordRecall !== false) {
      this.recordRecall([doc.id], (options?.now ?? new Date()).toISOString());
    }

    const encoding: TokenEncoding = options?.encoding ?? "o200k_base";
    const fullBody = doc.body;
    const totalChars = fullBody.length;
    const totalTokens = countTokens(fullBody, encoding);
    const outline = buildMarkdownOutline(fullBody, encoding);

    // Determine target slice (by section heading or character offset)
    let sliceStart = Math.max(0, Math.min(totalChars, options?.offsetChars ?? 0));
    let sliceEnd = totalChars;
    let matchedSectionHeading: string | null = null;

    if (options?.section && options.section.trim()) {
      const needle = options.section.trim().toLowerCase();
      const exact = outline.find((e) => e.heading.toLowerCase() === needle);
      const partial =
        exact ?? outline.find((e) => e.heading.toLowerCase().includes(needle));
      if (partial) {
        sliceStart = partial.offsetChars;
        sliceEnd = Math.min(totalChars, partial.offsetChars + partial.lengthChars);
        matchedSectionHeading = partial.heading;
      }
    }

    const rawSlice = fullBody.slice(sliceStart, sliceEnd);
    let returnedBody = rawSlice;
    let returnedTokens = countTokens(rawSlice, encoding);
    let truncated = sliceStart > 0 || sliceEnd < totalChars;
    let nextOffsetChars: number | null = sliceEnd < totalChars ? sliceEnd : null;

    const effectiveMaxTokens =
      doc.kind === "index" &&
      typeof options?.indexMaxTokens === "number" &&
      options.indexMaxTokens > 0
        ? options.indexMaxTokens
        : options?.maxTokens;

    if (typeof effectiveMaxTokens === "number" && effectiveMaxTokens > 0) {
      const cut = truncateToTokenBudget(rawSlice, effectiveMaxTokens, encoding);
      returnedBody = cut.text;
      returnedTokens = cut.tokens;
      if (cut.truncated) {
        truncated = true;
        const candidateNext = sliceStart + cut.text.length;
        nextOffsetChars = candidateNext < totalChars ? candidateNext : null;
      }
    }

    let truncationNotice: string | null = null;
    if (truncated) {
      const endPos = sliceStart + returnedBody.length;
      const parts = [
        `Returned ${returnedTokens}/${totalTokens} tokens (chars ${sliceStart}–${endPos} of ${totalChars})`,
      ];
      if (matchedSectionHeading) {
        parts.push(`section="${matchedSectionHeading}"`);
      }
      const nextHints: string[] = [];
      if (nextOffsetChars !== null) {
        nextHints.push(`zhi_read(target="${doc.id}", offset_chars=${nextOffsetChars})`);
      }
      if (outline.length > 1) {
        nextHints.push(`zhi_read(target="${doc.id}", section="<heading from outline>")`);
      }
      truncationNotice =
        nextHints.length > 0
          ? `${parts.join("; ")}. Continue with ${nextHints.join(" or ")}.`
          : `${parts.join("; ")}.`;
    }

    const outgoingLinks = extractWikiLinks(fullBody);
    const slug = doc.path.toLowerCase().replace(/\.md$/i, "");
    const segments = slug.split("/");
    const linkKeys = new Set<string>([`link:${doc.uri.toLowerCase()}`]);
    for (let i = 0; i < segments.length; i++) {
      linkKeys.add(`link:${segments.slice(i).join("/")}`);
    }
    const keyList = Array.from(linkKeys);
    const placeholders = keyList.map(() => "?").join(", ");

    const incomingRows = this.db
      .query(
        `SELECT DISTINCT d.id, d.uri, d.title, r.rel_type
         FROM relations r
         JOIN documents d ON d.id = r.src_id
         WHERE r.src_id != ?
           AND (
             (r.rel_type = 'wikilink' AND r.dst_key IN (${placeholders}))
             OR (r.rel_type = 'supersedes' AND r.dst_key = ?)
             OR (r.rel_type = 'source' AND r.dst_key = ?)
           )`,
      )
      .all(doc.id, ...keyList, `id:${doc.id}`, `raw:${doc.id}`) as Array<{
      id: string;
      uri: string;
      title: string;
      rel_type: string;
    }>;

    return {
      id: doc.id,
      uri: doc.uri,
      path: doc.path,
      scope: doc.scope as ScopeRef,
      kind: doc.kind as DocumentKind,
      status: doc.status as DocumentStatus,
      ...(doc.task_state === "ongoing" || doc.task_state === "completed"
        ? { taskState: doc.task_state as TaskState }
        : {}),
      title: doc.title,
      body: returnedBody,
      sources: JSON.parse(doc.sources_json) as string[],
      entities: JSON.parse(doc.entities_json) as string[],
      supersedes: JSON.parse(doc.supersedes_json) as string[],
      supersededBy: doc.superseded_by,
      outgoingLinks,
      incomingLinks: incomingRows.map((r) => ({
        id: r.id,
        uri: r.uri,
        title: r.title,
        relType: r.rel_type,
      })),
      createdAt: doc.created_at,
      updatedAt: doc.updated_at,
      totalChars,
      totalTokens,
      returnedTokens,
      offsetChars: sliceStart,
      nextOffsetChars,
      truncated,
      truncationNotice,
      outline,
    };
  }
}
