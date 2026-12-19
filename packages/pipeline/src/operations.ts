import path from "node:path";
import {
  type AiWriteResult,
  type DocumentKind,
  type ScopeRef,
  type ZhiDocument,
  type ZhiStore,
  extractWikiLinks,
  generateUlid,
  isValidScope,
  parseMarkdownDocument,
  serializeMarkdownDocument,
  writeDocumentAsAi,
  writeDocumentAsHuman,
} from "@zhi/core";
import type { EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";
import {
  type ProfileCandidateKind,
  loadProfileCandidates,
  pruneExpiredCandidates,
  recordProfileCandidate,
} from "./candidates.ts";
import {
  CONSOLIDATION_JSON_SCHEMA,
  type HarnessLlmResolver,
} from "./host-runner.ts";
import { ingestSource } from "./importers.ts";
import type { LlmClient } from "./llm.ts";

export interface AuditEntry {
  timestamp: string;
  action: "search" | "remember" | "forget" | "ingest" | "consolidate";
  harness?: string | undefined;
  summary: string;
  refs: string[];
}

export async function recordAudit(
  store: ZhiStore,
  entry: Omit<AuditEntry, "timestamp"> & { timestamp?: string },
): Promise<void> {
  const ts = entry.timestamp ?? new Date().toISOString();
  const day = ts.slice(0, 10);
  const full: AuditEntry = { ...entry, timestamp: ts };
  await store.storage
    .append(`staging/audit/${day}.jsonl`, JSON.stringify(full))
    .catch(() => {});
}

export async function readAudit(
  store: ZhiStore,
  limit: number = 30,
): Promise<AuditEntry[]> {
  const files = await store.storage.list("staging/audit");
  const sorted = files
    .filter((f) => f.path.endsWith(".jsonl"))
    .sort((a, b) => b.path.localeCompare(a.path));

  const entries: AuditEntry[] = [];
  for (const file of sorted) {
    const snap = await store.storage.read(file.path);
    if (!snap) continue;
    const lines = snap.content
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .reverse();
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as AuditEntry);
        if (entries.length >= limit) return entries;
      } catch {
        // Skip malformed audit line
      }
    }
  }
  return entries;
}

function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return ascii || generateUlid().toLowerCase();
}

function spaceSlugFromScope(scope: ScopeRef): string {
  if (scope.startsWith("space:")) {
    return scope.slice("space:".length).split("/")[0] || "general";
  }
  return "general";
}

function normalizeExtractedScope(raw: unknown, fallback: ScopeRef = "personal"): ScopeRef {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "personal") return "personal";
  if (isValidScope(trimmed)) return trimmed;
  if (trimmed.startsWith("space:")) {
    const cleaned = trimmed
      .slice("space:".length)
      .split("/")
      .map((seg) => seg.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, ""))
      .filter(Boolean)
      .join("/");
    if (cleaned && isValidScope(`space:${cleaned}`)) {
      return `space:${cleaned}` as ScopeRef;
    }
  }
  const slug = trimmed.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug && isValidScope(`space:${slug}`)) {
    return `space:${slug}` as ScopeRef;
  }
  return fallback;
}

function targetPathForDoc(
  scope: ScopeRef,
  kind: DocumentKind,
  slug: string,
  nowIso: string,
): { logicalPath: string; uri: string } {
  const spaceSlug = spaceSlugFromScope(scope);

  switch (kind) {
    case "preference":
      return { logicalPath: "profile/preferences.md", uri: "zhi://personal/preferences" };
    case "interest":
      return { logicalPath: "profile/interests.md", uri: "zhi://personal/interests" };
    case "principle":
      return { logicalPath: "profile/principles.md", uri: "zhi://personal/principles" };
    case "active":
      return { logicalPath: "working/active.md", uri: "zhi://personal/active" };
    case "daily": {
      const day = nowIso.slice(0, 10);
      return {
        logicalPath: `working/daily/${day}.md`,
        uri: `zhi://working/daily/${day}`,
      };
    }
    case "task":
      return {
        logicalPath: `working/tasks/${spaceSlug}-${slug}.md`,
        uri: `zhi://working/tasks/${spaceSlug}-${slug}`,
      };
    case "concept":
    case "decision":
    case "playbook": {
      const folder = `${kind}s`;
      if (scope.startsWith("space:")) {
        return {
          logicalPath: `wiki/spaces/${spaceSlug}/${folder}/${slug}.md`,
          uri: `zhi://space/${spaceSlug}/${folder}/${slug}`,
        };
      }
      return {
        logicalPath: `wiki/general/${folder}/${slug}.md`,
        uri: `zhi://general/${folder}/${slug}`,
      };
    }
    default:
      return {
        logicalPath: `wiki/general/concepts/${slug}.md`,
        uri: `zhi://general/concepts/${slug}`,
      };
  }
}

async function appendWikiLog(
  store: ZhiStore,
  action: string,
  bullets: string[],
  nowIso: string,
): Promise<void> {
  if (bullets.length === 0) return;
  const heading = `\n## [${nowIso.slice(0, 19).replace("T", " ")}] ${action}\n`;
  const lines = bullets.map((b) => `- ${b}`).join("\n");
  await store.storage.append("wiki/log.md", `${heading}${lines}\n`);
}

async function markSuperseded(
  store: ZhiStore,
  index: ZhiIndex | null,
  oldIds: string[],
  newId: string,
  nowIso: string,
  embedder?: EmbeddingProvider,
): Promise<string[]> {
  const updated: string[] = [];
  if (oldIds.length === 0) return updated;

  const prefixes = ["wiki", "working", "profile"] as const;
  for (const prefix of prefixes) {
    const files = await store.storage.list(prefix);
    for (const file of files) {
      if (!file.path.endsWith(".md") || file.path === "wiki/log.md") continue;
      const snap = await store.storage.read(file.path);
      if (!snap) continue;
      let doc: ZhiDocument;
      try {
        doc = parseMarkdownDocument(snap.content);
      } catch {
        continue;
      }
      if (!oldIds.includes(doc.frontmatter.id)) continue;

      const nextDoc: ZhiDocument = {
        frontmatter: {
          ...doc.frontmatter,
          status: "superseded",
          superseded_by: newId,
          updated_at: nowIso,
        },
        body: doc.body,
      };
      await store.storage.write(
        file.path,
        serializeMarkdownDocument(nextDoc),
        snap.etag,
      );
      if (index) {
        await index.upsertFile(store, file.path, embedder);
      }
      updated.push(file.path);
    }
  }
  return updated;
}

export async function refreshWikiIndexes(
  store: ZhiStore,
  index: ZhiIndex | null,
  now: Date = new Date(),
): Promise<void> {
  const wikiFiles = await store.storage.list("wiki");
  const spaces = new Map<string, Array<{ path: string; title: string; kind: string }>>();

  for (const file of wikiFiles) {
    if (
      !file.path.endsWith(".md") ||
      file.path === "wiki/index.md" ||
      file.path === "wiki/log.md" ||
      file.path.endsWith("/_index.md")
    ) {
      continue;
    }
    const snap = await store.storage.read(file.path);
    if (!snap) continue;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.status !== "active") continue;
      const titleLine =
        doc.body
          .split("\n")
          .find((l) => l.trim().startsWith("# "))
          ?.trim()
          .slice(2)
          .trim() ?? path.basename(file.path, ".md");
      const space = spaceSlugFromScope(doc.frontmatter.scope);
      if (!spaces.has(space)) spaces.set(space, []);
      spaces.get(space)!.push({
        path: file.path,
        title: titleLine,
        kind: doc.frontmatter.kind,
      });
    } catch {
      // Skip invalid files
    }
  }

  const nowIso = now.toISOString();
  const topLines: string[] = ["# Zhi Wiki Index", "", "## Spaces"];

  for (const [space, entries] of Array.from(spaces.entries()).sort()) {
    entries.sort((a, b) => a.path.localeCompare(b.path));
    if (space !== "general") {
      const subIndexPath = `wiki/spaces/${space}/_index.md`;
      const existingSub = await store.storage.read(subIndexPath);
      const existingId = existingSub
        ? (() => {
            try {
              return parseMarkdownDocument(existingSub.content).frontmatter.id;
            } catch {
              return generateUlid(now.getTime());
            }
          })()
        : generateUlid(now.getTime());

      const bodyLines = [
        `# Space: ${space}`,
        "",
        ...entries.map((e) => {
          const rel = e.path.replace(`wiki/spaces/${space}/`, "").replace(/\.md$/, "");
          return `- [${e.kind}] [[${rel}|${e.title}]]`;
        }),
      ];

      await writeDocumentAsAi(
        store.storage,
        subIndexPath,
        {
          frontmatter: {
            id: existingId,
            uri: `zhi://space/${space}/index`,
            scope: `space:${space}`,
            kind: "index",
            status: "active",
            pinned: true,
            ttl_days: null,
            supersedes: [],
            superseded_by: null,
            sources: [],
            entities: [space],
            created_at: nowIso,
            updated_at: nowIso,
            last_ai_hash: null,
          },
          body: bodyLines.join("\n"),
        },
        now,
      );
      if (index) await index.upsertFile(store, subIndexPath);
      topLines.push(`- [[spaces/${space}/_index|${space}]] (${entries.length} pages)`);
    }
  }

  topLines.push("", "## General");
  const generalEntries = spaces.get("general") ?? [];
  for (const e of generalEntries) {
    const rel = e.path.replace("wiki/", "").replace(/\.md$/, "");
    topLines.push(`- [${e.kind}] [[${rel}|${e.title}]]`);
  }

  const existingTop = await store.storage.read("wiki/index.md");
  const topId = existingTop
    ? (() => {
        try {
          return parseMarkdownDocument(existingTop.content).frontmatter.id;
        } catch {
          return generateUlid(now.getTime());
        }
      })()
    : generateUlid(now.getTime());

  await writeDocumentAsAi(
    store.storage,
    "wiki/index.md",
    {
      frontmatter: {
        id: topId,
        uri: "zhi://wiki/index",
        scope: "personal",
        kind: "index",
        status: "active",
        pinned: true,
        ttl_days: null,
        supersedes: [],
        superseded_by: null,
        sources: [],
        entities: [],
        created_at: nowIso,
        updated_at: nowIso,
        last_ai_hash: null,
      },
      body: topLines.join("\n"),
    },
    now,
  );
  if (index) await index.upsertFile(store, "wiki/index.md");
}

export interface RememberParams {
  title: string;
  content: string;
  scope: ScopeRef;
  kind: Exclude<DocumentKind, "raw" | "index">;
  entities?: string[] | undefined;
  supersedes?: string[] | undefined;
  pinned?: boolean | undefined;
  ttlDays?: number | null | undefined;
  author?: "human" | "ai" | undefined;
  sources?: string[] | undefined;
}

export interface RememberResult {
  id: string;
  uri: string;
  path: string;
  rawId: string;
  outcome: "written" | "conflict_preserved";
  conflictPath?: string | undefined;
  supersededPaths: string[];
}

export async function rememberItem(
  store: ZhiStore,
  index: ZhiIndex | null,
  params: RememberParams,
  options?: {
    embedder?: EmbeddingProvider | undefined;
    now?: Date | undefined;
  },
): Promise<RememberResult> {
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();

  // Always archive immutable raw provenance first (Constitution Rule 2 & 6)
  const raw = await ingestSource(
    store,
    index,
    {
      kind: "text",
      title: params.title,
      content: `# ${params.title}\n\n${params.content}`,
      scope: params.scope,
      sourceChannel: params.author === "ai" ? "dialogue-insight" : "explicit-remember",
    },
    {
      embedder: options?.embedder,
      queueForConsolidation: false,
      now,
    },
  );

  const sources = Array.from(new Set([`raw:${raw.rawId}`, ...(params.sources ?? [])]));
  const slug = slugify(params.title);
  const target = targetPathForDoc(params.scope, params.kind, slug, nowIso);
  const existingSnap = await store.storage.read(target.logicalPath);

  // Append into shared single-file layers (profile/*, working/active.md, working/daily/*)
  const isAppendableFile =
    params.kind === "preference" ||
    params.kind === "interest" ||
    params.kind === "principle" ||
    params.kind === "active" ||
    params.kind === "daily";

  let docId = generateUlid(now.getTime());
  let doc: ZhiDocument;

  if (isAppendableFile && existingSnap) {
    const existing = parseMarkdownDocument(existingSnap.content);
    docId = existing.frontmatter.id;
    const stamp = nowIso.slice(0, 10);
    const addition = `\n## ${params.title} (${stamp})\n\n${params.content.trim()}\n<!-- source: raw:${raw.rawId} -->`;
    doc = {
      frontmatter: {
        ...existing.frontmatter,
        sources: Array.from(new Set([...existing.frontmatter.sources, ...sources])),
        entities: Array.from(
          new Set([...existing.frontmatter.entities, ...(params.entities ?? [])]),
        ),
        updated_at: nowIso,
      },
      body: `${existing.body.trimEnd()}\n${addition}`,
    };
  } else {
    doc = {
      frontmatter: {
        id: docId,
        uri: target.uri,
        scope: params.scope,
        kind: params.kind,
        status: "active",
        pinned: params.pinned ?? false,
        ttl_days:
          params.ttlDays !== undefined
            ? params.ttlDays
            : params.kind === "active"
              ? 14
              : null,
        supersedes: params.supersedes ?? [],
        superseded_by: null,
        sources,
        entities: params.entities ?? [],
        created_at: nowIso,
        updated_at: nowIso,
        last_ai_hash: null,
      },
      body: `# ${params.title}\n\n${params.content.trim()}`,
    };
  }

  let outcome: "written" | "conflict_preserved" = "written";
  let conflictPath: string | undefined;

  if (params.author === "ai") {
    const res: AiWriteResult = await writeDocumentAsAi(
      store.storage,
      target.logicalPath,
      doc,
      now,
    );
    outcome = res.outcome;
    if (res.outcome === "conflict_preserved") {
      conflictPath = res.conflictPath;
    }
  } else {
    await writeDocumentAsHuman(
      store.storage,
      target.logicalPath,
      doc,
      existingSnap?.etag,
      now,
    );
  }

  const supersededPaths =
    outcome === "written"
      ? await markSuperseded(
          store,
          index,
          params.supersedes ?? [],
          docId,
          nowIso,
          options?.embedder,
        )
      : [];

  if (outcome === "written" && index) {
    await index.upsertFile(store, target.logicalPath, options?.embedder);
  }

  if (outcome === "written" && target.logicalPath.startsWith("wiki/")) {
    await refreshWikiIndexes(store, index, now);
  }

  await appendWikiLog(
    store,
    "remember",
    [
      outcome === "written"
        ? `Wrote ${target.logicalPath} (${params.kind}, id=${docId}, source=raw:${raw.rawId})`
        : `Conflict preserved for ${target.logicalPath} -> ${conflictPath}`,
      ...supersededPaths.map((p) => `Superseded ${p} -> ${docId}`),
    ],
    nowIso,
  );

  await recordAudit(store, {
    action: "remember",
    summary: `${outcome}: ${target.logicalPath}`,
    refs: [docId, `raw:${raw.rawId}`],
    timestamp: nowIso,
  });

  return {
    id: docId,
    uri: target.uri,
    path: target.logicalPath,
    rawId: raw.rawId,
    outcome,
    conflictPath,
    supersededPaths,
  };
}

export interface ForgetResult {
  found: boolean;
  path?: string | undefined;
  mode: "retired" | "deleted";
}

export async function forgetItem(
  store: ZhiStore,
  index: ZhiIndex | null,
  idOrUriOrPath: string,
  options?: { hard?: boolean | undefined; now?: Date | undefined },
): Promise<ForgetResult> {
  const nowIso = (options?.now ?? new Date()).toISOString();
  const cleanTarget = idOrUriOrPath.trim();

  const prefixes = ["wiki", "working", "profile"] as const;
  for (const prefix of prefixes) {
    const files = await store.storage.list(prefix);
    for (const file of files) {
      if (!file.path.endsWith(".md") || file.path === "wiki/log.md") continue;
      const snap = await store.storage.read(file.path);
      if (!snap) continue;
      let doc: ZhiDocument;
      try {
        doc = parseMarkdownDocument(snap.content);
      } catch {
        continue;
      }
      if (
        doc.frontmatter.id !== cleanTarget &&
        doc.frontmatter.uri !== cleanTarget &&
        file.path !== cleanTarget
      ) {
        continue;
      }

      if (options?.hard) {
        await store.storage.delete(file.path);
        index?.removePath(file.path);
        await appendWikiLog(store, "forget", [`Deleted ${file.path} (id=${doc.frontmatter.id})`], nowIso);
        await recordAudit(store, {
          action: "forget",
          summary: `deleted ${file.path}`,
          refs: [doc.frontmatter.id],
          timestamp: nowIso,
        });
        return { found: true, path: file.path, mode: "deleted" };
      }

      const retired: ZhiDocument = {
        frontmatter: {
          ...doc.frontmatter,
          status: "retired",
          updated_at: nowIso,
        },
        body: doc.body,
      };
      await store.storage.write(
        file.path,
        serializeMarkdownDocument(retired),
        snap.etag,
      );
      if (index) await index.upsertFile(store, file.path);
      await appendWikiLog(store, "forget", [`Retired ${file.path} (id=${doc.frontmatter.id})`], nowIso);
      await recordAudit(store, {
        action: "forget",
        summary: `retired ${file.path}`,
        refs: [doc.frontmatter.id],
        timestamp: nowIso,
      });
      return { found: true, path: file.path, mode: "retired" };
    }
  }

  return { found: false, mode: options?.hard ? "deleted" : "retired" };
}

export interface ExtractedProposal {
  title: string;
  content: string;
  scope: ScopeRef;
  kind: Exclude<DocumentKind, "raw" | "index">;
  entities?: string[];
  supersedes?: string[];
  sources: string[];
  ttl_days?: number | null;
}

export interface ConsolidationExtractionPayload {
  daily_summary?: string | undefined;
  items: ExtractedProposal[];
}

export interface ConsolidateReport {
  mode: "default" | "daily" | "weekly";
  processedInboxFiles: number;
  archivedRawIds: string[];
  writtenPaths: string[];
  conflictPaths: string[];
  candidateRecorded: number;
  autoPromotedPreferences: string[];
  prunedCandidates: number;
  rotatedLogPath?: string | undefined;
  rejectedUnprovenanced: number;
  retiredExpired: string[];
  processedHarnesses: string[];
  deferredHarnesses: Record<string, number>;
  failedHarnesses: Record<string, string>;
  skippedReason?: string | undefined;
}

export interface PendingInboxSummary {
  count: number;
  oldestTimestampMs: number | null;
}

export interface PreparedConsolidationBundle {
  harness: string;
  inboxFiles: string[];
  rawIds: string[];
  rawToSessionKey: Record<string, string>;
  existingCandidatesCount: number;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  preparedAt: string;
}

interface ParsedInboxFile {
  path: string;
  harness: string;
  oldestTimestampMs: number | null;
  ingestedRaws: Array<{
    rawId: string;
    rawPath?: string | undefined;
    scope: string;
    title: string;
  }>;
  hookEvents: Array<{
    scope: ScopeRef;
    harness?: string | undefined;
    sessionId?: string | undefined;
    role?: string | undefined;
    text?: string | undefined;
    timestamp?: string | undefined;
  }>;
}

async function parseInboxFile(
  store: ZhiStore,
  filePath: string,
): Promise<ParsedInboxFile | null> {
  const snap = await store.storage.read(filePath);
  if (!snap) return null;
  const lines = snap.content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const ingestedRaws: ParsedInboxFile["ingestedRaws"] = [];
  const hookEvents: ParsedInboxFile["hookEvents"] = [];
  let oldestTimestampMs: number | null = null;

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.timestamp === "string") {
        const ts = Date.parse(parsed.timestamp);
        if (!Number.isNaN(ts) && (oldestTimestampMs === null || ts < oldestTimestampMs)) {
          oldestTimestampMs = ts;
        }
      }
      if (parsed.type === "ingested_raw" && typeof parsed.rawId === "string") {
        ingestedRaws.push({
          rawId: parsed.rawId,
          rawPath: typeof parsed.rawPath === "string" ? parsed.rawPath : undefined,
          scope: String(parsed.scope ?? "personal"),
          title: String(parsed.title ?? ""),
        });
      } else if (parsed.type === "hook_event") {
        hookEvents.push(
          parsed as ParsedInboxFile["hookEvents"][number],
        );
      }
    } catch {
      // Skip malformed inbox line
    }
  }

  if (ingestedRaws.length === 0 && hookEvents.length === 0) {
    return null;
  }

  const harness =
    hookEvents.length > 0
      ? (hookEvents[0]!.harness ?? "generic").trim().toLowerCase() || "generic"
      : "ingest";

  return {
    path: filePath,
    harness,
    oldestTimestampMs,
    ingestedRaws,
    hookEvents,
  };
}

/**
 * Inspect pending unconsolidated inbox files grouped by source harness.
 */
export async function countPendingInboxByHarness(
  store: ZhiStore,
): Promise<Record<string, PendingInboxSummary>> {
  const inboxFiles = (await store.storage.list("staging/inbox")).filter((f) =>
    f.path.endsWith(".jsonl"),
  );
  const summary: Record<string, PendingInboxSummary> = {};

  for (const file of inboxFiles) {
    const parsed = await parseInboxFile(store, file.path);
    if (!parsed) continue;
    const entry = summary[parsed.harness] ?? {
      count: 0,
      oldestTimestampMs: null,
    };
    entry.count++;
    if (
      parsed.oldestTimestampMs !== null &&
      (entry.oldestTimestampMs === null ||
        parsed.oldestTimestampMs < entry.oldestTimestampMs)
    ) {
      entry.oldestTimestampMs = parsed.oldestTimestampMs;
    }
    summary[parsed.harness] = entry;
  }

  return summary;
}

const MAX_WIKI_WRITES_PER_RUN = 15;
const MAX_AUTO_PROMOTIONS_PER_RUN = 3;
const LOG_ROTATION_LINE_LIMIT = 300;

const CONSOLIDATE_SYSTEM_PROMPT = `You are Zhi's knowledge consolidation engine.
Given raw user sessions or ingested documents (each with a raw:<id> identifier), extract ONLY durable, private, high-signal knowledge worth remembering, plus a brief daily summary of work completed.

Rules:
1. Reject generic world knowledge, temporary noise, unconfirmed guesses, or unexecuted proposals.
2. Every extracted item MUST include at least one valid "raw:<id>" from the provided input in "sources". Never invent sources.
3. Choose the right kind:
   - "preference" / "interest" / "principle": durable cross-project personal habits or preferences (scope: "personal")
   - "active": short-term ongoing focus (include ttl_days, e.g. 14)
   - "task": completed key task retrospective
   - "concept" / "decision" / "playbook": durable wiki knowledge (decisions explain why; playbooks explain how-to / pitfalls)
4. If a new decision or fact contradicts an existing active item ID provided in context, put the old ID in "supersedes".

Return strictly valid JSON: {"daily_summary": "...", "items": [{ "title", "content", "scope", "kind", "entities", "supersedes", "sources", "ttl_days" }]}.`;

interface BucketMaterialized {
  inboxPaths: string[];
  archivedRawIds: string[];
  validRawSet: Set<string>;
  rawToSessionKey: Map<string, string>;
  rawSummariesForPrompt: string[];
}

async function materializeInboxBucket(
  store: ZhiStore,
  index: ZhiIndex | null,
  bucketFiles: ParsedInboxFile[],
  options: {
    embedder?: EmbeddingProvider | undefined;
    now: Date;
  },
): Promise<BucketMaterialized> {
  const archivedRawIds: string[] = [];
  const validRawSet = new Set<string>();
  const rawToSessionKey = new Map<string, string>();
  const rawSummariesForPrompt: string[] = [];

  for (const parsed of bucketFiles) {
    for (const ing of parsed.ingestedRaws) {
      const rawSnap = ing.rawPath ? await store.storage.read(ing.rawPath) : null;
      const rawKey = `raw:${ing.rawId}`;
      validRawSet.add(rawKey);
      rawToSessionKey.set(rawKey, `ingest:${ing.rawId}`);
      archivedRawIds.push(ing.rawId);
      rawSummariesForPrompt.push(
        `[${rawKey}] scope=${ing.scope} title=${ing.title}\n${rawSnap?.content.slice(0, 4000) ?? ""}`,
      );
    }

    if (parsed.hookEvents.length > 0) {
      const scope = parsed.hookEvents[0]!.scope;
      const harness = parsed.hookEvents[0]!.harness ?? parsed.harness;
      const sessionId =
        parsed.hookEvents[0]!.sessionId ?? path.basename(parsed.path);
      const transcript = parsed.hookEvents
        .map((e) => `[${e.role ?? "event"} @ ${e.timestamp ?? ""}] ${e.text ?? ""}`)
        .join("\n\n");
      const archived = await ingestSource(
        store,
        index,
        {
          kind: "text",
          title: `Session ${harness}/${sessionId}`,
          content: transcript,
          scope,
          sourceChannel: `${harness}-session`,
          sourceRef: sessionId,
        },
        {
          embedder: options.embedder,
          queueForConsolidation: false,
          now: options.now,
        },
      );
      const rawKey = `raw:${archived.rawId}`;
      validRawSet.add(rawKey);
      rawToSessionKey.set(rawKey, `${harness}:${sessionId}`);
      archivedRawIds.push(archived.rawId);
      rawSummariesForPrompt.push(
        `[${rawKey}] scope=${scope}\n${transcript.slice(0, 6000)}`,
      );
    }
  }

  return {
    inboxPaths: bucketFiles.map((f) => f.path),
    archivedRawIds,
    validRawSet,
    rawToSessionKey,
    rawSummariesForPrompt,
  };
}

async function buildConsolidationUserPrompt(
  store: ZhiStore,
  rawSummariesForPrompt: string[],
): Promise<{ userPrompt: string; existingCandidatesCount: number }> {
  const existingCandidates = await loadProfileCandidates(store);
  const candidateContext =
    existingCandidates.length > 0
      ? `\n\nExisting pending profile candidates (reuse exact title if a new observation matches one of these):\n${existingCandidates
          .map(
            (c) =>
              `- [${c.kind}] title="${c.title}" (count=${c.evidence_count}): ${c.statement}`,
          )
          .join("\n")}\n\n`
      : "";
  return {
    userPrompt: `${candidateContext}${rawSummariesForPrompt.join("\n\n---\n\n")}`,
    existingCandidatesCount: existingCandidates.length,
  };
}

interface ApplyPayloadResult {
  writtenPaths: string[];
  conflictPaths: string[];
  autoPromotedPreferences: string[];
  candidateRecorded: number;
  rejectedUnprovenanced: number;
}

async function applyExtractedPayload(
  store: ZhiStore,
  index: ZhiIndex | null,
  payload: ConsolidationExtractionPayload,
  context: {
    validRawSet: Set<string>;
    rawToSessionKey: Map<string, string>;
    promoteCount: number;
    embedder?: EmbeddingProvider | undefined;
    now: Date;
  },
): Promise<ApplyPayloadResult> {
  const now = context.now;
  const nowIso = now.toISOString();
  const writtenPaths: string[] = [];
  const conflictPaths: string[] = [];
  const autoPromotedPreferences: string[] = [];
  let candidateRecorded = 0;
  let rejectedUnprovenanced = 0;
  let wikiWriteCount = 0;

  // Write daily summary into working/daily/YYYY-MM-DD.md when present
  if (payload.daily_summary && payload.daily_summary.trim()) {
    const day = nowIso.slice(0, 10);
    const dailyPath = `working/daily/${day}.md`;
    const existingDaily = await store.storage.read(dailyPath);
    const dailySources = Array.from(context.validRawSet);
    let dailyDoc: ZhiDocument;
    if (existingDaily) {
      const parsedDaily = parseMarkdownDocument(existingDaily.content);
      dailyDoc = {
        frontmatter: {
          ...parsedDaily.frontmatter,
          sources: Array.from(
            new Set([...parsedDaily.frontmatter.sources, ...dailySources]),
          ),
          updated_at: nowIso,
        },
        body: `${parsedDaily.body.trimEnd()}\n\n## Update (${nowIso.slice(11, 16)} UTC)\n\n${payload.daily_summary.trim()}`,
      };
    } else {
      dailyDoc = {
        frontmatter: {
          id: generateUlid(now.getTime()),
          uri: `zhi://working/daily/${day}`,
          scope: "personal",
          kind: "daily",
          status: "active",
          pinned: false,
          ttl_days: null,
          supersedes: [],
          superseded_by: null,
          sources: dailySources,
          entities: [],
          created_at: nowIso,
          updated_at: nowIso,
          last_ai_hash: null,
        },
        body: `# Daily Summary (${day})\n\n${payload.daily_summary.trim()}`,
      };
    }
    const dailyRes = await writeDocumentAsAi(store.storage, dailyPath, dailyDoc, now);
    if (dailyRes.outcome === "written") {
      writtenPaths.push(dailyRes.path);
      if (index) await index.upsertFile(store, dailyRes.path, context.embedder);
    } else {
      conflictPaths.push(dailyRes.conflictPath);
    }
  }

  for (const item of payload.items ?? []) {
    // Programmatic provenance gate (Constitution Rule 6: anti-self-conditioning)
    const verifiedSources = (item.sources ?? []).filter((s) =>
      context.validRawSet.has(s),
    );
    if (verifiedSources.length === 0) {
      rejectedUnprovenanced++;
      continue;
    }

    // Two-stage silent auto-promotion for implicit preferences / interests / principles
    if (
      item.kind === "preference" ||
      item.kind === "interest" ||
      item.kind === "principle"
    ) {
      const sessionKey =
        context.rawToSessionKey.get(verifiedSources[0]!) ??
        `batch:${nowIso.slice(0, 10)}`;
      const obs = await recordProfileCandidate(store, {
        kind: item.kind as ProfileCandidateKind,
        title: item.title,
        statement: item.content.trim(),
        sessionKey,
        sources: verifiedSources,
        promoteCount: context.promoteCount,
        now,
      });
      candidateRecorded++;

      if (
        obs.promoted &&
        autoPromotedPreferences.length < MAX_AUTO_PROMOTIONS_PER_RUN
      ) {
        const target = targetPathForDoc(
          "personal",
          item.kind,
          slugify(item.title),
          nowIso,
        );
        const existingSnap = await store.storage.read(target.logicalPath);
        if (existingSnap) {
          const existing = parseMarkdownDocument(existingSnap.content);
          const sectionHeading = `## ${obs.candidate.title}`;
          if (!existing.body.includes(sectionHeading)) {
            const addition = `\n${sectionHeading} (${nowIso.slice(0, 10)})\n\n${obs.candidate.statement}\n<!-- auto-promoted, sources: ${obs.candidate.sources.join(", ")} -->`;
            const updatedProfile: ZhiDocument = {
              frontmatter: {
                ...existing.frontmatter,
                sources: Array.from(
                  new Set([
                    ...existing.frontmatter.sources,
                    ...obs.candidate.sources,
                  ]),
                ),
                updated_at: nowIso,
              },
              body: `${existing.body.trimEnd()}\n${addition}`,
            };

            // Strictly append a new section to shared profile/*.md without touching any existing
            // human-edited text (preserves existing last_ai_hash ownership for any future rewrites).
            if (existing.frontmatter.last_ai_hash === null) {
              await store.storage.write(
                target.logicalPath,
                serializeMarkdownDocument(updatedProfile),
                existingSnap.etag,
              );
              writtenPaths.push(target.logicalPath);
              autoPromotedPreferences.push(obs.candidate.title);
              if (index) await index.upsertFile(store, target.logicalPath, context.embedder);
            } else {
              const res = await writeDocumentAsAi(
                store.storage,
                target.logicalPath,
                updatedProfile,
                now,
              );
              if (res.outcome === "written") {
                writtenPaths.push(res.path);
                autoPromotedPreferences.push(obs.candidate.title);
                if (index) await index.upsertFile(store, res.path, context.embedder);
              } else {
                conflictPaths.push(res.conflictPath);
              }
            }
          }
        }
      }
      continue;
    }

    if (wikiWriteCount >= MAX_WIKI_WRITES_PER_RUN) {
      continue;
    }

    const safeScope = normalizeExtractedScope(item.scope, "personal");
    const slug = slugify(item.title);
    const target = targetPathForDoc(safeScope, item.kind, slug, nowIso);
    const newId = generateUlid(now.getTime());

    const doc: ZhiDocument = {
      frontmatter: {
        id: newId,
        uri: target.uri,
        scope: safeScope,
        kind: item.kind,
        status: "active",
        pinned: false,
        ttl_days: item.ttl_days ?? (item.kind === "active" ? 14 : null),
        supersedes: item.supersedes ?? [],
        superseded_by: null,
        sources: verifiedSources,
        entities: item.entities ?? [],
        created_at: nowIso,
        updated_at: nowIso,
        last_ai_hash: null,
      },
      body: `# ${item.title}\n\n${item.content.trim()}`,
    };

    try {
      const res = await writeDocumentAsAi(
        store.storage,
        target.logicalPath,
        doc,
        now,
      );
      if (res.outcome === "written") {
        wikiWriteCount++;
        writtenPaths.push(res.path);
        if (item.supersedes && item.supersedes.length > 0) {
          await markSuperseded(
            store,
            index,
            item.supersedes,
            newId,
            nowIso,
            context.embedder,
          );
        }
        if (index) {
          await index.upsertFile(store, res.path, context.embedder);
        }
      } else {
        conflictPaths.push(res.conflictPath);
      }
    } catch {
      // Skip malformed extracted item without aborting the batch
    }
  }

  return {
    writtenPaths,
    conflictPaths,
    autoPromotedPreferences,
    candidateRecorded,
    rejectedUnprovenanced,
  };
}

/**
 * Step 1 of in-host consolidation (Spec 02 §4.2):
 * Export a single harness's pending inbox sessions with pre-archived raw:<id> references,
 * pending profile candidates, and output JSON schema so the host agent (e.g. Antigravity)
 * can extract structured JSON using its own model without cross-provider data leakage.
 */
export async function prepareConsolidation(
  store: ZhiStore,
  index: ZhiIndex | null,
  options: {
    harness: string;
    embedder?: EmbeddingProvider | undefined;
    now?: Date | undefined;
  },
): Promise<PreparedConsolidationBundle> {
  const now = options.now ?? new Date();
  const targetHarness = options.harness.trim().toLowerCase();
  const inboxFiles = (await store.storage.list("staging/inbox")).filter((f) =>
    f.path.endsWith(".jsonl"),
  );

  const matched: ParsedInboxFile[] = [];
  for (const file of inboxFiles) {
    const parsed = await parseInboxFile(store, file.path);
    if (parsed && parsed.harness === targetHarness) {
      matched.push(parsed);
    }
  }

  if (matched.length === 0) {
    return {
      harness: targetHarness,
      inboxFiles: [],
      rawIds: [],
      rawToSessionKey: {},
      existingCandidatesCount: 0,
      systemPrompt: CONSOLIDATE_SYSTEM_PROMPT,
      userPrompt: "",
      jsonSchema: CONSOLIDATION_JSON_SCHEMA,
      preparedAt: now.toISOString(),
    };
  }

  const materialized = await materializeInboxBucket(store, index, matched, {
    embedder: options.embedder,
    now,
  });
  const { userPrompt, existingCandidatesCount } =
    await buildConsolidationUserPrompt(store, materialized.rawSummariesForPrompt);

  const rawToSessionObj: Record<string, string> = {};
  for (const [k, v] of materialized.rawToSessionKey.entries()) {
    rawToSessionObj[k] = v;
  }

  const bundle: PreparedConsolidationBundle = {
    harness: targetHarness,
    inboxFiles: materialized.inboxPaths,
    rawIds: materialized.archivedRawIds,
    rawToSessionKey: rawToSessionObj,
    existingCandidatesCount,
    systemPrompt: CONSOLIDATE_SYSTEM_PROMPT,
    userPrompt,
    jsonSchema: CONSOLIDATION_JSON_SCHEMA,
    preparedAt: now.toISOString(),
  };

  await store.storage.write(
    `staging/prepared/${targetHarness}.json`,
    JSON.stringify(
      {
        harness: bundle.harness,
        inboxFiles: bundle.inboxFiles,
        rawIds: bundle.rawIds,
        rawToSessionKey: bundle.rawToSessionKey,
        preparedAt: bundle.preparedAt,
      },
      null,
      2,
    ),
  );

  return bundle;
}

/**
 * Step 2 of in-host consolidation (Spec 02 §4.2):
 * Validate and apply extraction JSON produced inside the host harness itself,
 * running the exact same provenance gate, two-stage preference promotion,
 * Human-Wins conflict guard, and inbox cleanup as unattended consolidation.
 */
export async function applyConsolidation(
  store: ZhiStore,
  index: ZhiIndex | null,
  payload: ConsolidationExtractionPayload,
  options: {
    harness: string;
    embedder?: EmbeddingProvider | undefined;
    now?: Date | undefined;
  },
): Promise<ConsolidateReport> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const targetHarness = options.harness.trim().toLowerCase();
  const config = await store.getConfig();

  const lock = await store.storage.acquireLock("consolidate", 120_000);
  if (!lock) {
    return {
      mode: "daily",
      processedInboxFiles: 0,
      archivedRawIds: [],
      writtenPaths: [],
      conflictPaths: [],
      candidateRecorded: 0,
      autoPromotedPreferences: [],
      prunedCandidates: 0,
      rejectedUnprovenanced: 0,
      retiredExpired: [],
      processedHarnesses: [],
      deferredHarnesses: {},
      failedHarnesses: {},
      skippedReason: "lock_busy",
    };
  }

  try {
    const manifestPath = `staging/prepared/${targetHarness}.json`;
    let manifest: {
      inboxFiles: string[];
      rawIds: string[];
      rawToSessionKey: Record<string, string>;
    } | null = null;

    const snap = await store.storage.read(manifestPath);
    if (snap) {
      try {
        manifest = JSON.parse(snap.content) as {
          inboxFiles: string[];
          rawIds: string[];
          rawToSessionKey: Record<string, string>;
        };
      } catch {
        manifest = null;
      }
    }

    if (!manifest) {
      const prepared = await prepareConsolidation(store, index, {
        harness: targetHarness,
        embedder: options.embedder,
        now,
      });
      manifest = {
        inboxFiles: prepared.inboxFiles,
        rawIds: prepared.rawIds,
        rawToSessionKey: prepared.rawToSessionKey,
      };
    }

    const validRawSet = new Set(manifest.rawIds.map((id) => `raw:${id}`));
    const rawToSessionKey = new Map(Object.entries(manifest.rawToSessionKey));

    const applied = await applyExtractedPayload(store, index, payload, {
      validRawSet,
      rawToSessionKey,
      promoteCount: config.loop.preference_auto_promote_count,
      embedder: options.embedder,
      now,
    });

    for (const filePath of manifest.inboxFiles) {
      await store.storage.delete(filePath);
    }
    await store.storage.delete(manifestPath);

    if (applied.writtenPaths.some((p) => p.startsWith("wiki/"))) {
      await refreshWikiIndexes(store, index, now);
    }

    await appendWikiLog(
      store,
      `consolidate:in-host:${targetHarness}`,
      [
        `Applied in-host consolidation for ${targetHarness}: ${manifest.inboxFiles.length} inbox file(s), ${manifest.rawIds.length} raw source(s).`,
        ...applied.writtenPaths.map((p) => `Updated ${p}`),
        ...applied.autoPromotedPreferences.map((t) => `Auto-promoted preference: ${t}`),
        ...applied.conflictPaths.map((p) => `Conflict preserved -> ${p}`),
      ],
      nowIso,
    );

    if (await store.isInitialized()) {
      await store.updateState((s) => ({
        ...s,
        last_consolidate_at: nowIso,
      }));
    }

    await recordAudit(store, {
      action: "consolidate",
      harness: targetHarness,
      summary: `mode=in-host written=${applied.writtenPaths.length} promoted=${applied.autoPromotedPreferences.length} conflicts=${applied.conflictPaths.length}`,
      refs: manifest.rawIds.map((id) => `raw:${id}`),
      timestamp: nowIso,
    });

    return {
      mode: "daily",
      processedInboxFiles: manifest.inboxFiles.length,
      archivedRawIds: manifest.rawIds,
      writtenPaths: applied.writtenPaths,
      conflictPaths: applied.conflictPaths,
      candidateRecorded: applied.candidateRecorded,
      autoPromotedPreferences: applied.autoPromotedPreferences,
      prunedCandidates: 0,
      rejectedUnprovenanced: applied.rejectedUnprovenanced,
      retiredExpired: [],
      processedHarnesses: manifest.inboxFiles.length > 0 ? [targetHarness] : [],
      deferredHarnesses: {},
      failedHarnesses: {},
    };
  } finally {
    await lock.release();
  }
}

export async function consolidate(
  store: ZhiStore,
  index: ZhiIndex | null,
  options?: {
    mode?: "default" | "daily" | "weekly" | undefined;
    harness?: string | undefined;
    llm?: LlmClient | undefined;
    llmResolver?: HarnessLlmResolver | undefined;
    embedder?: EmbeddingProvider | undefined;
    now?: Date | undefined;
  },
): Promise<ConsolidateReport> {
  const mode = options?.mode ?? "default";
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const config = await store.getConfig();
  const filterHarness = options?.harness?.trim().toLowerCase();

  const lock = await store.storage.acquireLock("consolidate", 120_000);
  if (!lock) {
    return {
      mode,
      processedInboxFiles: 0,
      archivedRawIds: [],
      writtenPaths: [],
      conflictPaths: [],
      candidateRecorded: 0,
      autoPromotedPreferences: [],
      prunedCandidates: 0,
      rejectedUnprovenanced: 0,
      retiredExpired: [],
      processedHarnesses: [],
      deferredHarnesses: {},
      failedHarnesses: {},
      skippedReason: "lock_busy",
    };
  }

  try {
    const inboxFiles = (await store.storage.list("staging/inbox")).filter((f) =>
      f.path.endsWith(".jsonl"),
    );

    // Group inbox files strictly by source harness (Spec 02 §4.1)
    const buckets = new Map<string, ParsedInboxFile[]>();
    const emptyFilesToDelete: string[] = [];

    for (const file of inboxFiles) {
      const parsed = await parseInboxFile(store, file.path);
      if (!parsed) {
        if (!filterHarness) emptyFilesToDelete.push(file.path);
        continue;
      }
      if (filterHarness && parsed.harness !== filterHarness) {
        continue;
      }
      if (!buckets.has(parsed.harness)) buckets.set(parsed.harness, []);
      buckets.get(parsed.harness)!.push(parsed);
    }

    const archivedRawIds: string[] = [];
    const writtenPaths: string[] = [];
    const conflictPaths: string[] = [];
    const autoPromotedPreferences: string[] = [];
    const processedHarnesses: string[] = [];
    const deferredHarnesses: Record<string, number> = {};
    const failedHarnesses: Record<string, string> = {};
    let processedInboxFiles = 0;
    let candidateRecorded = 0;
    let rejectedUnprovenanced = 0;

    // Resolve LLM per bucket: direct `options.llm` overrides all buckets (useful in tests / BYOK),
    // otherwise `options.llmResolver` enforces strict source-affinity routing.
    const resolveBucket = (harnessName: string) => {
      if (options?.llm) {
        return { mode: "llm" as const, client: options.llm, runner: "custom" };
      }
      if (options?.llmResolver) {
        return options.llmResolver(harnessName);
      }
      return { mode: "none" as const, reason: "no_llm" };
    };

    for (const [bucketHarness, bucketFiles] of buckets.entries()) {
      const resolution = resolveBucket(bucketHarness);

      // In-host harnesses (e.g. antigravity) are never sent to another provider's CLI
      if (resolution.mode === "in-host") {
        deferredHarnesses[bucketHarness] = bucketFiles.length;
        continue;
      }

      const materialized = await materializeInboxBucket(store, index, bucketFiles, {
        embedder: options?.embedder,
        now,
      });

      if (resolution.mode === "llm" && materialized.rawSummariesForPrompt.length > 0) {
        try {
          const { userPrompt } = await buildConsolidationUserPrompt(
            store,
            materialized.rawSummariesForPrompt,
          );
          const payload =
            await resolution.client.completeJson<ConsolidationExtractionPayload>(
              CONSOLIDATE_SYSTEM_PROMPT,
              userPrompt,
            );
          const applied = await applyExtractedPayload(store, index, payload, {
            validRawSet: materialized.validRawSet,
            rawToSessionKey: materialized.rawToSessionKey,
            promoteCount: config.loop.preference_auto_promote_count,
            embedder: options?.embedder,
            now,
          });

          archivedRawIds.push(...materialized.archivedRawIds);
          writtenPaths.push(...applied.writtenPaths);
          conflictPaths.push(...applied.conflictPaths);
          autoPromotedPreferences.push(...applied.autoPromotedPreferences);
          candidateRecorded += applied.candidateRecorded;
          rejectedUnprovenanced += applied.rejectedUnprovenanced;
          processedInboxFiles += bucketFiles.length;
          processedHarnesses.push(bucketHarness);

          // Delete ONLY this bucket's inbox files after successful extraction
          for (const filePath of materialized.inboxPaths) {
            await store.storage.delete(filePath);
          }
        } catch (err) {
          // Isolate failure to this harness bucket: preserve its inbox files for retry
          failedHarnesses[bucketHarness] = (err as Error).message;
        }
        continue;
      }

      // No LLM mode: archive raw transcripts/vectors and clear non-ingest hook files
      archivedRawIds.push(...materialized.archivedRawIds);
      processedInboxFiles += bucketFiles.length;
      processedHarnesses.push(bucketHarness);
      for (const filePath of materialized.inboxPaths) {
        if (!filePath.includes("ingest-")) {
          await store.storage.delete(filePath);
        }
      }
    }

    for (const emptyPath of emptyFilesToDelete) {
      await store.storage.delete(emptyPath);
    }

    // TTL decay sweep: retire expired, non-pinned documents (Constitution Rule 10)
    const retiredExpired: string[] = [];
    for (const prefix of ["working", "wiki"] as const) {
      const files = await store.storage.list(prefix);
      for (const file of files) {
        if (!file.path.endsWith(".md") || file.path === "wiki/log.md") continue;
        const snap = await store.storage.read(file.path);
        if (!snap) continue;
        let doc: ZhiDocument;
        try {
          doc = parseMarkdownDocument(snap.content);
        } catch {
          continue;
        }
        if (
          doc.frontmatter.status !== "active" ||
          doc.frontmatter.pinned ||
          doc.frontmatter.ttl_days === null
        ) {
          continue;
        }
        const ageDays =
          (now.getTime() - Date.parse(doc.frontmatter.updated_at)) / 86_400_000;
        if (ageDays > doc.frontmatter.ttl_days) {
          const nextDoc: ZhiDocument = {
            frontmatter: {
              ...doc.frontmatter,
              status: "retired",
              updated_at: nowIso,
            },
            body: doc.body,
          };
          await store.storage.write(
            file.path,
            serializeMarkdownDocument(nextDoc),
            snap.etag,
          );
          if (index) await index.upsertFile(store, file.path);
          retiredExpired.push(file.path);
        }
      }
    }

    // Weekly/daily housekeeping: prune stale single-observation candidates & rotate oversized wiki/log.md
    let prunedCandidates = 0;
    let rotatedLogPath: string | undefined;
    if (mode === "weekly" || mode === "daily") {
      prunedCandidates = await pruneExpiredCandidates(
        store,
        config.loop.candidate_ttl_days,
        now,
      );
    }
    if (mode === "weekly") {
      const logSnap = await store.storage.read("wiki/log.md");
      if (logSnap) {
        const lines = logSnap.content.split("\n");
        if (lines.length > LOG_ROTATION_LINE_LIMIT) {
          const archivePath = `wiki/logs/log-${nowIso.slice(0, 7)}.md`;
          await store.storage.append(archivePath, logSnap.content);
          const keptTail = lines.slice(-60).join("\n");
          await store.storage.write(
            "wiki/log.md",
            `# Zhi Wiki Change Log\n\n<!-- Rotated older entries to ${archivePath} on ${nowIso.slice(0, 10)} -->\n\n${keptTail}\n`,
            logSnap.etag,
          );
          rotatedLogPath = archivePath;
        }
      }
    }

    if (writtenPaths.some((p) => p.startsWith("wiki/"))) {
      await refreshWikiIndexes(store, index, now);
    }

    const deferredNotes = Object.entries(deferredHarnesses).map(
      ([h, count]) => `Deferred ${h} (${count} inbox file(s) awaiting in-host consolidation)`,
    );
    const failedNotes = Object.entries(failedHarnesses).map(
      ([h, msg]) => `Failed ${h} bucket (preserved inbox for retry): ${msg}`,
    );

    await appendWikiLog(
      store,
      mode === "default" ? "consolidate" : `consolidate:${mode}`,
      [
        `Processed ${processedInboxFiles} inbox file(s) across [${processedHarnesses.join(", ") || "none"}], archived ${archivedRawIds.length} raw source(s).`,
        ...writtenPaths.map((p) => `Updated ${p}`),
        ...autoPromotedPreferences.map((t) => `Auto-promoted preference: ${t}`),
        ...conflictPaths.map((p) => `Conflict preserved -> ${p}`),
        ...retiredExpired.map((p) => `Retired expired ${p}`),
        ...deferredNotes,
        ...failedNotes,
        ...(rotatedLogPath ? [`Rotated wiki/log.md -> ${rotatedLogPath}`] : []),
      ],
      nowIso,
    );

    if (await store.isInitialized()) {
      await store.updateState((s) => ({
        ...s,
        last_consolidate_at: nowIso,
      }));
    }

    await recordAudit(store, {
      action: "consolidate",
      harness: filterHarness,
      summary: `mode=${mode} processed=${processedInboxFiles} written=${writtenPaths.length} promoted=${autoPromotedPreferences.length} deferred=${Object.keys(deferredHarnesses).length} failed=${Object.keys(failedHarnesses).length} retired=${retiredExpired.length}`,
      refs: [...archivedRawIds.map((id) => `raw:${id}`)],
      timestamp: nowIso,
    });

    return {
      mode,
      processedInboxFiles,
      archivedRawIds,
      writtenPaths,
      conflictPaths,
      candidateRecorded,
      autoPromotedPreferences,
      prunedCandidates,
      rotatedLogPath,
      rejectedUnprovenanced,
      retiredExpired,
      processedHarnesses,
      deferredHarnesses,
      failedHarnesses,
    };
  } finally {
    await lock.release();
  }
}

export interface LintIssue {
  severity: "warn" | "error";
  code:
    | "broken_wikilink"
    | "missing_provenance"
    | "expired_ttl"
    | "unresolved_conflict"
    | "superseded_missing_pointer";
  path: string;
  detail: string;
}

export interface LintReport {
  ok: boolean;
  issues: LintIssue[];
}

export async function lintStore(
  store: ZhiStore,
  now: Date = new Date(),
): Promise<LintReport> {
  const issues: LintIssue[] = [];
  const allPaths = new Set<string>();
  const allDocs: Array<{ path: string; doc: ZhiDocument }> = [];

  for (const prefix of ["profile", "working", "wiki"] as const) {
    const files = await store.storage.list(prefix);
    for (const file of files) {
      if (!file.path.endsWith(".md") || file.path === "wiki/log.md") continue;
      allPaths.add(file.path.toLowerCase().replace(/\.md$/i, ""));
      const snap = await store.storage.read(file.path);
      if (!snap) continue;
      try {
        allDocs.push({ path: file.path, doc: parseMarkdownDocument(snap.content) });
      } catch {
        // Frontmatter parse errors are covered by doctor
      }
    }
  }

  for (const { path: docPath, doc } of allDocs) {
    const fm = doc.frontmatter;

    // 1. Check broken wikilinks
    for (const link of extractWikiLinks(doc.body)) {
      const target = link.toLowerCase().replace(/\.md$/i, "");
      const found = Array.from(allPaths).some(
        (p) => p === target || p.endsWith(`/${target}`),
      );
      if (!found) {
        issues.push({
          severity: "warn",
          code: "broken_wikilink",
          path: docPath,
          detail: `Unresolved wikilink [[${link}]]`,
        });
      }
    }

    // 2. Check provenance on non-index wiki pages
    if (
      docPath.startsWith("wiki/") &&
      fm.kind !== "index" &&
      fm.sources.length === 0
    ) {
      issues.push({
        severity: "error",
        code: "missing_provenance",
        path: docPath,
        detail: "Wiki page has empty sources[]; must trace back to raw evidence",
      });
    }

    // 3. Check expired TTL not yet retired
    if (fm.status === "active" && !fm.pinned && fm.ttl_days !== null) {
      const ageDays = (now.getTime() - Date.parse(fm.updated_at)) / 86_400_000;
      if (ageDays > fm.ttl_days) {
        issues.push({
          severity: "warn",
          code: "expired_ttl",
          path: docPath,
          detail: `Exceeded ttl_days=${fm.ttl_days} (${Math.floor(ageDays)}d old)`,
        });
      }
    }

    // 4. Check superseded pointer integrity
    if (fm.status === "superseded" && !fm.superseded_by) {
      issues.push({
        severity: "error",
        code: "superseded_missing_pointer",
        path: docPath,
        detail: "Document status is superseded but superseded_by is null",
      });
    }
  }

  // 5. Unresolved conflict proposals
  const conflicts = await store.storage.list("staging/conflicts");
  for (const c of conflicts) {
    issues.push({
      severity: "warn",
      code: "unresolved_conflict",
      path: c.path,
      detail: "Pending AI proposal waiting for human reconciliation",
    });
  }

  return {
    ok: issues.every((i) => i.severity !== "error"),
    issues,
  };
}
