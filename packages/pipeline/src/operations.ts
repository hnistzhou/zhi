import path from "node:path";
import {
  type AiWriteResult,
  type DocumentKind,
  type ScopeRef,
  type TaskState,
  type ZhiDocument,
  type ZhiStore,
  countTokens,
  extractWikiLinks,
  generateUlid,
  hashBody,
  isValidScope,
  parseMarkdownDocument,
  serializeMarkdownDocument,
  serializeRawDocument,
  writeDocumentAsAi,
  writeDocumentAsHuman,
} from "@zhi/core";
import {
  type EmbeddingProvider,
  type ZhiIndex,
  isDocumentHot,
} from "@zhi/index-sqlite";
import {
  type ProfileCandidateKind,
  loadProfileCandidates,
  pruneExpiredCandidates,
  recordProfileCandidate,
} from "./candidates.ts";
import {
  CONSOLIDATION_JSON_SCHEMA,
  CONSOLIDATION_SESSION_JSON_SCHEMA,
  type HarnessLlmResolver,
} from "./host-runner.ts";
import { ingestSource } from "./importers.ts";
import type { LlmClient } from "./llm.ts";
import {
  findMatchingProfileEntry,
  formatExistingProfileSummary,
  reinforceProfileEntryLine,
  upsertEntryIntoProfileSection,
} from "./profile.ts";

export interface AuditEntry {
  timestamp: string;
  action: "search" | "read" | "remember" | "forget" | "restore" | "compact" | "ingest" | "consolidate";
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
    case "profile":
    case "interest":
      return { logicalPath: "profile/profile.md", uri: "zhi://personal/profile" };
    case "preference":
    case "principle":
      return { logicalPath: "profile/preferences.md", uri: "zhi://personal/preferences" };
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
      return {
        logicalPath: `wiki/spaces/${spaceSlug}/${folder}/${slug}.md`,
        uri: `zhi://space/${spaceSlug}/${folder}/${slug}`,
      };
    }
    default:
      return {
        logicalPath: `wiki/spaces/${spaceSlug}/concepts/${slug}.md`,
        uri: `zhi://space/${spaceSlug}/concepts/${slug}`,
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
  const config = await store.getConfig();
  const hotWindowDays = config.loop.hot_window_days;
  const hotLimit = Math.max(1, config.loop.index_hot_limit);
  const nowMs = now.getTime();
  const telemetryMap = index ? index.getAllTelemetry() : new Map();

  const wikiFiles = await store.storage.list("wiki");
  interface IndexEntry {
    path: string;
    title: string;
    kind: string;
    pinned: boolean;
    hot: boolean;
    recallCount: number;
    updatedAt: string;
    entities: string[];
  }
  const spaces = new Map<string, IndexEntry[]>();

  const deriveEntryTags = (entry: IndexEntry): string[] => {
    const cleanEntities = entry.entities
      .map((e) => e.trim())
      .filter((e) => e.length >= 2 && e.length <= 36);
    if (cleanEntities.length > 0) {
      return cleanEntities.slice(0, 4);
    }
    const slug = path.basename(entry.path, ".md").trim();
    return slug ? [slug] : [];
  };

  /**
   * Build a cold-first topic tag list so hidden/non-hot pages remain discoverable
   * in A-tier navigation maps and never starve under hot-only ranking.
   */
  const buildSpaceCoverageTags = (
    allEntries: IndexEntry[],
    visiblePaths: Set<string>,
    maxTags: number,
  ): string[] => {
    const seen = new Set<string>();
    const tags: string[] = [];
    const pushTag = (raw: string): boolean => {
      const key = raw.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      tags.push(raw);
      return tags.length >= maxTags;
    };

    // 1. Prioritize 1 representative tag per hidden/cold entry (anti-starvation),
    //    skipping tags already obvious from visible hot page titles in the same block.
    const visibleTitleLower = allEntries
      .filter((e) => visiblePaths.has(e.path))
      .map((e) => `${e.title} ${path.basename(e.path, ".md")}`.toLowerCase());
    const alreadyVisible = (raw: string): boolean => {
      const k = raw.toLowerCase();
      return visibleTitleLower.some((t) => t.includes(k));
    };

    const hiddenEntries = allEntries
      .filter((e) => !visiblePaths.has(e.path))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
    for (const e of hiddenEntries) {
      const derived = deriveEntryTags(e);
      if (derived[0] && !alreadyVisible(derived[0]) && pushTag(derived[0])) return tags;
    }

    // 2. Supplement with cross-cutting non-redundant entities across the full space
    const entityCounts = new Map<string, { label: string; count: number }>();
    for (const e of allEntries) {
      for (const raw of deriveEntryTags(e)) {
        if (alreadyVisible(raw)) continue;
        const key = raw.toLowerCase();
        const prev = entityCounts.get(key);
        if (prev) prev.count++;
        else entityCounts.set(key, { label: raw, count: 1 });
      }
    }
    const ranked = Array.from(entityCounts.values()).sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    );
    for (const item of ranked) {
      if (pushTag(item.label)) return tags;
    }
    return tags;
  };

  for (const file of wikiFiles) {
    if (
      !file.path.endsWith(".md") ||
      file.path === "wiki/index.md" ||
      file.path === "wiki/log.md" ||
      file.path === "wiki/_dashboard.md" ||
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
      const tel = telemetryMap.get(doc.frontmatter.id);
      const hot = isDocumentHot({
        pinned: doc.frontmatter.pinned,
        createdAt: doc.frontmatter.created_at,
        updatedAt: doc.frontmatter.updated_at,
        lastRecalledAt: tel?.lastRecalledAt ?? null,
        hotWindowDays,
        nowMs,
      });
      if (!spaces.has(space)) spaces.set(space, []);
      spaces.get(space)!.push({
        path: file.path,
        title: titleLine,
        kind: doc.frontmatter.kind,
        pinned: doc.frontmatter.pinned,
        hot,
        recallCount: tel?.recallCount ?? 0,
        updatedAt: doc.frontmatter.updated_at,
        entities: doc.frontmatter.entities,
      });
    } catch {
      // Skip invalid files
    }
  }

  const sortByHotPriority = (a: IndexEntry, b: IndexEntry): number => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.recallCount !== b.recallCount) return b.recallCount - a.recallCount;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    return a.path.localeCompare(b.path);
  };

  const nowIso = now.toISOString();
  const encoding = config.budgets.token_encoding ?? "o200k_base";
  const diskIndexCapTokens = Math.max(
    1000,
    config.budgets.read_index_max_tokens ?? 10000,
  );
  const sortedSpaces = Array.from(spaces.entries()).sort();

  const formatCompactWikiLink = (rel: string, title: string): string => {
    const base = path.basename(rel);
    return base.toLowerCase() === title.trim().toLowerCase()
      ? `[[${rel}]]`
      : `[[${rel}|${title}]]`;
  };

  const capLinesToTokens = (
    lines: string[],
    maxTokens: number,
    overflowNote: (omitted: number) => string,
  ): string[] => {
    if (countTokens(lines.join("\n"), encoding) <= maxTokens) return lines;
    const kept: string[] = [];
    let used = 0;
    const reserve = 40;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const lineToks = countTokens(`${line}\n`, encoding);
      if (used + lineToks + reserve > maxTokens) {
        const omitted = lines.length - i;
        kept.push("", overflowNote(omitted));
        break;
      }
      kept.push(line);
      used += lineToks;
    }
    return kept;
  };

  const topLines: string[] = [
    "# Zhi Wiki Index",
    "",
    `> Full active catalog (up to ${diskIndexCapTokens} tokens). Use \`zhi_read("wiki/index.md", section="<space>")\`, \`zhi_search\`, or \`grep\`/\`glob\` on \`~/.zhi/wiki\` to inspect specific spaces without loading everything.`,
  ];

  for (const [space, entries] of sortedSpaces) {
    const hotEntries = entries.filter((e) => e.hot).sort(sortByHotPriority);
    const visibleHot = hotEntries.slice(0, hotLimit);
    const visibleHotPaths = new Set(visibleHot.map((e) => e.path));
    const coldOrMoreEntries = entries
      .filter((e) => !visibleHotPaths.has(e.path))
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path),
      );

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

    const subCoverageTags = buildSpaceCoverageTags(entries, visibleHotPaths, 24);
    const rawSubLines: string[] = [
      `# Space: ${space}`,
      "",
      `> **stats**: ${entries.length} pages (${hotEntries.length} hot, ${entries.length - hotEntries.length} cold)`,
    ];
    if (subCoverageTags.length > 0) {
      rawSubLines.push(
        `> **tags (含冷页覆盖)**: ${subCoverageTags.map((t) => `\`${t}\``).join(", ")}`,
      );
    }

    rawSubLines.push("", "## Hot");
    if (visibleHot.length === 0) {
      rawSubLines.push("- (none)");
    } else {
      for (const e of visibleHot) {
        const rel = e.path.replace(`wiki/spaces/${space}/`, "").replace(/\.md$/, "");
        const pinTag = e.pinned ? " [pinned]" : "";
        rawSubLines.push(`- [${e.kind}]${pinTag} [[${rel}|${e.title}]]`);
      }
    }

    if (coldOrMoreEntries.length > 0) {
      rawSubLines.push("", "## Cold / More");
      for (const e of coldOrMoreEntries) {
        const rel = e.path.replace(`wiki/spaces/${space}/`, "").replace(/\.md$/, "");
        const pinTag = e.pinned ? " [pinned]" : "";
        rawSubLines.push(`- [${e.kind}]${pinTag} [[${rel}|${e.title}]]`);
      }
    }

    const finalSubLines = capLinesToTokens(
      rawSubLines,
      diskIndexCapTokens,
      (omitted) =>
        `…（另有 ${omitted} 行超出 ${diskIndexCapTokens} tokens 目录上限，请用 \`zhi_search(scope="space:${space}")\` 或 \`grep\` 查阅）`,
    );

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
        body: finalSubLines.join("\n"),
      },
      now,
    );
    if (index) await index.upsertFile(store, subIndexPath);

    // Top-level wiki/index.md: structured by `## Space: <slug>` so `zhi_read("wiki/index.md", section="<space>")`
    // jumps directly to one space and grep/glob sees every active hot + cold page (up to 10k tokens).
    const topTags = buildSpaceCoverageTags(entries, visibleHotPaths, 24);
    topLines.push(
      "",
      `## Space: ${space} (${entries.length} pages, ${hotEntries.length} hot)`,
    );
    if (topTags.length > 0) {
      topLines.push(`- **tags**: ${topTags.map((t) => `\`${t}\``).join(", ")}`);
    }
    if (visibleHot.length > 0) {
      topLines.push("### Hot");
      for (const e of visibleHot) {
        const rel = e.path.replace(/^wiki\//, "").replace(/\.md$/, "");
        const pinTag = e.pinned ? " [pinned]" : "";
        topLines.push(`- [${e.kind}]${pinTag} ${formatCompactWikiLink(rel, e.title)}`);
      }
    }
    if (coldOrMoreEntries.length > 0) {
      topLines.push("### Cold / More");
      for (const e of coldOrMoreEntries) {
        const rel = e.path.replace(/^wiki\//, "").replace(/\.md$/, "");
        const pinTag = e.pinned ? " [pinned]" : "";
        topLines.push(`- [${e.kind}]${pinTag} ${formatCompactWikiLink(rel, e.title)}`);
      }
    }
  }

  const finalTopLines = capLinesToTokens(
    topLines,
    diskIndexCapTokens,
    (omitted) =>
      `…（另有 ${omitted} 行超出 ${diskIndexCapTokens} tokens 总目录上限，请用 \`zhi_search\` 或 \`grep\` 查阅 \`~/.zhi/wiki/spaces/\`）`,
  );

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
      body: finalTopLines.join("\n"),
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
  section?: string | undefined;
  onDemand?: boolean | undefined;
  entities?: string[] | undefined;
  supersedes?: string[] | undefined;
  pinned?: boolean | undefined;
  ttlDays?: number | null | undefined;
  taskState?: TaskState | undefined;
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
    params.kind === "profile" ||
    params.kind === "preference" ||
    params.kind === "interest" ||
    params.kind === "principle" ||
    params.kind === "active" ||
    params.kind === "daily";

  let docId = generateUlid(now.getTime());
  let doc: ZhiDocument;

  const config = await store.getConfig();
  const inferredTaskState: TaskState | undefined =
    params.taskState ??
    (params.kind === "active"
      ? "ongoing"
      : params.kind === "task"
        ? "completed"
        : undefined);

  if (isAppendableFile && existingSnap) {
    const existing = parseMarkdownDocument(existingSnap.content);
    docId = existing.frontmatter.id;
    const stamp = nowIso.slice(0, 10);
    const isProfileFile =
      params.kind === "profile" ||
      params.kind === "preference" ||
      params.kind === "interest" ||
      params.kind === "principle";

    let updatedBody: string;
    if (isProfileFile) {
      const defaultSection =
        params.kind === "preference" || params.kind === "principle"
          ? "表达与格式"
          : "身份与角色";
      const inserted = upsertEntryIntoProfileSection(existing.body, {
        section: params.section,
        defaultSection,
        title: params.title,
        content: params.content,
        dateStr: stamp,
        sources: [`raw:${raw.rawId}`],
        onDemand: params.onDemand,
      });
      updatedBody = inserted.body;
    } else {
      const addition = `\n## ${params.title} (${stamp})\n\n${params.content.trim()}\n<!-- source: raw:${raw.rawId} -->`;
      updatedBody = `${existing.body.trimEnd()}\n${addition}`;
    }

    doc = {
      frontmatter: {
        ...existing.frontmatter,
        ...(inferredTaskState ? { task_state: inferredTaskState } : {}),
        sources: Array.from(new Set([...existing.frontmatter.sources, ...sources])),
        entities: Array.from(
          new Set([...existing.frontmatter.entities, ...(params.entities ?? [])]),
        ),
        updated_at: nowIso,
      },
      body: updatedBody,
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
            : params.kind === "active" && config.lifecycle.active_auto_retire
              ? config.budgets.active_default_ttl_days
              : null,
        ...(inferredTaskState ? { task_state: inferredTaskState } : {}),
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

export interface RestoreResult {
  found: boolean;
  restored: boolean;
  path?: string | undefined;
  id?: string | undefined;
  previousStatus?: string | undefined;
}

/**
 * Reversibly restore an archived (retired or superseded) document back to active status.
 */
export async function restoreItem(
  store: ZhiStore,
  index: ZhiIndex | null,
  idOrUriOrPath: string,
  options?: {
    embedder?: EmbeddingProvider | undefined;
    now?: Date | undefined;
  },
): Promise<RestoreResult> {
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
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

      const previousStatus = doc.frontmatter.status;
      if (previousStatus === "active") {
        return {
          found: true,
          restored: false,
          path: file.path,
          id: doc.frontmatter.id,
          previousStatus,
        };
      }

      const restoredDoc: ZhiDocument = {
        frontmatter: {
          ...doc.frontmatter,
          status: "active",
          superseded_by: null,
          updated_at: nowIso,
        },
        body: doc.body,
      };
      await store.storage.write(
        file.path,
        serializeMarkdownDocument(restoredDoc),
        snap.etag,
      );
      if (index) {
        await index.upsertFile(store, file.path, options?.embedder);
      }
      if (file.path.startsWith("wiki/")) {
        await refreshWikiIndexes(store, index, now);
      }
      await appendWikiLog(
        store,
        "restore",
        [`Restored ${file.path} (${previousStatus} -> active, id=${doc.frontmatter.id})`],
        nowIso,
      );
      await recordAudit(store, {
        action: "restore",
        summary: `restored ${file.path} from ${previousStatus}`,
        refs: [doc.frontmatter.id],
        timestamp: nowIso,
      });
      return {
        found: true,
        restored: true,
        path: file.path,
        id: doc.frontmatter.id,
        previousStatus,
      };
    }
  }

  return { found: false, restored: false };
}

export interface CompactDocumentResult {
  found: boolean;
  path?: string | undefined;
  id?: string | undefined;
  archiveRawId?: string | undefined;
  archiveRawPath?: string | undefined;
  previousTokens: number;
  compactedTokens: number;
  outcome?: "written" | "conflict_preserved" | undefined;
  conflictPath?: string | undefined;
}

/**
 * Compact/rewrite an oversized document while ALWAYS archiving the full pre-compaction
 * original text into immutable raw/YYYY/MM/<id>.raw.md and linking it in frontmatter.sources.
 */
export async function compactDocumentWithArchive(
  store: ZhiStore,
  index: ZhiIndex | null,
  idOrUriOrPath: string,
  compactedBody: string,
  options?: {
    author?: "human" | "ai" | undefined;
    embedder?: EmbeddingProvider | undefined;
    now?: Date | undefined;
  },
): Promise<CompactDocumentResult> {
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const config = await store.getConfig();
  const encoding = config.budgets.token_encoding ?? "o200k_base";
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

      const previousTokens = countTokens(doc.body, encoding);
      const cleanCompacted = compactedBody.trim();
      const compactedTokens = countTokens(cleanCompacted, encoding);

      // Step 1: Always archive the complete pre-compaction version in raw/YYYY/MM/
      const archiveRawId = generateUlid(now.getTime());
      const yyyy = nowIso.slice(0, 4);
      const mm = nowIso.slice(5, 7);
      const archiveRawPath = `raw/${yyyy}/${mm}/${archiveRawId}.raw.md`;
      const titleLine =
        doc.body
          .split("\n")
          .find((l) => l.trim().startsWith("# "))
          ?.trim()
          .slice(2)
          .trim() ?? path.basename(file.path, ".md");
      await store.storage.write(
        archiveRawPath,
        serializeRawDocument({
          frontmatter: {
            id: archiveRawId,
            uri: `zhi://raw/${archiveRawId}`,
            scope: doc.frontmatter.scope,
            kind: "raw",
            source_channel: "compaction-archive",
            source_ref: `${doc.frontmatter.uri}#pre-compact-${nowIso.slice(0, 10)}`,
            title: `Pre-compaction snapshot: ${titleLine}`,
            content_hash: hashBody(snap.content),
            attachment: null,
            ingested_at: nowIso,
          },
          body: doc.body,
        }),
        null,
      );
      if (index) {
        await index.upsertFile(store, archiveRawPath, options?.embedder);
      }

      // Step 2: Write compacted document referencing the immutable snapshot in sources
      const updatedDoc: ZhiDocument = {
        frontmatter: {
          ...doc.frontmatter,
          sources: Array.from(
            new Set([...doc.frontmatter.sources, `raw:${archiveRawId}`]),
          ),
          updated_at: nowIso,
        },
        body: cleanCompacted,
      };

      let outcome: "written" | "conflict_preserved" = "written";
      let conflictPath: string | undefined;
      if (options?.author === "ai") {
        const res = await writeDocumentAsAi(store.storage, file.path, updatedDoc, now);
        outcome = res.outcome;
        if (res.outcome === "conflict_preserved") {
          conflictPath = res.conflictPath;
        }
      } else {
        await writeDocumentAsHuman(store.storage, file.path, updatedDoc, snap.etag);
      }

      if (outcome === "written" && index) {
        await index.upsertFile(store, file.path, options?.embedder);
      }
      await appendWikiLog(
        store,
        "compact",
        [
          `Compacted ${file.path} (${previousTokens} -> ${compactedTokens} tokens; original preserved at raw:${archiveRawId})`,
        ],
        nowIso,
      );
      await recordAudit(store, {
        action: "compact",
        summary: `compacted ${file.path} (${previousTokens} -> ${compactedTokens}t, archive=raw:${archiveRawId})`,
        refs: [doc.frontmatter.id, `raw:${archiveRawId}`],
        timestamp: nowIso,
      });

      return {
        found: true,
        path: file.path,
        id: doc.frontmatter.id,
        archiveRawId,
        archiveRawPath,
        previousTokens,
        compactedTokens,
        outcome,
        conflictPath,
      };
    }
  }

  return { found: false, previousTokens: 0, compactedTokens: 0 };
}

export type ProfilePatchOp = "add" | "reinforce" | "update" | "conflict";

export interface ExtractedProposal {
  title: string;
  content: string;
  scope: ScopeRef;
  kind: Exclude<DocumentKind, "raw" | "index">;
  entities?: string[];
  supersedes?: string[];
  sources: string[];
  ttl_days?: number | null;
  update_target_id?: string | null;
  section?: string | null;
  profile_op?: ProfilePatchOp | null;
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
  remainingInboxCount?: number | undefined;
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

const CONSOLIDATE_INGEST_SYSTEM_PROMPT = `You are Zhi's LLM-Wiki curation engine for user-ingested documents and articles.
Given curated raw sources (each with a raw:<id> identifier), extract durable, structured wiki knowledge plus a brief summary.

Rules:
1. Reject generic world knowledge, temporary noise, unconfirmed guesses, or unexecuted proposals.
2. Every extracted item MUST include at least one valid "raw:<id>" from the provided input in "sources". Never invent sources.
3. Choose the right kind:
   - "concept" / "decision" / "playbook": durable curated wiki knowledge (concepts explain what; decisions explain why; playbooks explain how-to / pitfalls)
   - "preference": durable cross-project personal collaboration habits, thinking/judgment rules, expression/format rules, or boundaries (scope: "personal")
   - "profile": durable user identity, role, long-term focus/goals, recurring tools/methods/environment (not limited to software engineering), or personal background (scope: "personal"; only when clearly stated; avoid bare ages that go stale — prefer birth year or as-of date)
   - "active": ONLY genuinely unfinished multi-session workstreams, pending verifications, or active blockers that must carry over across sessions (set ttl_days: null unless the user specified a deadline; do NOT use for finished tasks or casual one-off ideas)
   - "task": completed key task retrospective, findings, or conclusions
4. For "profile" / "preference" items (open-ended H2 sections — reuse existing sections or create a natural custom H2 heading when none fit; append "（on-demand）" for sensitive/low-frequency personal background):
   - Always check the provided existing profile/preferences summary first.
   - Set "profile_op": "reinforce" if it confirms an already-active entry (never duplicate it), "add" for a new fact/rule, "update" if it proposes changing an existing confirmed value, or "conflict" if it contradicts an existing rule.
   - Prefer crisp single-line final values/rules ("触发条件 → 执行规则") without duplicating the title as an H1 heading inside "content". Never write derivation prose, inference steps, or confirmation quotes in parentheses (e.g. write "1987", NOT "约 1987（由…推算；用户确认是对的）"); provenance belongs solely in metadata comments/sources. Only append brief "（待确认）" while unconfirmed, and remove it once confirmed.
5. Prefer updating an existing active wiki page instead of creating duplicate fragments: if an item expands an existing page listed in the active wiki catalog, set "update_target_id" to that page's ID; otherwise set "update_target_id": null.
6. If a new decision or fact contradicts an existing active item ID provided in context, put the old ID in "supersedes" (and set "update_target_id": null).

Return strictly valid JSON: {"daily_summary": "...", "items": [{ "title", "content", "scope", "kind", "entities", "supersedes", "sources", "ttl_days", "update_target_id", "section", "profile_op" }]}.`;

const CONSOLIDATE_SESSION_SYSTEM_PROMPT = `You are Zhi's episodic memory consolidation engine for automatic daily agent sessions.
Given raw session transcripts (each with a raw:<id> identifier), distill ONLY durable personal preferences/principles, short-term active focus, and key task retrospectives (for A-tier startup context and B-tier pre-recall), plus a brief daily summary.

Rules:
1. Daily session history MUST NOT be written into the curated LLM-Wiki (wiki/). Do NOT output "concept", "decision", or "playbook", and ALWAYS set "update_target_id": null and "supersedes": [].
2. Reject generic world knowledge, temporary noise, unconfirmed guesses, or unexecuted proposals.
3. Every extracted item MUST include at least one valid "raw:<id>" from the provided input in "sources". Never invent sources.
4. Choose ONLY from these allowed kinds:
   - "preference": durable cross-project personal collaboration habits, thinking/judgment rules, expression/format rules, or boundaries (scope: "personal")
   - "profile": durable user identity, role, long-term focus/goals, recurring tools/methods/environment (not limited to software engineering), or personal background (scope: "personal"; only when clearly stated; avoid bare ages that go stale — prefer birth year or as-of date)
   - "active": ONLY genuinely unfinished multi-session workstreams, pending verifications, or active blockers that must carry over across sessions (set ttl_days: null unless the user specified a deadline; do NOT use for finished tasks or unconfirmed one-off ideas)
   - "task": completed key task retrospective, technical findings, or conclusions stored in working/tasks/ for B-tier pre-recall and C-tier search
5. For "profile" / "preference" items (open-ended H2 sections — reuse existing sections or create a natural custom H2 heading when none fit; append "（on-demand）" for sensitive/low-frequency personal background):
   - Always check the provided existing profile/preferences summary first.
   - Set "profile_op": "reinforce" if it confirms an already-active entry (never duplicate it), "add" for a new fact/rule, "update" if it proposes changing an existing confirmed value, or "conflict" if it contradicts an existing rule.
   - Prefer crisp single-line final values/rules ("触发条件 → 执行规则") without duplicating the title as an H1 heading inside "content". Never write derivation prose, inference steps, or confirmation quotes in parentheses (e.g. write "1987", NOT "约 1987（由…推算；用户确认是对的）"); provenance belongs solely in metadata comments/sources. Only append brief "（待确认）" while unconfirmed, and remove it once confirmed.

Return strictly valid JSON: {"daily_summary": "...", "items": [{ "title", "content", "scope", "kind", "entities", "supersedes", "sources", "ttl_days", "update_target_id", "section", "profile_op" }]}.`;

const WIKI_CURATED_KINDS = new Set<DocumentKind>([
  "concept",
  "decision",
  "playbook",
]);

function isWikiCurationBucket(harness: string): boolean {
  return harness.trim().toLowerCase() === "ingest";
}

interface ActiveSectionBlock {
  title: string;
  dateStr: string | null;
  pinned: boolean;
  block: string;
}

function parseActiveSections(body: string): {
  preamble: string;
  sections: ActiveSectionBlock[];
} {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const preambleLines: string[] = [];
  const rawSections: string[][] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (current) rawSections.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) rawSections.push(current);

  const sections: ActiveSectionBlock[] = rawSections.map((secLines) => {
    const heading = secLines[0]!.slice(3).trim();
    const dateMatch = /\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(heading);
    const dateStr = dateMatch ? dateMatch[1]! : null;
    const title = dateMatch ? heading.slice(0, dateMatch.index).trim() : heading;
    const block = secLines.join("\n").trim();
    const pinned = /\[pinned\]/i.test(heading) || /<!--\s*pinned\s*-->/i.test(block);
    return { title, dateStr, pinned, block };
  });

  return {
    preamble: preambleLines.join("\n").trimEnd(),
    sections,
  };
}

function serializeActiveSections(
  preamble: string,
  sections: ActiveSectionBlock[],
): string {
  const parts: string[] = [];
  if (preamble.trim()) parts.push(preamble.trimEnd());
  for (const s of sections) {
    if (s.block.trim()) parts.push(s.block.trim());
  }
  return parts.join("\n\n");
}

function normalizeActiveTitleKey(title: string): string {
  return title.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Append or refresh an ongoing workstream section in working/active.md without
 * overwriting unrelated sections or clobbering human-authored notes.
 */
async function upsertActiveFocusSection(
  store: ZhiStore,
  index: ZhiIndex | null,
  item: ExtractedProposal,
  verifiedSources: string[],
  now: Date,
  embedder?: EmbeddingProvider,
): Promise<{ path: string; outcome: "written" | "conflict_preserved"; conflictPath?: string }> {
  const nowIso = now.toISOString();
  const stamp = nowIso.slice(0, 10);
  const activePath = "working/active.md";
  const existingSnap = await store.storage.read(activePath);
  const newBlock = `## ${item.title.trim()} (${stamp})\n\n${item.content.trim()}\n<!-- source: ${verifiedSources.join(", ")} -->`;

  if (!existingSnap) {
    const newDoc: ZhiDocument = {
      frontmatter: {
        id: generateUlid(now.getTime()),
        uri: "zhi://personal/active",
        scope: "personal",
        kind: "active",
        status: "active",
        pinned: false,
        ttl_days: null,
        task_state: "ongoing",
        sources: verifiedSources,
        entities: item.entities ?? [],
        supersedes: [],
        superseded_by: null,
        created_at: nowIso,
        updated_at: nowIso,
        last_ai_hash: null,
      },
      body: `# Active Focus\n\n${newBlock}`,
    };
    const res = await writeDocumentAsAi(store.storage, activePath, newDoc, now);
    if (res.outcome === "written" && index) {
      await index.upsertFile(store, res.path, embedder);
    }
    return res.outcome === "written"
      ? { path: res.path, outcome: "written" }
      : { path: activePath, outcome: "conflict_preserved", conflictPath: res.conflictPath };
  }

  const existing = parseMarkdownDocument(existingSnap.content);
  const parsed = parseActiveSections(existing.body);
  const key = normalizeActiveTitleKey(item.title);
  const existingIdx = parsed.sections.findIndex(
    (s) => normalizeActiveTitleKey(s.title) === key,
  );

  if (existingIdx >= 0) {
    // Refresh matching active item's date stamp and latest progress in-place (keeps it alive!)
    parsed.sections[existingIdx] = {
      title: item.title.trim(),
      dateStr: stamp,
      pinned: parsed.sections[existingIdx]!.pinned,
      block: newBlock,
    };
  } else {
    parsed.sections.push({
      title: item.title.trim(),
      dateStr: stamp,
      pinned: false,
      block: newBlock,
    });
  }

  const updatedDoc: ZhiDocument = {
    frontmatter: {
      ...existing.frontmatter,
      status: "active",
      task_state: "ongoing",
      sources: Array.from(new Set([...existing.frontmatter.sources, ...verifiedSources])),
      entities: Array.from(
        new Set([...existing.frontmatter.entities, ...(item.entities ?? [])]),
      ),
      updated_at: nowIso,
    },
    body: serializeActiveSections(parsed.preamble || "# Active Focus", parsed.sections),
  };

  // Preserve human-edited ownership (last_ai_hash === null) while safely appending/updating the dated AI section
  if (existing.frontmatter.last_ai_hash === null) {
    await store.storage.write(
      activePath,
      serializeMarkdownDocument(updatedDoc),
      existingSnap.etag,
    );
    if (index) await index.upsertFile(store, activePath, embedder);
    return { path: activePath, outcome: "written" };
  }

  const res = await writeDocumentAsAi(store.storage, activePath, updatedDoc, now);
  if (res.outcome === "written") {
    if (index) await index.upsertFile(store, res.path, embedder);
    return { path: res.path, outcome: "written" };
  }
  return { path: activePath, outcome: "conflict_preserved", conflictPath: res.conflictPath };
}

/**
 * Move dated sections in working/active.md that have had zero updates for longer than
 * `staleDays` into soft-archived working/tasks/ records + immutable raw/ snapshots,
 * keeping working/active.md clean while ensuring archived items stay searchable & restorable.
 * Undated human notes and [pinned] sections are never touched.
 */
export async function archiveStaleActiveSections(
  store: ZhiStore,
  index: ZhiIndex | null,
  staleDays: number,
  now: Date = new Date(),
  embedder?: EmbeddingProvider,
): Promise<string[]> {
  if (staleDays <= 0) return [];
  const activePath = "working/active.md";
  const snap = await store.storage.read(activePath);
  if (!snap) return [];

  let doc: ZhiDocument;
  try {
    doc = parseMarkdownDocument(snap.content);
  } catch {
    return [];
  }

  const parsed = parseActiveSections(doc.body);
  if (parsed.sections.length === 0) return [];

  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const kept: ActiveSectionBlock[] = [];
  const stale: ActiveSectionBlock[] = [];

  for (const sec of parsed.sections) {
    if (!sec.dateStr || sec.pinned) {
      kept.push(sec);
      continue;
    }
    const secTs = Date.parse(`${sec.dateStr}T00:00:00.000Z`);
    if (Number.isNaN(secTs)) {
      kept.push(sec);
      continue;
    }
    const inactiveDays = (nowMs - secTs) / 86_400_000;
    if (inactiveDays > staleDays) {
      stale.push(sec);
    } else {
      kept.push(sec);
    }
  }

  if (stale.length === 0) return [];

  const archivedPaths: string[] = [];
  const yyyy = nowIso.slice(0, 4);
  const mm = nowIso.slice(5, 7);

  for (let i = 0; i < stale.length; i++) {
    const sec = stale[i]!;
    const rawId = generateUlid(nowMs + i);
    const rawPath = `raw/${yyyy}/${mm}/${rawId}.raw.md`;
    await store.storage.write(
      rawPath,
      serializeRawDocument({
        frontmatter: {
          id: rawId,
          uri: `zhi://raw/${rawId}`,
          scope: "personal",
          kind: "raw",
          source_channel: "active-stale-archive",
          source_ref: `zhi://personal/active#${slugify(sec.title)}`,
          title: `Stale active focus archived: ${sec.title}`,
          content_hash: hashBody(sec.block),
          attachment: null,
          ingested_at: nowIso,
        },
        body: sec.block,
      }),
      null,
    );
    if (index) await index.upsertFile(store, rawPath, embedder);

    // Extract any original raw:<id> references embedded in the section comment
    const existingRawRefs = Array.from(
      sec.block.matchAll(/raw:[0-9A-HJKMNP-TV-Z]{26}/g),
    ).map((m) => m[0]);
    const sources = Array.from(new Set([...existingRawRefs, `raw:${rawId}`]));

    const taskSlug = `active-archived-${slugify(sec.title)}`;
    const taskPath = `working/tasks/${taskSlug}.md`;
    const taskDoc: ZhiDocument = {
      frontmatter: {
        id: generateUlid(nowMs + 100 + i),
        uri: `zhi://working/tasks/${taskSlug}`,
        scope: "personal",
        kind: "task",
        status: "retired",
        pinned: false,
        ttl_days: null,
        task_state: "completed",
        supersedes: [],
        superseded_by: null,
        sources,
        entities: [],
        created_at: `${sec.dateStr}T00:00:00.000Z`,
        updated_at: nowIso,
        last_ai_hash: null,
      },
      body: `# ${sec.title} (Archived Inactive Active Focus)\n\n${sec.block}`,
    };
    await store.storage.write(taskPath, serializeMarkdownDocument(taskDoc));
    if (index) await index.upsertFile(store, taskPath, embedder);
    archivedPaths.push(taskPath);
  }

  const nextActive: ZhiDocument = {
    frontmatter: {
      ...doc.frontmatter,
      updated_at: nowIso,
    },
    body: serializeActiveSections(parsed.preamble || "# Active Focus", kept),
  };
  await store.storage.write(
    activePath,
    serializeMarkdownDocument(nextActive),
    snap.etag,
  );
  if (index) await index.upsertFile(store, activePath, embedder);

  return archivedPaths;
}

interface BucketMaterialized {
  inboxPaths: string[];
  archivedRawIds: string[];
  validRawSet: Set<string>;
  rawToSessionKey: Map<string, string>;
  rawSummariesForPrompt: string[];
}

const MAX_SESSION_PROMPT_CHARS = 40_000;
const MAX_INGEST_PROMPT_CHARS = 20_000;
const MAX_BATCH_PROMPT_CHARS = 60_000;

function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.3);
  const tail = maxChars - head - 40;
  return `${text.slice(0, head)}\n\n…[middle truncated for prompt budget]…\n\n${text.slice(-Math.max(tail, 1000))}`;
}

function estimateInboxPromptChars(parsed: ParsedInboxFile): number {
  let total = 0;
  if (parsed.ingestedRaws.length > 0) {
    total += parsed.ingestedRaws.length * 4000;
  }
  const visibleEvents = parsed.hookEvents.filter((e) => e.role !== "tool");
  if (visibleEvents.length > 0) {
    const rawLen = visibleEvents.reduce((sum, e) => sum + (e.text?.length ?? 0) + 40, 0);
    total += Math.min(rawLen, MAX_SESSION_PROMPT_CHARS);
  }
  return Math.max(total, 1);
}

function splitIntoPromptBatches(
  files: ParsedInboxFile[],
  maxBatchChars: number = MAX_BATCH_PROMPT_CHARS,
): ParsedInboxFile[][] {
  const sorted = [...files].sort(
    (a, b) => (a.oldestTimestampMs ?? 0) - (b.oldestTimestampMs ?? 0),
  );
  const batches: ParsedInboxFile[][] = [];
  let current: ParsedInboxFile[] = [];
  let currentChars = 0;

  for (const file of sorted) {
    const size = estimateInboxPromptChars(file);
    if (current.length > 0 && currentChars + size > maxBatchChars) {
      batches.push(current);
      current = [file];
      currentChars = size;
    } else {
      current.push(file);
      currentChars += size;
    }
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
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
        `[${rawKey}] scope=${ing.scope} title=${ing.title}\n${clipHeadTail(rawSnap?.content ?? "", MAX_INGEST_PROMPT_CHARS)}`,
      );
    }

    const visibleHookEvents = parsed.hookEvents.filter((e) => e.role !== "tool");
    if (visibleHookEvents.length > 0) {
      const scope = visibleHookEvents[0]!.scope;
      const harness = visibleHookEvents[0]!.harness ?? parsed.harness;
      const sessionId =
        visibleHookEvents[0]!.sessionId ?? path.basename(parsed.path);
      const transcript = visibleHookEvents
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
        `[${rawKey}] scope=${scope}\n${clipHeadTail(transcript, MAX_SESSION_PROMPT_CHARS)}`,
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

async function listActiveWikiCatalog(
  store: ZhiStore,
  limitPerSpace: number = 40,
): Promise<string[]> {
  const wikiFiles = await store.storage.list("wiki");
  const bySpace = new Map<string, string[]>();

  for (const file of wikiFiles) {
    if (
      !file.path.endsWith(".md") ||
      file.path === "wiki/index.md" ||
      file.path === "wiki/log.md" ||
      file.path === "wiki/_dashboard.md" ||
      file.path.endsWith("/_index.md")
    ) {
      continue;
    }
    const snap = await store.storage.read(file.path);
    if (!snap) continue;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.status !== "active") continue;
      const title =
        doc.body
          .split("\n")
          .find((l) => l.trim().startsWith("# "))
          ?.trim()
          .slice(2)
          .trim() ?? path.basename(file.path, ".md");
      const spaceKey = doc.frontmatter.scope;
      const list = bySpace.get(spaceKey) ?? [];
      if (list.length < limitPerSpace) {
        list.push(
          `- id=${doc.frontmatter.id} | kind=${doc.frontmatter.kind} | scope=${doc.frontmatter.scope} | title="${title}"`,
        );
        bySpace.set(spaceKey, list);
      }
    } catch {
      // Skip invalid files
    }
  }

  return Array.from(bySpace.values()).flat();
}

async function findWikiDocById(
  store: ZhiStore,
  targetId: string,
): Promise<{ path: string; doc: ZhiDocument } | null> {
  const cleanId = targetId.trim();
  if (!cleanId) return null;
  const wikiFiles = await store.storage.list("wiki");
  for (const file of wikiFiles) {
    if (
      !file.path.endsWith(".md") ||
      file.path === "wiki/log.md" ||
      file.path === "wiki/_dashboard.md"
    ) {
      continue;
    }
    const snap = await store.storage.read(file.path);
    if (!snap) continue;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.id === cleanId && doc.frontmatter.status === "active") {
        return { path: file.path, doc };
      }
    } catch {
      // Skip invalid files
    }
  }
  return null;
}

async function buildConsolidationUserPrompt(
  store: ZhiStore,
  rawSummariesForPrompt: string[],
  options?: { includeWikiCatalog?: boolean | undefined },
): Promise<{ userPrompt: string; existingCandidatesCount: number }> {
  const includeWikiCatalog = options?.includeWikiCatalog ?? false;
  const [config, existingCandidates, wikiCatalog, wikiEntries, profileSnap, prefSnap] =
    await Promise.all([
      store.getConfig(),
      loadProfileCandidates(store),
      includeWikiCatalog ? listActiveWikiCatalog(store) : Promise.resolve([]),
      store.storage.list("wiki/spaces"),
      store.storage.read("profile/profile.md"),
      store.storage.read("profile/preferences.md"),
    ]);

  const knownSpaces = new Set<string>();
  for (const s of config.spaces ?? []) {
    const clean = s.startsWith("space:") ? s : `space:${s}`;
    if (isValidScope(clean)) knownSpaces.add(clean);
  }
  for (const entry of wikiEntries) {
    const match = /^wiki\/spaces\/([^/]+)\//.exec(entry.path);
    if (match?.[1]) {
      const clean = `space:${match[1]}`;
      if (isValidScope(clean)) knownSpaces.add(clean);
    }
  }

  const blocks: string[] = [];
  if (knownSpaces.size > 0) {
    blocks.push(
      `Existing topic/project spaces (when a scope=personal session discusses one of these topics, assign the matching space:<slug> instead of inventing generic workspace/desktop spaces): ${Array.from(knownSpaces).sort().join(", ")}`,
    );
  }

  const profileBody = profileSnap
    ? (() => {
        try {
          return parseMarkdownDocument(profileSnap.content).body;
        } catch {
          return null;
        }
      })()
    : null;
  const prefBody = prefSnap
    ? (() => {
        try {
          return parseMarkdownDocument(prefSnap.content).body;
        } catch {
          return null;
        }
      })()
    : null;
  const existingProfileSummary = formatExistingProfileSummary(profileBody, prefBody);
  if (existingProfileSummary) {
    blocks.push(
      `Existing active profile & preferences (open-ended H2 sections; if a new observation matches an existing entry, emit profile_op="reinforce" instead of adding a duplicate; use profile_op="update" or "conflict" if changing/contradicting):\n${existingProfileSummary}`,
    );
  }

  if (existingCandidates.length > 0) {
    blocks.push(
      `Existing pending profile candidates (reuse exact title if a new observation matches one of these):\n${existingCandidates
        .map(
          (c) =>
            `- [${c.kind}] title="${c.title}" (count=${c.evidence_count}): ${c.statement}`,
        )
        .join("\n")}`,
    );
  }
  if (wikiCatalog.length > 0) {
    blocks.push(
      `Existing active wiki pages (prefer setting update_target_id to expand an existing page instead of creating a duplicate fragment):\n${wikiCatalog.join("\n")}`,
    );
  }

  const preamble = blocks.length > 0 ? `${blocks.join("\n\n")}\n\n---\n\n` : "";
  return {
    userPrompt: `${preamble}${rawSummariesForPrompt.join("\n\n---\n\n")}`,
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
    allowWikiWrites: boolean;
    embedder?: EmbeddingProvider | undefined;
    now: Date;
  },
): Promise<ApplyPayloadResult> {
  const now = context.now;
  const nowIso = now.toISOString();
  const config = await store.getConfig();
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

    // Structured profile/preference patch handling (reinforce / add / update / conflict)
    // Open-ended H2 sections; prevents duplicating already-active entries.
    if (
      item.kind === "preference" ||
      item.kind === "profile" ||
      item.kind === "interest" ||
      item.kind === "principle"
    ) {
      const target = targetPathForDoc(
        "personal",
        item.kind,
        slugify(item.title),
        nowIso,
      );
      const existingSnap = await store.storage.read(target.logicalPath);
      const existingDoc = existingSnap
        ? parseMarkdownDocument(existingSnap.content)
        : null;
      const requestedOp: ProfilePatchOp = item.profile_op ?? "add";
      const dateStr = nowIso.slice(0, 10);

      // update / conflict -> preserve human-confirmed profile text & write proposal to staging/conflicts/
      if (requestedOp === "update" || requestedOp === "conflict") {
        const conflictPath = `staging/conflicts/${existingDoc?.frontmatter.id ?? generateUlid(now.getTime())}-${dateStr}-${slugify(item.title)}.proposed.md`;
        const proposalBody = [
          `# Profile ${requestedOp === "conflict" ? "Conflict" : "Update"} Proposal: ${item.title}`,
          "",
          `- **target**: \`${target.logicalPath}\``,
          `- **section**: ${item.section?.trim() || "(auto)"}`,
          `- **op**: \`${requestedOp}\``,
          `- **sources**: ${verifiedSources.join(", ")}`,
          "",
          item.content.trim(),
        ].join("\n");
        await store.storage.write(conflictPath, `${proposalBody}\n`);
        conflictPaths.push(conflictPath);
        continue;
      }

      // Check existing active profile/preference entries to prevent duplicate candidates or re-appends
      const activeMatch = existingDoc
        ? findMatchingProfileEntry(existingDoc.body, item.title, item.content)
        : null;

      if (requestedOp === "reinforce" || activeMatch) {
        if (existingSnap && existingDoc && activeMatch) {
          const refreshedBody = reinforceProfileEntryLine(
            existingDoc.body,
            activeMatch.lineIndex,
            dateStr,
            verifiedSources,
          );
          if (refreshedBody !== existingDoc.body) {
            const refreshedDoc: ZhiDocument = {
              frontmatter: {
                ...existingDoc.frontmatter,
                sources: Array.from(
                  new Set([...existingDoc.frontmatter.sources, ...verifiedSources]),
                ),
                updated_at: nowIso,
              },
              body: refreshedBody,
            };
            if (existingDoc.frontmatter.last_ai_hash === null) {
              await store.storage.write(
                target.logicalPath,
                serializeMarkdownDocument(refreshedDoc),
                existingSnap.etag,
              );
              writtenPaths.push(target.logicalPath);
              if (index) await index.upsertFile(store, target.logicalPath, context.embedder);
            } else {
              const res = await writeDocumentAsAi(
                store.storage,
                target.logicalPath,
                refreshedDoc,
                now,
              );
              if (res.outcome === "written") {
                writtenPaths.push(res.path);
                if (index) await index.upsertFile(store, res.path, context.embedder);
              }
            }
          }
        }
        // If explicit reinforce found no active line to update, drop silently instead of queuing junk
        continue;
      }

      const sessionKey =
        context.rawToSessionKey.get(verifiedSources[0]!) ??
        `batch:${dateStr}`;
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
        if (existingSnap && existingDoc) {
          const defaultSection =
            item.kind === "preference" || item.kind === "principle"
              ? "表达与格式"
              : "身份与角色";
          const inserted = upsertEntryIntoProfileSection(existingDoc.body, {
            section: item.section ?? undefined,
            defaultSection,
            title: obs.candidate.title,
            content: obs.candidate.statement,
            dateStr,
            sources: obs.candidate.sources,
            autoPromoted: true,
          });
          const updatedProfile: ZhiDocument = {
            frontmatter: {
              ...existingDoc.frontmatter,
              sources: Array.from(
                new Set([
                  ...existingDoc.frontmatter.sources,
                  ...obs.candidate.sources,
                ]),
              ),
              updated_at: nowIso,
            },
            body: inserted.body,
          };

          // Strictly insert into target H2 section without altering existing human-edited lines
          // (preserves existing last_ai_hash ownership for any future rewrites).
          if (existingDoc.frontmatter.last_ai_hash === null) {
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
      continue;
    }

    if (wikiWriteCount >= MAX_WIKI_WRITES_PER_RUN) {
      continue;
    }

    // Programmatic dual-channel hard gate (Plan A): automatic session consolidation MUST NEVER
    // create, update, or supersede curated wiki/ pages. Any rogue concept/decision/playbook
    // emitted by an LLM on a session bucket is deterministically downgraded to working/tasks/
    // so it stays searchable in B-tier pre-recall and C-tier search without polluting wiki/.
    const effectiveKind: DocumentKind =
      !context.allowWikiWrites && WIKI_CURATED_KINDS.has(item.kind)
        ? "task"
        : item.kind;
    const effectiveUpdateTargetId = context.allowWikiWrites
      ? item.update_target_id
      : null;
    const effectiveSupersedes = context.allowWikiWrites
      ? (item.supersedes ?? [])
      : [];

    // Update-in-Place: expand existing active wiki page instead of spawning duplicate fragments (L3-004)
    if (effectiveUpdateTargetId && effectiveSupersedes.length === 0) {
      const existingHit = await findWikiDocById(store, effectiveUpdateTargetId);
      if (existingHit) {
        const mergedDoc: ZhiDocument = {
          frontmatter: {
            ...existingHit.doc.frontmatter,
            sources: Array.from(
              new Set([...existingHit.doc.frontmatter.sources, ...verifiedSources]),
            ),
            entities: Array.from(
              new Set([
                ...existingHit.doc.frontmatter.entities,
                ...(item.entities ?? []),
              ]),
            ),
            updated_at: nowIso,
          },
          body: `${existingHit.doc.body.trimEnd()}\n\n## Update (${nowIso.slice(0, 10)})\n\n${item.content.trim()}`,
        };
        try {
          const res = await writeDocumentAsAi(
            store.storage,
            existingHit.path,
            mergedDoc,
            now,
          );
          if (res.outcome === "written") {
            wikiWriteCount++;
            writtenPaths.push(res.path);
            if (index) {
              await index.upsertFile(store, res.path, context.embedder);
            }
          } else {
            conflictPaths.push(res.conflictPath);
          }
          continue;
        } catch {
          // Fall through to normal write on error
        }
      }
    }

    // Append/refresh into shared working/active.md instead of overwriting the whole file
    if (effectiveKind === "active") {
      try {
        const activeRes = await upsertActiveFocusSection(
          store,
          index,
          item,
          verifiedSources,
          now,
          context.embedder,
        );
        if (activeRes.outcome === "written") {
          wikiWriteCount++;
          writtenPaths.push(activeRes.path);
        } else if (activeRes.conflictPath) {
          conflictPaths.push(activeRes.conflictPath);
        }
      } catch {
        // Skip malformed active focus item without aborting batch
      }
      continue;
    }

    const safeScope = normalizeExtractedScope(item.scope, "personal");
    const slug = slugify(item.title);
    const target = targetPathForDoc(safeScope, effectiveKind, slug, nowIso);
    const newId = generateUlid(now.getTime());

    const doc: ZhiDocument = {
      frontmatter: {
        id: newId,
        uri: target.uri,
        scope: safeScope,
        kind: effectiveKind,
        status: "active",
        pinned: false,
        ttl_days: item.ttl_days ?? null,
        ...(effectiveKind === "task"
          ? { task_state: "completed" as const }
          : {}),
        supersedes: effectiveSupersedes,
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
        if (effectiveSupersedes.length > 0) {
          await markSuperseded(
            store,
            index,
            effectiveSupersedes,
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

  const allowWikiWrites = isWikiCurationBucket(targetHarness);
  const systemPrompt = allowWikiWrites
    ? CONSOLIDATE_INGEST_SYSTEM_PROMPT
    : CONSOLIDATE_SESSION_SYSTEM_PROMPT;
  const jsonSchema = allowWikiWrites
    ? CONSOLIDATION_JSON_SCHEMA
    : CONSOLIDATION_SESSION_JSON_SCHEMA;

  if (matched.length === 0) {
    return {
      harness: targetHarness,
      inboxFiles: [],
      remainingInboxCount: 0,
      rawIds: [],
      rawToSessionKey: {},
      existingCandidatesCount: 0,
      systemPrompt,
      userPrompt: "",
      jsonSchema,
      preparedAt: now.toISOString(),
    };
  }

  const batches = splitIntoPromptBatches(matched);
  const currentBatch = batches[0]!;
  const remainingInboxCount = matched.length - currentBatch.length;

  const materialized = await materializeInboxBucket(store, index, currentBatch, {
    embedder: options.embedder,
    now,
  });
  const { userPrompt, existingCandidatesCount } =
    await buildConsolidationUserPrompt(store, materialized.rawSummariesForPrompt, {
      includeWikiCatalog: allowWikiWrites,
    });

  const rawToSessionObj: Record<string, string> = {};
  for (const [k, v] of materialized.rawToSessionKey.entries()) {
    rawToSessionObj[k] = v;
  }

  const bundle: PreparedConsolidationBundle = {
    harness: targetHarness,
    inboxFiles: materialized.inboxPaths,
    remainingInboxCount,
    rawIds: materialized.archivedRawIds,
    rawToSessionKey: rawToSessionObj,
    existingCandidatesCount,
    systemPrompt,
    userPrompt,
    jsonSchema,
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
      allowWikiWrites: isWikiCurationBucket(targetHarness),
      embedder: options.embedder,
      now,
    });

    for (const filePath of manifest.inboxFiles) {
      await store.storage.delete(filePath);
    }
    await store.storage.delete(manifestPath);

    const archivedStaleActive = await archiveStaleActiveSections(
      store,
      index,
      config.lifecycle.active_stale_archive_days,
      now,
      options?.embedder,
    );

    if (applied.writtenPaths.some((p) => p.startsWith("wiki/"))) {
      await refreshWikiIndexes(store, index, now);
    }
    await generateDashboard(store, index, now);

    await appendWikiLog(
      store,
      `consolidate:in-host:${targetHarness}`,
      [
        `Applied in-host consolidation for ${targetHarness}: ${manifest.inboxFiles.length} inbox file(s), ${manifest.rawIds.length} raw source(s).`,
        ...applied.writtenPaths.map((p) => `Updated ${p}`),
        ...applied.autoPromotedPreferences.map((t) => `Auto-promoted preference: ${t}`),
        ...applied.conflictPaths.map((p) => `Conflict preserved -> ${p}`),
        ...archivedStaleActive.map((p) => `Archived stale active section -> ${p}`),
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
      summary: `mode=in-host written=${applied.writtenPaths.length} promoted=${applied.autoPromotedPreferences.length} conflicts=${applied.conflictPaths.length} archived_stale=${archivedStaleActive.length}`,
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
      retiredExpired: archivedStaleActive,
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

      if (resolution.mode === "llm") {
        const allowWikiWrites = isWikiCurationBucket(bucketHarness);
        const bucketSystemPrompt = allowWikiWrites
          ? CONSOLIDATE_INGEST_SYSTEM_PROMPT
          : CONSOLIDATE_SESSION_SYSTEM_PROMPT;
        const batches = splitIntoPromptBatches(bucketFiles);
        let bucketSucceededAny = false;
        try {
          for (const batch of batches) {
            const materialized = await materializeInboxBucket(store, index, batch, {
              embedder: options?.embedder,
              now,
            });
            if (materialized.rawSummariesForPrompt.length === 0) {
              for (const filePath of materialized.inboxPaths) {
                await store.storage.delete(filePath);
              }
              processedInboxFiles += batch.length;
              bucketSucceededAny = true;
              continue;
            }
            const { userPrompt } = await buildConsolidationUserPrompt(
              store,
              materialized.rawSummariesForPrompt,
              { includeWikiCatalog: allowWikiWrites },
            );
            const payload =
              await resolution.client.completeJson<ConsolidationExtractionPayload>(
                bucketSystemPrompt,
                userPrompt,
              );
            const applied = await applyExtractedPayload(store, index, payload, {
              validRawSet: materialized.validRawSet,
              rawToSessionKey: materialized.rawToSessionKey,
              promoteCount: config.loop.preference_auto_promote_count,
              allowWikiWrites,
              embedder: options?.embedder,
              now,
            });

            archivedRawIds.push(...materialized.archivedRawIds);
            writtenPaths.push(...applied.writtenPaths);
            conflictPaths.push(...applied.conflictPaths);
            autoPromotedPreferences.push(...applied.autoPromotedPreferences);
            candidateRecorded += applied.candidateRecorded;
            rejectedUnprovenanced += applied.rejectedUnprovenanced;
            processedInboxFiles += batch.length;
            bucketSucceededAny = true;

            // Delete ONLY this batch's inbox files after successful extraction
            for (const filePath of materialized.inboxPaths) {
              await store.storage.delete(filePath);
            }
          }
          if (bucketSucceededAny) {
            processedHarnesses.push(bucketHarness);
          }
        } catch (err) {
          // Isolate failure to this harness bucket: preserve remaining batches' inbox files for retry
          if (bucketSucceededAny) {
            processedHarnesses.push(bucketHarness);
          }
          failedHarnesses[bucketHarness] = (err as Error).message;
        }
        continue;
      }

      // No LLM mode: archive raw transcripts/vectors and clear non-ingest hook files
      const materialized = await materializeInboxBucket(store, index, bucketFiles, {
        embedder: options?.embedder,
        now,
      });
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

    // State-driven soft-archival sweep (reversible via zhi restore & searchable via include_history):
    // - Ongoing active items (kind="active" or task_state="ongoing") NEVER auto-retire by age/count
    //   when config.lifecycle.active_auto_retire is false.
    // - Historical working/daily > daily_archive_days soft-archives to status="retired".
    // - Completed working/tasks > completed_task_archive_days (by last activity/recall) soft-archives.
    // - Weekly orphan cold wiki pages > wiki_orphan_archive_days soft-archive.
    const retiredExpired: string[] = [];
    const telemetryMap = index ? index.getAllTelemetry() : new Map();
    const coldRetireDays = config.lifecycle.wiki_orphan_archive_days ?? config.loop.cold_retire_days;
    const dailyArchiveDays = config.lifecycle.daily_archive_days;
    const completedTaskArchiveDays = config.lifecycle.completed_task_archive_days;
    const activeAutoRetire = config.lifecycle.active_auto_retire === true;

    for (const prefix of ["working", "wiki"] as const) {
      const files = await store.storage.list(prefix);
      for (const file of files) {
        if (
          !file.path.endsWith(".md") ||
          file.path === "wiki/log.md" ||
          file.path === "wiki/_dashboard.md" ||
          file.path === "wiki/index.md" ||
          file.path.endsWith("/_index.md")
        ) {
          continue;
        }
        const snap = await store.storage.read(file.path);
        if (!snap) continue;
        let doc: ZhiDocument;
        try {
          doc = parseMarkdownDocument(snap.content);
        } catch {
          continue;
        }
        if (doc.frontmatter.status !== "active" || doc.frontmatter.pinned) {
          continue;
        }

        const isOngoingActive =
          doc.frontmatter.kind === "active" ||
          doc.frontmatter.task_state === "ongoing";

        if (isOngoingActive && !activeAutoRetire) {
          // Hard invariant: ongoing active items are NEVER auto-retired by age or count
          continue;
        }

        const updatedTs = Date.parse(doc.frontmatter.updated_at);
        const tel = telemetryMap.get(doc.frontmatter.id);
        const recalledTs = tel?.lastRecalledAt
          ? Date.parse(tel.lastRecalledAt)
          : Number.NaN;
        const lastActivityTs = Number.isNaN(recalledTs)
          ? updatedTs
          : Math.max(updatedTs, recalledTs);
        const ageDays = (now.getTime() - updatedTs) / 86_400_000;
        const inactiveDays = (now.getTime() - lastActivityTs) / 86_400_000;

        let shouldRetire = false;
        if (doc.frontmatter.ttl_days !== null) {
          if (ageDays > doc.frontmatter.ttl_days) {
            shouldRetire = true;
          }
        } else if (doc.frontmatter.kind === "daily" && dailyArchiveDays > 0) {
          if (ageDays > dailyArchiveDays) {
            shouldRetire = true;
          }
        } else if (
          doc.frontmatter.kind === "task" &&
          doc.frontmatter.task_state !== "ongoing" &&
          completedTaskArchiveDays > 0
        ) {
          if (inactiveDays > completedTaskArchiveDays) {
            shouldRetire = true;
          }
        } else if (
          mode === "weekly" &&
          prefix === "wiki" &&
          doc.frontmatter.kind !== "index"
        ) {
          if (inactiveDays > coldRetireDays) {
            const hasIncoming = index
              ? index.hasActiveIncomingWikilinks(
                  doc.frontmatter.id,
                  file.path,
                  doc.frontmatter.uri,
                )
              : false;
            if (!hasIncoming) {
              shouldRetire = true;
            }
          }
        }

        if (shouldRetire) {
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

    // Prune stale inactive dated sections (> active_stale_archive_days) out of working/active.md
    // into soft-archived working/tasks/ + raw/ snapshots (searchable via --history & restorable)
    const archivedStaleActive = await archiveStaleActiveSections(
      store,
      index,
      config.lifecycle.active_stale_archive_days,
      now,
      options?.embedder,
    );
    retiredExpired.push(...archivedStaleActive);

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

    if (
      writtenPaths.some((p) => p.startsWith("wiki/")) ||
      retiredExpired.some((p) => p.startsWith("wiki/"))
    ) {
      await refreshWikiIndexes(store, index, now);
    }
    await generateDashboard(store, index, now);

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
    | "superseded_missing_pointer"
    | "duplicate_candidate";
  path: string;
  detail: string;
}

export interface LintReport {
  ok: boolean;
  issues: LintIssue[];
}

export interface DashboardReport {
  path: string;
  conflictsCount: number;
  duplicatePairsCount: number;
  compactionCandidatesCount: number;
  recentCount: number;
  topRecalledCount: number;
  upcomingRetireCount: number;
}

/**
 * Generate a derived, Obsidian-friendly pure Markdown dashboard at wiki/_dashboard.md (L3-004).
 */
export async function generateDashboard(
  store: ZhiStore,
  index: ZhiIndex | null,
  now: Date = new Date(),
): Promise<DashboardReport> {
  const config = await store.getConfig();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const hotWindowDays = config.loop.hot_window_days;
  const coldRetireDays = config.loop.cold_retire_days;
  const telemetryMap = index ? index.getAllTelemetry() : new Map();

  const [conflicts, inboxEntries, candidates, lint, wikiFiles, taskFiles] =
    await Promise.all([
      store.storage.list("staging/conflicts"),
      store.storage.list("staging/inbox"),
      loadProfileCandidates(store),
      lintStore(store, now, index),
      store.storage.list("wiki"),
      store.storage.list("working/tasks"),
    ]);

  const pendingInboxItems: Array<{
    path: string;
    harness: string;
    scope: string;
    turns: number;
    date: string;
    userPreview: string;
    assistantPreview: string;
  }> = [];

  for (const entry of inboxEntries) {
    if (!entry.path.endsWith(".jsonl")) continue;
    const parsed = await parseInboxFile(store, entry.path);
    if (!parsed) continue;
    const dateStr =
      parsed.oldestTimestampMs !== null
        ? new Date(parsed.oldestTimestampMs).toISOString().slice(0, 10)
        : nowIso.slice(0, 10);
    if (parsed.ingestedRaws.length > 0) {
      const titles = parsed.ingestedRaws
        .map((r) => r.title || r.rawId)
        .join(" / ");
      pendingInboxItems.push({
        path: entry.path,
        harness: parsed.harness,
        scope: parsed.ingestedRaws[0]!.scope,
        turns: parsed.ingestedRaws.length,
        date: dateStr,
        userPreview: titles.slice(0, 160),
        assistantPreview: "",
      });
    } else if (parsed.hookEvents.length > 0) {
      const visible = parsed.hookEvents.filter((e) => e.role !== "tool");
      const lastEventText = visible[visible.length - 1]?.text ?? parsed.hookEvents[0]?.text ?? "";
      const splitMatch = /^User:\s*([\s\S]*?)(?:\n\nAssistant:\s*([\s\S]*))?$/.exec(
        lastEventText.trim(),
      );
      const rawUser = (splitMatch ? splitMatch[1] : lastEventText) ?? "";
      const rawAssistant = (splitMatch ? splitMatch[2] : "") ?? "";
      const cleanUser = rawUser.replace(/\s+/g, " ").trim();
      const cleanAssistant = rawAssistant.replace(/\s+/g, " ").trim();
      pendingInboxItems.push({
        path: entry.path,
        harness: parsed.harness,
        scope: parsed.hookEvents[0]!.scope,
        turns: visible.length || parsed.hookEvents.length,
        date: dateStr,
        userPreview:
          cleanUser.length > 100 ? `${cleanUser.slice(0, 100)}…` : cleanUser || "(empty)",
        assistantPreview:
          cleanAssistant.length > 180
            ? `${cleanAssistant.slice(0, 180)}…`
            : cleanAssistant,
      });
    }
  }
  pendingInboxItems.sort((a, b) => a.date.localeCompare(b.date) || a.harness.localeCompare(b.harness));

  const recentTasks: Array<{
    path: string;
    title: string;
    scope: string;
    updatedAt: string;
    excerpt: string;
  }> = [];
  for (const tf of taskFiles) {
    if (!tf.path.endsWith(".md")) continue;
    const snap = await store.storage.read(tf.path);
    if (!snap) continue;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.status !== "active") continue;
      const updatedTs = Date.parse(doc.frontmatter.updated_at);
      if (!Number.isNaN(updatedTs) && nowMs - updatedTs <= 14 * 86_400_000) {
        const bodyLines = doc.body.split("\n");
        const title =
          bodyLines
            .find((l) => l.trim().startsWith("# "))
            ?.trim()
            .slice(2)
            .trim() ?? path.basename(tf.path, ".md");
        const bodyText = bodyLines
          .filter((l) => !l.trim().startsWith("# "))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        recentTasks.push({
          path: tf.path,
          title,
          scope: doc.frontmatter.scope,
          updatedAt: doc.frontmatter.updated_at,
          excerpt: bodyText.length > 140 ? `${bodyText.slice(0, 140)}…` : bodyText,
        });
      }
    } catch {
      // Skip invalid task files
    }
  }
  recentTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const duplicates = index
    ? index.findDuplicateCandidates({ minSimilarity: 0.88, limit: 15 })
    : [];
  const topRecalled = index ? index.getTopRecalled(10) : [];

  const recentDocs: Array<{ path: string; title: string; kind: string; updatedAt: string }> = [];
  const upcomingRetire: Array<{ path: string; title: string; inactiveDays: number }> = [];
  const compactionCandidates: Array<{ path: string; title: string; tokens: number; updates: number; reason: string }> = [];
  const spaceStats = new Map<string, { total: number; hot: number }>();
  const encoding = config.budgets.token_encoding ?? "o200k_base";
  const profileWarnTokens = config.lifecycle.compaction_triggers.profile_warn_tokens ?? 400;
  const prefWarnTokens = config.lifecycle.compaction_triggers.preferences_warn_tokens;
  const wikiWarnTokens = config.lifecycle.compaction_triggers.wiki_page_warn_tokens;
  const wikiWarnUpdates = config.lifecycle.compaction_triggers.wiki_page_warn_updates;

  // Check if profile/profile.md exceeds compaction warning threshold
  const profileSnap = await store.storage.read("profile/profile.md");
  if (profileSnap) {
    try {
      const profileDoc = parseMarkdownDocument(profileSnap.content);
      const profileTokens = countTokens(profileDoc.body, encoding);
      if (profileTokens > profileWarnTokens) {
        compactionCandidates.push({
          path: "profile/profile.md",
          title: "User Profile",
          tokens: profileTokens,
          updates: 0,
          reason: `超出常驻画像告警阈值 (${profileTokens} > ${profileWarnTokens} ${encoding} tokens)，建议精简或将低频背景标为（on-demand）（压缩前自动备份原文到 raw/）`,
        });
      }
    } catch {
      // Skip invalid profile file
    }
  }

  // Check if profile/preferences.md exceeds compaction warning threshold
  const prefSnap = await store.storage.read("profile/preferences.md");
  if (prefSnap) {
    try {
      const prefDoc = parseMarkdownDocument(prefSnap.content);
      const prefTokens = countTokens(prefDoc.body, encoding);
      if (prefTokens > prefWarnTokens) {
        compactionCandidates.push({
          path: "profile/preferences.md",
          title: "Preferences",
          tokens: prefTokens,
          updates: 0,
          reason: `超出常驻偏好告警阈值 (${prefTokens} > ${prefWarnTokens} ${encoding} tokens)，建议精简或拆分条件偏好（压缩前自动备份原文到 raw/）`,
        });
      }
    } catch {
      // Skip invalid preferences file
    }
  }

  for (const file of wikiFiles) {
    if (
      !file.path.endsWith(".md") ||
      file.path === "wiki/index.md" ||
      file.path === "wiki/log.md" ||
      file.path === "wiki/_dashboard.md" ||
      file.path.endsWith("/_index.md")
    ) {
      continue;
    }
    const snap = await store.storage.read(file.path);
    if (!snap) continue;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.status !== "active") continue;
      const title =
        doc.body
          .split("\n")
          .find((l) => l.trim().startsWith("# "))
          ?.trim()
          .slice(2)
          .trim() ?? path.basename(file.path, ".md");
      const tel = telemetryMap.get(doc.frontmatter.id);
      const hot = isDocumentHot({
        pinned: doc.frontmatter.pinned,
        createdAt: doc.frontmatter.created_at,
        updatedAt: doc.frontmatter.updated_at,
        lastRecalledAt: tel?.lastRecalledAt ?? null,
        hotWindowDays,
        nowMs,
      });

      const space = spaceSlugFromScope(doc.frontmatter.scope);
      const st = spaceStats.get(space) ?? { total: 0, hot: 0 };
      st.total++;
      if (hot) st.hot++;
      spaceStats.set(space, st);

      const pageTokens = countTokens(doc.body, encoding);
      const updateMatches = doc.body.match(/^## Update \(/gm);
      const updateCount = updateMatches ? updateMatches.length : 0;
      if (pageTokens > wikiWarnTokens || updateCount >= wikiWarnUpdates) {
        compactionCandidates.push({
          path: file.path,
          title,
          tokens: pageTokens,
          updates: updateCount,
          reason: `${pageTokens} tokens / ${updateCount} 次追加更新，建议重压缩整理（原文自动归档至 raw/）`,
        });
      }

      const updatedTs = Date.parse(doc.frontmatter.updated_at);
      if (!Number.isNaN(updatedTs) && nowMs - updatedTs <= 7 * 86_400_000) {
        recentDocs.push({
          path: file.path,
          title,
          kind: doc.frontmatter.kind,
          updatedAt: doc.frontmatter.updated_at,
        });
      }

      if (!doc.frontmatter.pinned && doc.frontmatter.ttl_days === null) {
        const recalledTs = tel?.lastRecalledAt
          ? Date.parse(tel.lastRecalledAt)
          : Number.NaN;
        const lastActivityTs = Number.isNaN(recalledTs)
          ? updatedTs
          : Math.max(updatedTs, recalledTs);
        const inactiveDays = Math.floor((nowMs - lastActivityTs) / 86_400_000);
        if (inactiveDays >= coldRetireDays - 14) {
          const hasIncoming = index
            ? index.hasActiveIncomingWikilinks(
                doc.frontmatter.id,
                file.path,
                doc.frontmatter.uri,
              )
            : false;
          if (!hasIncoming) {
            upcomingRetire.push({ path: file.path, title, inactiveDays });
          }
        }
      }
    } catch {
      // Skip invalid files
    }
  }

  recentDocs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  upcomingRetire.sort((a, b) => b.inactiveDays - a.inactiveDays);

  const wikiLinkFor = (docPath: string, title: string): string => {
    const rel = docPath.replace(/^wiki\//, "").replace(/\.md$/, "");
    return `[[${rel}|${title}]]`;
  };

  const brokenLinks = lint.issues.filter((i) => i.code === "broken_wikilink");
  const lines: string[] = [
    "# Zhi Knowledge Dashboard",
    "",
    `> 自动派生视图 · 更新时间：${nowIso} · 热集窗口：${hotWindowDays} 天 · 孤立冷页软退休：${coldRetireDays} 天`,
    "",
    "## 1. 待关注（红灯项）",
    "",
  ];

  if (conflicts.length === 0) {
    lines.push("- **人工编辑冲突**：0");
  } else {
    lines.push(`- **人工编辑冲突（${conflicts.length}）**：`);
    for (const c of conflicts.slice(0, 10)) {
      lines.push(`  - \`${c.path}\``);
    }
  }

  if (pendingInboxItems.length === 0) {
    lines.push("- **待沉淀队列**：0");
  } else {
    lines.push(`- **待沉淀队列（${pendingInboxItems.length}）**：`);
    for (const item of pendingInboxItems.slice(0, 15)) {
      lines.push(
        `  - \`${item.path}\` [${item.harness}] (${item.scope}, ${item.turns} 条, ${item.date})`,
      );
      lines.push(`    - 提问：${item.userPreview}`);
      if (item.assistantPreview) {
        lines.push(`    - 结论摘录：${item.assistantPreview}`);
      }
    }
  }

  if (candidates.length === 0) {
    lines.push("- **待晋升偏好候选**：0");
  } else {
    lines.push(`- **待晋升偏好候选（${candidates.length}）**：`);
    for (const c of candidates.slice(0, 10)) {
      lines.push(
        `  - [${c.kind}] ${c.title} (已观察 ${c.evidence_count} 次): ${c.statement.slice(0, 90)}`,
      );
    }
  }

  if (duplicates.length === 0) {
    lines.push("- **疑似重复碎片对（cosine ≥ 0.88）**：0");
  } else {
    lines.push(`- **疑似重复碎片对（${duplicates.length}）**：`);
    for (const pair of duplicates) {
      lines.push(
        `  - (${pair.similarity}) ${wikiLinkFor(pair.docA.path, pair.docA.title)} ↔ ${wikiLinkFor(pair.docB.path, pair.docB.title)}`,
      );
    }
  }

  if (compactionCandidates.length > 0) {
    lines.push(`- **待重压缩精简项（${compactionCandidates.length}）**：`);
    for (const c of compactionCandidates.slice(0, 10)) {
      lines.push(`  - \`${c.path}\` (${c.title}): ${c.reason}`);
    }
  }

  if (brokenLinks.length > 0) {
    lines.push(`- **断链警告（${brokenLinks.length}）**：`);
    for (const b of brokenLinks.slice(0, 10)) {
      lines.push(`  - \`${b.path}\`: ${b.detail}`);
    }
  }

  lines.push("", "## 2. 最近 14 天日常任务记录（可按需升格进 Wiki）", "");
  if (recentTasks.length === 0) {
    lines.push("- 暂无");
  } else {
    for (const t of recentTasks.slice(0, 10)) {
      lines.push(`- [task] \`${t.path}\` — **${t.title}** (${t.scope}, ${t.updatedAt.slice(0, 10)})`);
      if (t.excerpt) {
        lines.push(`  - 摘要：${t.excerpt}`);
      }
    }
  }

  lines.push("", "## 3. 最近 7 天 Wiki 新增与更新", "");
  if (recentDocs.length === 0) {
    lines.push("- 暂无");
  } else {
    for (const d of recentDocs.slice(0, 15)) {
      lines.push(
        `- [${d.kind}] ${wikiLinkFor(d.path, d.title)} (${d.updatedAt.slice(0, 10)})`,
      );
    }
  }

  lines.push("", "## 4. 高频核心资产（Top Recalled）", "");
  if (topRecalled.length === 0) {
    lines.push("- 暂无召回记录（使用 `zhi_search` / `zhi_read` 后自动累积）");
  } else {
    for (const item of topRecalled) {
      const ref = item.path.startsWith("wiki/")
        ? wikiLinkFor(item.path, item.title)
        : `\`${item.path}\` (${item.title})`;
      lines.push(
        `- [${item.kind}] ${ref} — 召回 ${item.recallCount} 次（最近：${item.lastRecalledAt?.slice(0, 10) ?? "-"}）`,
      );
    }
  }

  lines.push("", "## 5. 即将软退休的孤立冷页（未来 14 天内）", "");
  if (upcomingRetire.length === 0) {
    lines.push("- 暂无");
  } else {
    for (const u of upcomingRetire.slice(0, 15)) {
      lines.push(
        `- ${wikiLinkFor(u.path, u.title)}（已静默 ${u.inactiveDays} 天；如需长期保留请设 \`pinned: true\`）`,
      );
    }
  }

  lines.push("", "## 6. 空间分布（热 / 全部活跃）", "");
  if (spaceStats.size === 0) {
    lines.push("- 暂无活跃 Wiki 页面");
  } else {
    for (const [space, st] of Array.from(spaceStats.entries()).sort()) {
      const link = `[[spaces/${space}/_index|${space}]]`;
      lines.push(`- ${link}：${st.hot} 热 / ${st.total} 活跃`);
    }
  }

  const dashboardPath = "wiki/_dashboard.md";
  await store.storage.write(dashboardPath, `${lines.join("\n")}\n`);

  return {
    path: dashboardPath,
    conflictsCount: conflicts.length,
    duplicatePairsCount: duplicates.length,
    compactionCandidatesCount: compactionCandidates.length,
    recentCount: recentDocs.length,
    topRecalledCount: topRecalled.length,
    upcomingRetireCount: upcomingRetire.length,
  };
}

export async function lintStore(
  store: ZhiStore,
  now: Date = new Date(),
  index?: ZhiIndex | null,
): Promise<LintReport> {
  const config = await store.getConfig();
  const issues: LintIssue[] = [];
  const allPaths = new Set<string>();
  const allDocs: Array<{ path: string; doc: ZhiDocument }> = [];

  for (const prefix of ["profile", "working", "wiki"] as const) {
    const files = await store.storage.list(prefix);
    for (const file of files) {
      if (
        !file.path.endsWith(".md") ||
        file.path === "wiki/log.md" ||
        file.path === "wiki/_dashboard.md"
      ) {
        continue;
      }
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

    // 3. Check expired TTL not yet retired (skip ongoing active items when active_auto_retire=false)
    const isOngoing = fm.kind === "active" || fm.task_state === "ongoing";
    if (
      fm.status === "active" &&
      !fm.pinned &&
      fm.ttl_days !== null &&
      !(isOngoing && !config.lifecycle.active_auto_retire)
    ) {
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

  // 6. High-similarity duplicate fragment candidates (L3-004)
  if (index) {
    const dups = index.findDuplicateCandidates({ minSimilarity: 0.88, limit: 20 });
    for (const pair of dups) {
      issues.push({
        severity: "warn",
        code: "duplicate_candidate",
        path: pair.docA.path,
        detail: `High similarity (${pair.similarity}) with ${pair.docB.path} ("${pair.docB.title}"); consider merging via /zhi-review`,
      });
    }
  }

  return {
    ok: issues.every((i) => i.severity !== "error"),
    issues,
  };
}
