import {
  type ScopeRef,
  type ZhiStore,
  parseMarkdownDocument,
} from "@zhi/core";

export interface StartupContextOptions {
  currentSpace?: ScopeRef | undefined;
  maxTokens?: number | undefined;
  now?: Date | undefined;
}

export interface StartupContextResult {
  text: string;
  estimatedTokens: number;
  maxTokens: number;
  includedPaths: string[];
  truncated: boolean;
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

  if (includedPaths.length === 0) {
    return {
      text: "",
      estimatedTokens: 0,
      maxTokens,
      includedPaths: [],
      truncated: false,
    };
  }

  return {
    text: assembled.trimEnd(),
    estimatedTokens: estimateTokens(assembled),
    maxTokens,
    includedPaths,
    truncated,
  };
}
