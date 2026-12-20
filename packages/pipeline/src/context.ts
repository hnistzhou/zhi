import {
  type ScopeRef,
  type ZhiStore,
  parseMarkdownDocument,
} from "@zhi/core";
import type { EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";
import { DEFAULT_HARNESS_RUNNERS } from "./host-runner.ts";
import { countPendingInboxByHarness } from "./operations.ts";

export interface StartupContextOptions {
  currentSpace?: ScopeRef | undefined;
  harness?: string | undefined;
  maxTokens?: number | undefined;
  now?: Date | undefined;
}

export interface StartupContextResult {
  text: string;
  estimatedTokens: number;
  maxTokens: number;
  includedPaths: string[];
  truncated: boolean;
  pendingConsolidationCount?: number | undefined;
}

/**
 * Conservative token estimator (~2.5 chars/token for mixed Chinese & English).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 2.5);
}

function cleanBody(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function hasSubstantiveContent(cleaned: string): boolean {
  const withoutHeadings = cleaned
    .split("\n")
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith("#"))
    .join("\n")
    .trim();
  return withoutHeadings.length > 0;
}

function spaceSlug(scope?: ScopeRef): string | null {
  if (!scope || !scope.startsWith("space:")) return null;
  return scope.slice("space:".length).split("/")[0] ?? null;
}

function formatDayOffset(now: Date, offsetDays: number): string {
  const d = new Date(now.getTime() + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/**
 * Assemble a tightly budgeted startup context block (Constitution Rule 9).
 * Priority order:
 *   1. profile/preferences.md & profile/principles.md
 *   2. working/active.md (only if active and within TTL)
 *   3. working/daily/ today + yesterday compact summaries
 *   4. wiki/spaces/<slug>/_index.md navigation map
 */
export async function assembleStartupContext(
  store: ZhiStore,
  options: StartupContextOptions = {},
): Promise<StartupContextResult> {
  const now = options.now ?? new Date();
  const config = await store.getConfig();
  const maxTokens = Math.max(
    100,
    options.maxTokens ?? config.budgets.startup_inject_tokens,
  );
  const maxChars = Math.floor(maxTokens * 2.5);

  const header =
    "[zhi context — reference only; current code, primary files, and explicit user instructions always take precedence]\n";
  let assembled = header;
  const includedPaths: string[] = [];
  let truncated = false;

  const tryAppendSection = (logicalPath: string, title: string, content: string): boolean => {
    const cleaned = cleanBody(content);
    if (!hasSubstantiveContent(cleaned)) return false;

    const section = `\n### ${title} (${logicalPath})\n${cleaned}\n`;
    if (assembled.length + section.length <= maxChars) {
      assembled += section;
      includedPaths.push(logicalPath);
      return true;
    }

    const remaining = maxChars - assembled.length;
    if (remaining > 80) {
      assembled += `${section.slice(0, remaining - 24).trimEnd()}\n…[budget truncated]\n`;
      includedPaths.push(logicalPath);
    }
    truncated = true;
    return false;
  };

  const readActiveDoc = async (logicalPath: string): Promise<string | null> => {
    const snap = await store.storage.read(logicalPath);
    if (!snap) return null;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.status !== "active") return null;
      if (!doc.frontmatter.pinned && doc.frontmatter.ttl_days !== null) {
        const ageDays =
          (now.getTime() - Date.parse(doc.frontmatter.updated_at)) / 86_400_000;
        if (ageDays > doc.frontmatter.ttl_days) return null;
      }
      return doc.body;
    } catch {
      return null;
    }
  };

  // 1. Slow-changing core profile
  const prefBody = await readActiveDoc("profile/preferences.md");
  if (prefBody && !truncated) {
    tryAppendSection("profile/preferences.md", "Preferences", prefBody);
  }
  const prinBody = await readActiveDoc("profile/principles.md");
  if (prinBody && !truncated) {
    tryAppendSection("profile/principles.md", "Principles", prinBody);
  }

  // 2. Fast-changing active focus (TTL-filtered)
  const activeBody = await readActiveDoc("working/active.md");
  if (activeBody && !truncated) {
    tryAppendSection("working/active.md", "Active Focus", activeBody);
  }

  // 3. Today & yesterday daily summaries (first ~8 lines each)
  for (const offset of [0, -1]) {
    if (truncated) break;
    const day = formatDayOffset(now, offset);
    const dailyPath = `working/daily/${day}.md`;
    const dailyBody = await readActiveDoc(dailyPath);
    if (dailyBody) {
      const short = cleanBody(dailyBody).split("\n").slice(0, 8).join("\n");
      tryAppendSection(dailyPath, `Daily (${day})`, short);
    }
  }

  // 4. Current space wiki index map (navigation pointer only)
  const slug = spaceSlug(options.currentSpace);
  if (slug && !truncated) {
    const idxPath = `wiki/spaces/${slug}/_index.md`;
    const idxBody = await readActiveDoc(idxPath);
    if (idxBody) {
      tryAppendSection(idxPath, `Wiki Map (${slug})`, idxBody);
    }
  }

  // 5. Pending in-host consolidation reminder (Spec 02 §2.1 & §4.1)
  // - For in-host harnesses (e.g. antigravity), remind whenever >= 1 unconsolidated session exists.
  // - For headless harnesses (e.g. dsh/codex), remind only if pending inbox files are > 24h old
  //   (indicating the unattended runner failed or lacks credentials).
  let pendingConsolidationCount = 0;
  if (options.harness) {
    const harnessKey = options.harness.trim().toLowerCase();
    const pendingMap = await countPendingInboxByHarness(store);
    const pending = pendingMap[harnessKey];
    if (pending && pending.count > 0) {
      const llmCfg = config.models.consolidate ?? config.models.extract;
      const runnerMap: Record<string, string> = {
        ...DEFAULT_HARNESS_RUNNERS,
        ...(llmCfg?.harness_runners ?? {}),
      };
      const isInHost =
        llmCfg?.provider === "host" &&
        (!runnerMap[harnessKey] || runnerMap[harnessKey] === "in-host");
      const ageMs =
        pending.oldestTimestampMs !== null
          ? now.getTime() - pending.oldestTimestampMs
          : 0;
      const isStaleBacklog = ageMs >= 24 * 60 * 60 * 1000;

      if (isInHost || isStaleBacklog) {
        pendingConsolidationCount = pending.count;
        const noticeBody = `You have ${pending.count} unconsolidated ${harnessKey} session(s) pending. At the start of your reply, briefly remind the user (1 sentence) that they can run /zhi-review to digest and review them in this session or set a recurring task in ${harnessKey}. When the user asks to digest/consolidate, call \`zhi_status\` with \`action="consolidate_prepare"\` and \`harness="${harnessKey}"\`, extract strictly valid JSON matching \`jsonSchema\` using only real \`raw:<id>\` sources, then call \`zhi_status\` with \`action="consolidate_apply"\`, \`harness="${harnessKey}"\`, and \`payload_json\`.`;
        if (!truncated) {
          tryAppendSection(
            `staging/inbox#${harnessKey}`,
            "Pending Consolidation",
            noticeBody,
          );
        } else {
          // Ensure short notice fits even if earlier sections filled the budget
          assembled += `\n### Pending Consolidation\n${noticeBody}\n`;
          includedPaths.push(`staging/inbox#${harnessKey}`);
        }
      }
    }
  }

  if (includedPaths.length === 0) {
    return {
      text: "",
      estimatedTokens: 0,
      maxTokens,
      includedPaths: [],
      truncated: false,
      pendingConsolidationCount,
    };
  }

  return {
    text: assembled.trimEnd(),
    estimatedTokens: estimateTokens(assembled),
    maxTokens,
    includedPaths,
    truncated,
    pendingConsolidationCount,
  };
}

export interface FirstTurnPreRecallOptions {
  query: string;
  currentSpace?: ScopeRef | undefined;
  excludeIds?: string[] | undefined;
  minScore?: number | undefined;
  maxTokens?: number | undefined;
  topK?: number | undefined;
  now?: Date | undefined;
}

export interface FirstTurnPreRecallResult {
  text: string;
  hitIds: string[];
  estimatedTokens: number;
}

/**
 * B-tier silent first-turn pre-recall (Spec 02 §2.1):
 * Runs one fast hybrid search on the user's opening prompt and returns up to 3
 * high-confidence compact cards (<= maxTokens) without consuming an agent tool call.
 */
export async function assembleFirstTurnPreRecall(
  store: ZhiStore,
  index: ZhiIndex,
  options: FirstTurnPreRecallOptions,
  embedder?: EmbeddingProvider,
): Promise<FirstTurnPreRecallResult> {
  const query = options.query.trim();
  if (!query) {
    return { text: "", hitIds: [], estimatedTokens: 0 };
  }

  const config = await store.getConfig();
  if (!config.loop.first_turn_prerecall) {
    return { text: "", hitIds: [], estimatedTokens: 0 };
  }

  const minScore = options.minScore ?? config.loop.prerecall_min_score;
  const maxTokens = Math.max(
    100,
    options.maxTokens ?? config.loop.prerecall_max_tokens,
  );
  const maxChars = Math.floor(maxTokens * 2.5);
  const topK = Math.max(1, Math.min(5, options.topK ?? 3));
  const exclude = new Set(options.excludeIds ?? []);

  const searchRes = await index.search(
    {
      query,
      currentSpace: options.currentSpace,
      topK: topK + exclude.size + 6,
      includeHistory: false,
      includeRaw: false,
      hotOnly: true,
      hotWindowDays: config.loop.hot_window_days,
      minVectorSimilarity: 0.52,
      nowMs: options.now?.getTime(),
    },
    embedder,
  );

  // Exclude kinds already injected by A-tier startup context (preferences/principles/active/daily/index)
  const A_TIER_KINDS = new Set([
    "index",
    "preference",
    "principle",
    "active",
    "daily",
    "raw",
  ]);

  const selected = searchRes.hits
    .filter(
      (h) =>
        !A_TIER_KINDS.has(h.kind) &&
        !exclude.has(h.id) &&
        h.score >= minScore &&
        (h.matchedVia.includes("bm25") || (h.vectorScore ?? 0) >= 0.52),
    )
    .slice(0, topK);

  if (selected.length === 0) {
    return { text: "", hitIds: [], estimatedTokens: 0 };
  }

  const header =
    "[zhi pre-recall — high-confidence context for this task; call zhi_read(id) only if full details are needed]\n";
  let text = header;
  const hitIds: string[] = [];

  for (const hit of selected) {
    const line = `- [${hit.kind}] ${hit.title} (${hit.id}): ${hit.snippet}\n`;
    if (text.length + line.length > maxChars) break;
    text += line;
    hitIds.push(hit.id);
  }

  if (hitIds.length === 0) {
    return { text: "", hitIds: [], estimatedTokens: 0 };
  }

  return {
    text: text.trimEnd(),
    hitIds,
    estimatedTokens: estimateTokens(text),
  };
}
