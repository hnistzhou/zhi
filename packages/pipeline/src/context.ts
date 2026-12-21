import {
  type ScopeRef,
  type TokenEncoding,
  type ZhiStore,
  countTokens,
  parseMarkdownDocument,
  truncateToTokenBudget,
} from "@zhi/core";
import type { EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";
import { DEFAULT_HARNESS_RUNNERS } from "./host-runner.ts";
import { countPendingInboxByHarness } from "./operations.ts";
import { filterProfileSectionsForStartup } from "./profile.ts";

export interface StartupContextOptions {
  currentSpace?: ScopeRef | undefined;
  harness?: string | undefined;
  maxTokens?: number | undefined;
  now?: Date | undefined;
}

export interface StartupSectionStat {
  bucket: "profile" | "active" | "daily" | "space_index" | "notice";
  path: string;
  tokens: number;
  budgetTokens: number;
  truncated: boolean;
  omittedTokens: number;
}

export interface StartupContextResult {
  text: string;
  estimatedTokens: number;
  maxTokens: number;
  encoding: TokenEncoding;
  includedPaths: string[];
  truncated: boolean;
  truncatedSections: string[];
  sectionStats: StartupSectionStat[];
  pendingConsolidationCount?: number | undefined;
}

/**
 * Exact BPE token counter (delegates to @zhi/core gpt-tokenizer).
 */
export function estimateTokens(
  text: string,
  encoding: TokenEncoding = "o200k_base",
): number {
  return countTokens(text, encoding);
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
 * Split a Markdown document body into logical `## ` sections (preserving any leading intro).
 */
function splitH2Sections(cleaned: string): { intro: string; sections: string[] } {
  const lines = cleaned.split("\n");
  const introLines: string[] = [];
  const sections: string[] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (current) sections.push(current.join("\n").trim());
      current = [line];
    } else if (current) {
      current.push(line);
    } else if (!line.startsWith("# ")) {
      introLines.push(line);
    }
  }
  if (current) sections.push(current.join("\n").trim());
  return {
    intro: introLines.join("\n").trim(),
    sections: sections.filter((s) => s.length > 0),
  };
}

/**
 * Render a daily summary file prioritizing the LATEST updates first so afternoon/evening
 * work is never silently dropped by top-down slicing.
 */
function formatTailFirstDaily(
  cleaned: string,
  budgetTokens: number,
  dailyPath: string,
  encoding: TokenEncoding,
): { text: string; truncated: boolean; omittedTokens: number } {
  const { intro, sections } = splitH2Sections(cleaned);
  const blocks: string[] = [];
  if (sections.length > 0) {
    // Most recent updates first
    for (let i = sections.length - 1; i >= 0; i--) {
      blocks.push(sections[i]!);
    }
    if (intro) blocks.push(intro);
  } else {
    blocks.push(cleaned);
  }

  const totalTokens = countTokens(blocks.join("\n\n"), encoding);
  if (totalTokens <= budgetTokens) {
    return { text: blocks.join("\n\n"), truncated: false, omittedTokens: 0 };
  }

  const kept: string[] = [];
  let used = 0;
  let omittedBlocks = 0;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const blockTokens = countTokens(block, encoding);
    const reserveForNotice = i < blocks.length - 1 ? 26 : 0;
    if (used + blockTokens + reserveForNotice <= budgetTokens) {
      kept.push(block);
      used += blockTokens;
    } else if (kept.length === 0) {
      const sliceBudget = Math.max(20, budgetTokens - 26);
      const cut = truncateToTokenBudget(block, sliceBudget, encoding);
      if (cut.text) {
        kept.push(cut.text);
        used += cut.tokens;
      }
      omittedBlocks = blocks.length - 1;
      break;
    } else {
      omittedBlocks = blocks.length - i;
      break;
    }
  }

  const notice =
    omittedBlocks > 0
      ? `…[truncated: omitted ${omittedBlocks} earlier daily block(s) (~${Math.max(1, totalTokens - used)} tokens); call zhi_read("${dailyPath}") to expand]`
      : `…[truncated: omitted ~${Math.max(1, totalTokens - used)} tokens; call zhi_read("${dailyPath}") to expand]`;
  return {
    text: `${kept.join("\n\n")}\n${notice}`.trim(),
    truncated: true,
    omittedTokens: Math.max(0, totalTokens - used),
  };
}

/**
 * Render ongoing active items with newest-first folding (never dropping active items from storage;
 * only folding overflow items with an explicit count and retrieval instruction).
 */
function formatFoldedActive(
  cleaned: string,
  budgetTokens: number,
  encoding: TokenEncoding,
): { text: string; truncated: boolean; omittedTokens: number } {
  const { intro, sections } = splitH2Sections(cleaned);
  if (sections.length === 0) {
    const total = countTokens(cleaned, encoding);
    if (total <= budgetTokens) {
      return { text: cleaned, truncated: false, omittedTokens: 0 };
    }
    const notice = `…[truncated: omitted ~${Math.max(1, total - budgetTokens)} tokens; call zhi_read("working/active.md") to expand]`;
    const noticeTokens = countTokens(notice, encoding);
    const cut = truncateToTokenBudget(
      cleaned,
      Math.max(16, budgetTokens - noticeTokens),
      encoding,
    );
    return {
      text: `${cut.text}\n${notice}`.trim(),
      truncated: true,
      omittedTokens: cut.omittedTokens,
    };
  }

  // Show newest active items first (sections appended later appear first in A-tier)
  const ordered = [...sections].reverse();
  const fullText = intro ? `${ordered.join("\n\n")}\n\n${intro}` : ordered.join("\n\n");
  const totalTokens = countTokens(fullText, encoding);
  if (totalTokens <= budgetTokens) {
    return { text: fullText, truncated: false, omittedTokens: 0 };
  }

  const kept: string[] = [];
  let used = 0;
  let foldedCount = 0;

  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i]!;
    const itemTokens = countTokens(item, encoding);
    const reserve = 32;
    if (used + itemTokens + reserve <= budgetTokens) {
      kept.push(item);
      used += itemTokens;
    } else if (kept.length === 0) {
      const cut = truncateToTokenBudget(
        item,
        Math.max(20, budgetTokens - reserve),
        encoding,
      );
      if (cut.text) {
        kept.push(cut.text);
        used += cut.tokens;
      }
      foldedCount = ordered.length - 1;
      break;
    } else {
      foldedCount = ordered.length - i;
      break;
    }
  }

  const notice =
    foldedCount > 0
      ? `…[folded: ${foldedCount} more ongoing active item(s) (~${Math.max(1, totalTokens - used)} tokens); call zhi_read("working/active.md") or zhi_search(query="active", kind="active") to expand]`
      : `…[truncated: omitted ~${Math.max(1, totalTokens - used)} tokens; call zhi_read("working/active.md") to expand]`;

  return {
    text: `${kept.join("\n\n")}\n${notice}`.trim(),
    truncated: true,
    omittedTokens: Math.max(0, totalTokens - used),
  };
}

interface ParsedSpaceCatalog {
  space: string;
  totalPages: number;
  hotCount: number;
  hotTitles: string[];
  coldTopics: string[];
}

function extractLinkShortTitle(bulletLine: string): string | null {
  const wikiMatch = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(bulletLine);
  if (wikiMatch) {
    const rawTarget = wikiMatch[1]!.trim();
    const alias = wikiMatch[2]?.trim();
    if (alias) return alias;
    const base = rawTarget.split("/").pop() ?? rawTarget;
    return base.replace(/\.md$/i, "").trim();
  }
  const stripped = bulletLine
    .replace(/^- (?:\[[^\]]+\]\s*)+/, "")
    .trim();
  return stripped || null;
}

function extractBacktickTags(line: string): string[] {
  const tags: string[] = [];
  for (const m of line.matchAll(/`([^`]+)`/g)) {
    const t = m[1]?.trim();
    if (t) tags.push(t);
  }
  return tags;
}

function normalizeTopicKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function parseRootWikiIndexCatalog(body: string): ParsedSpaceCatalog[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const spaces: ParsedSpaceCatalog[] = [];
  let cur: ParsedSpaceCatalog | null = null;
  let subMode: "none" | "hot" | "cold" = "none";
  let extraTags: string[] = [];

  const finalizeCur = () => {
    if (!cur) return;
    // Merge cold page titles + extra tags (deduplicated by normalized phrase & excluding hot titles)
    const hotKeys = cur.hotTitles.map(normalizeTopicKey);
    const seenKeys: string[] = [...hotKeys];
    const mergedCold: string[] = [];
    for (const candidate of [...cur.coldTopics, ...extraTags]) {
      const k = normalizeTopicKey(candidate);
      if (!k) continue;
      if (seenKeys.some((s) => s === k || s.includes(k) || k.includes(s))) continue;
      seenKeys.push(k);
      mergedCold.push(candidate);
    }
    cur.coldTopics = mergedCold;
    if (cur.totalPages === 0) {
      cur.totalPages = cur.hotTitles.length + cur.coldTopics.length;
    }
    if (cur.hotCount === 0) {
      cur.hotCount = cur.hotTitles.length;
    }
    spaces.push(cur);
    cur = null;
    extraTags = [];
    subMode = "none";
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const spaceHdr = /^##\s+Space:\s+([a-z0-9._-]+)(?:\s*\((\d+)\s+pages?,\s*(\d+)\s+hot\))?/i.exec(
      line,
    );
    if (spaceHdr) {
      finalizeCur();
      cur = {
        space: spaceHdr[1]!.toLowerCase(),
        totalPages: spaceHdr[2] ? Number(spaceHdr[2]) : 0,
        hotCount: spaceHdr[3] ? Number(spaceHdr[3]) : 0,
        hotTitles: [],
        coldTopics: [],
      };
      continue;
    }
    if (line.startsWith("## ")) {
      finalizeCur();
      continue;
    }
    if (!cur) continue;

    if (/^###\s+Hot/i.test(line)) {
      subMode = "hot";
      continue;
    }
    if (/^###\s+Cold/i.test(line)) {
      subMode = "cold";
      continue;
    }
    if (line.startsWith("- **tags**:")) {
      extraTags.push(...extractBacktickTags(line));
      continue;
    }
    if (line.startsWith("- [")) {
      const title = extractLinkShortTitle(line);
      if (!title) continue;
      if (subMode === "cold") {
        cur.coldTopics.push(title);
      } else {
        cur.hotTitles.push(title);
      }
    }
  }
  finalizeCur();
  return spaces;
}

function parseSingleSpaceIndexCatalog(space: string, body: string): ParsedSpaceCatalog | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const hotTitles: string[] = [];
  const coldTopics: string[] = [];
  const extraTags: string[] = [];
  let totalPages = 0;
  let hotCount = 0;
  let subMode: "hot" | "cold" = "hot";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const statsMatch = /\*\*stats\*\*:\s*(\d+)\s+pages?\s*\((\d+)\s+hot/i.exec(line);
    if (statsMatch) {
      totalPages = Number(statsMatch[1]);
      hotCount = Number(statsMatch[2]);
      continue;
    }
    if (/^##\s+Hot/i.test(line)) {
      subMode = "hot";
      continue;
    }
    if (/^##\s+Cold/i.test(line)) {
      subMode = "cold";
      continue;
    }
    if (line.includes("**tags")) {
      extraTags.push(...extractBacktickTags(line));
      continue;
    }
    if (line.startsWith("- [") || line.startsWith("- [[")) {
      const title = extractLinkShortTitle(line);
      if (!title) continue;
      if (subMode === "cold") coldTopics.push(title);
      else hotTitles.push(title);
    }
  }

  if (hotTitles.length === 0 && coldTopics.length === 0 && extraTags.length === 0) {
    return null;
  }
  const hotKeys = hotTitles.map(normalizeTopicKey);
  const seenKeys: string[] = [...hotKeys];
  const mergedCold: string[] = [];
  for (const c of [...coldTopics, ...extraTags]) {
    const k = normalizeTopicKey(c);
    if (!k) continue;
    if (seenKeys.some((s) => s === k || s.includes(k) || k.includes(s))) continue;
    seenKeys.push(k);
    mergedCold.push(c);
  }
  return {
    space,
    totalPages: totalPages || hotTitles.length + mergedCold.length,
    hotCount: hotCount || hotTitles.length,
    hotTitles,
    coldTopics: mergedCold,
  };
}

/**
 * Render the high-density A-tier Wiki Routing Card (strictly <= budgetTokens real BPE tokens).
 * - Places retrieval guidance at top (prefer zhi_search / zhi_read(section) / grep&glob instead of full loads).
 * - Guarantees every space (up to 10) gets a fair floor so cold docs and smaller spaces never starve.
 * - Dynamically fills remaining budget with additional hot titles & cold topic anchors.
 */
function buildWikiRoutingCard(
  catalogs: ParsedSpaceCatalog[],
  currentSlug: string | null,
  budgetTokens: number,
  encoding: TokenEncoding,
): { text: string; truncated: boolean; omittedTokens: number } {
  const ordered = [...catalogs].sort((a, b) => {
    const aCur = currentSlug !== null && a.space === currentSlug;
    const bCur = currentSlug !== null && b.space === currentSlug;
    if (aCur !== bCur) return aCur ? -1 : 1;
    if (b.hotCount !== a.hotCount) return b.hotCount - a.hotCount;
    if (b.totalPages !== a.totalPages) return b.totalPages - a.totalPages;
    return a.space.localeCompare(b.space);
  });

  const maxSpaces = 10;
  const shown = ordered.slice(0, maxSpaces);
  const omittedSpaces = ordered.length - shown.length;

  const routeGuide =
    'Route: prefer `zhi_search(query, scope?)` (semantic + filters retired/raw) or `zhi_read("wiki/index.md", section="<space>")` for full catalog (up to 10k). If this host can read `~/.zhi/wiki`, use `grep`/`glob` on paths/tags instead of loading full files.';

  // Track how many hot & cold items each space currently displays
  const state = shown.map((c) => ({
    cat: c,
    hotShown: 0,
    coldShown: 0,
  }));

  const renderCard = (): string => {
    const lines: string[] = [routeGuide, ""];
    for (const s of state) {
      const { cat, hotShown, coldShown } = s;
      const hotList = cat.hotTitles.slice(0, hotShown);
      const coldList = cat.coldTopics.slice(0, coldShown);
      const remHot = Math.max(0, cat.hotTitles.length - hotList.length);
      const remCold = Math.max(0, cat.coldTopics.length - coldList.length);
      const remTotal = remHot + remCold;

      lines.push(`- **space:${cat.space}** (${cat.totalPages}p, ${cat.hotCount} hot)`);
      if (hotList.length > 0) {
        lines.push(`  - Hot: ${hotList.join(" · ")}`);
      }
      if (coldList.length > 0) {
        const suffix =
          remTotal > 0
            ? ` · …(+${remTotal} more; grep \`~/.zhi/wiki/spaces/${cat.space}/_index.md\` or \`zhi_read("wiki/index.md", section="${cat.space}")\`)`
            : "";
        lines.push(`  - Cold/More: ${coldList.join(" · ")}${suffix}`);
      } else if (remTotal > 0) {
        lines.push(
          `  - …(+${remTotal} more; grep \`~/.zhi/wiki/spaces/${cat.space}/_index.md\` or \`zhi_read("wiki/index.md", section="${cat.space}")\`)`,
        );
      }
    }
    if (omittedSpaces > 0) {
      lines.push(
        "",
        `…[truncated: +${omittedSpaces} more space(s) in wiki/index.md; call zhi_read("wiki/index.md") or grep ~/.zhi/wiki/index.md]`,
      );
    }
    return lines.join("\n");
  };

  // Compute ideal full-coverage tokens (for omittedTokens telemetry)
  const fullStateText = (() => {
    for (const s of state) {
      s.hotShown = Math.min(5, s.cat.hotTitles.length);
      s.coldShown = s.cat.coldTopics.length;
    }
    return renderCard();
  })();
  const fullTokens = countTokens(fullStateText, encoding);
  if (fullTokens <= budgetTokens && omittedSpaces === 0) {
    return { text: fullStateText, truncated: false, omittedTokens: 0 };
  }

  // Elastic round-robin budget filling under strict real-token cap:
  // Phase 1: Floor hot (up to 3 per space), Phase 2: Floor cold (up to 6 per space),
  // Phase 3: Expand hot (up to 5 per space), Phase 4: Round-robin remaining cold topics.
  for (const s of state) {
    s.hotShown = 0;
    s.coldShown = 0;
  }

  const tryIncrement = (
    pick: (s: (typeof state)[number]) => boolean,
    apply: (s: (typeof state)[number]) => void,
    revert: (s: (typeof state)[number]) => void,
  ): void => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const s of state) {
        if (!pick(s)) continue;
        apply(s);
        if (countTokens(renderCard(), encoding) <= budgetTokens) {
          progressed = true;
        } else {
          revert(s);
        }
      }
    }
  };

  tryIncrement(
    (s) => s.hotShown < Math.min(3, s.cat.hotTitles.length),
    (s) => s.hotShown++,
    (s) => s.hotShown--,
  );
  tryIncrement(
    (s) => s.coldShown < Math.min(6, s.cat.coldTopics.length),
    (s) => s.coldShown++,
    (s) => s.coldShown--,
  );
  tryIncrement(
    (s) => s.hotShown < Math.min(5, s.cat.hotTitles.length),
    (s) => s.hotShown++,
    (s) => s.hotShown--,
  );
  tryIncrement(
    (s) => s.coldShown < s.cat.coldTopics.length,
    (s) => s.coldShown++,
    (s) => s.coldShown--,
  );

  const finalText = renderCard();
  const usedTokens = countTokens(finalText, encoding);
  const anyOmitted =
    omittedSpaces > 0 ||
    state.some(
      (s) =>
        s.hotShown < Math.min(5, s.cat.hotTitles.length) ||
        s.coldShown < s.cat.coldTopics.length,
    );

  return {
    text: finalText,
    truncated: anyOmitted,
    omittedTokens: anyOmitted ? Math.max(1, fullTokens - usedTokens) : 0,
  };
}

/**
 * Assemble a strictly budgeted startup context block with independent per-section real-token
 * quotas (no cascading starvation) and explicit truncation notices.
 */
export async function assembleStartupContext(
  store: ZhiStore,
  options: StartupContextOptions = {},
): Promise<StartupContextResult> {
  const now = options.now ?? new Date();
  const config = await store.getConfig();
  const encoding: TokenEncoding = config.budgets.token_encoding ?? "o200k_base";
  const maxTokens = Math.max(
    100,
    options.maxTokens ?? config.budgets.startup_inject_tokens,
  );

  const header =
    "[zhi context — reference only; current code, primary files, and explicit user instructions always take precedence]\n";
  const headerTokens = countTokens(header, encoding);
  const usableTotal = Math.max(40, maxTokens - headerTokens);

  // Compute independent per-section real-token quotas; scale proportionally if maxTokens < sum
  const configured = config.budgets.startup_sections;
  const rawSum =
    configured.profile_tokens +
    configured.active_tokens +
    configured.daily_tokens +
    configured.space_index_tokens +
    configured.notice_tokens;
  const scale = rawSum > usableTotal ? usableTotal / Math.max(1, rawSum) : 1;

  const quotas = {
    profile: Math.max(20, Math.floor(configured.profile_tokens * scale)),
    active: Math.max(16, Math.floor(configured.active_tokens * scale)),
    daily: Math.max(16, Math.floor(configured.daily_tokens * scale)),
    space_index: Math.max(20, Math.floor(configured.space_index_tokens * scale)),
    notice: Math.max(16, Math.floor(configured.notice_tokens * scale)),
  };

  const readActiveDoc = async (
    logicalPath: string,
    respectTtl: boolean = true,
  ): Promise<string | null> => {
    const snap = await store.storage.read(logicalPath);
    if (!snap) return null;
    try {
      const doc = parseMarkdownDocument(snap.content);
      if (doc.frontmatter.status !== "active") return null;
      if (respectTtl && !doc.frontmatter.pinned && doc.frontmatter.ttl_days !== null) {
        const ageDays =
          (now.getTime() - Date.parse(doc.frontmatter.updated_at)) / 86_400_000;
        if (ageDays > doc.frontmatter.ttl_days) return null;
      }
      return doc.body;
    } catch {
      return null;
    }
  };

  const blocks: string[] = [];
  const includedPaths: string[] = [];
  const truncatedSections: string[] = [];
  const sectionStats: StartupSectionStat[] = [];
  let runningTokens = headerTokens;

  const pushBucketSection = (
    bucket: StartupSectionStat["bucket"],
    logicalPath: string,
    title: string,
    bodyText: string,
    bucketLimit: number,
    expandHint: string,
    preFormatted?: { text: string; truncated: boolean; omittedTokens: number },
  ): void => {
    const remainingTotal = maxTokens - runningTokens;
    const effectiveLimit = Math.min(bucketLimit, remainingTotal);
    if (effectiveLimit <= 12) return;

    const heading = `\n### ${title} (${logicalPath})\n`;
    const headingTokens = countTokens(heading, encoding);
    const bodyBudget = effectiveLimit - headingTokens;
    if (bodyBudget <= 10) return;

    let finalBody: string;
    let wasTruncated: boolean;
    let omittedTokens: number;

    if (preFormatted) {
      finalBody = preFormatted.text;
      wasTruncated = preFormatted.truncated;
      omittedTokens = preFormatted.omittedTokens;
      // Enforce strict cap on preFormatted output as well
      const actualBodyTokens = countTokens(finalBody, encoding);
      if (actualBodyTokens > bodyBudget) {
        const notice = `…[truncated: omitted ~${Math.max(1, actualBodyTokens - bodyBudget + omittedTokens)} tokens; ${expandHint}]`;
        const noticeToks = countTokens(notice, encoding);
        const cut = truncateToTokenBudget(
          finalBody,
          Math.max(8, bodyBudget - noticeToks),
          encoding,
        );
        finalBody = `${cut.text}\n${notice}`.trim();
        wasTruncated = true;
        omittedTokens += cut.omittedTokens;
      }
    } else {
      const cleaned = cleanBody(bodyText);
      if (!hasSubstantiveContent(cleaned)) return;
      const totalBodyTokens = countTokens(cleaned, encoding);
      if (totalBodyTokens <= bodyBudget) {
        finalBody = cleaned;
        wasTruncated = false;
        omittedTokens = 0;
      } else {
        const noticePlaceholder = `…[truncated: omitted ~${Math.max(1, totalBodyTokens - bodyBudget)} tokens; ${expandHint}]`;
        const noticeToks = countTokens(noticePlaceholder, encoding);
        const cut = truncateToTokenBudget(
          cleaned,
          Math.max(10, bodyBudget - noticeToks),
          encoding,
        );
        const notice = `…[truncated: omitted ~${Math.max(1, cut.omittedTokens)} tokens; ${expandHint}]`;
        finalBody = `${cut.text}\n${notice}`.trim();
        wasTruncated = true;
        omittedTokens = cut.omittedTokens;
      }
    }

    const sectionText = `${heading}${finalBody}\n`;
    const sectionTokens = countTokens(sectionText, encoding);
    blocks.push(sectionText);
    runningTokens += sectionTokens;
    includedPaths.push(logicalPath);
    if (wasTruncated) truncatedSections.push(logicalPath);
    sectionStats.push({
      bucket,
      path: logicalPath,
      tokens: sectionTokens,
      budgetTokens: effectiveLimit,
      truncated: wasTruncated,
      omittedTokens,
    });
  };

  // 1. Profile bucket (profile/profile.md + profile/preferences.md share the isolated profile quota)
  // Empty H2 sections and （on-demand）/(on-demand) sections are omitted from A-tier startup context.
  const profileBody = await readActiveDoc("profile/profile.md");
  const prefBody = await readActiveDoc("profile/preferences.md");
  const profileClean = profileBody ? filterProfileSectionsForStartup(profileBody) : "";
  const prefClean = prefBody ? filterProfileSectionsForStartup(prefBody) : "";
  const hasProfile = hasSubstantiveContent(profileClean);
  const hasPref = hasSubstantiveContent(prefClean);

  if (hasProfile && hasPref) {
    const profileBudget = Math.min(
      Math.max(80, Math.floor(quotas.profile * 0.35)),
      countTokens(profileClean, encoding) + 20,
    );
    const prefBudget = Math.max(40, quotas.profile - profileBudget);
    pushBucketSection(
      "profile",
      "profile/profile.md",
      "User Profile",
      profileClean,
      profileBudget,
      'call zhi_read("profile/profile.md") to inspect full profile',
    );
    pushBucketSection(
      "profile",
      "profile/preferences.md",
      "Preferences",
      prefClean,
      prefBudget,
      'call zhi_read("profile/preferences.md") to inspect full preferences',
    );
  } else if (hasPref) {
    pushBucketSection(
      "profile",
      "profile/preferences.md",
      "Preferences",
      prefClean,
      quotas.profile,
      'call zhi_read("profile/preferences.md") to inspect full preferences',
    );
  } else if (hasProfile) {
    pushBucketSection(
      "profile",
      "profile/profile.md",
      "User Profile",
      profileClean,
      quotas.profile,
      'call zhi_read("profile/profile.md") to inspect full profile',
    );
  }

  // 2. Active focus bucket (ongoing items are NEVER dropped by age when active_auto_retire=false;
  //    overflow items are folded with explicit count + retrieval hint)
  const respectActiveTtl = config.lifecycle.active_auto_retire === true;
  const activeBody = await readActiveDoc("working/active.md", respectActiveTtl);
  if (activeBody) {
    const activeClean = cleanBody(activeBody);
    if (hasSubstantiveContent(activeClean)) {
      const headingOverhead = countTokens("\n### Active Focus (working/active.md)\n", encoding);
      const formatted = formatFoldedActive(
        activeClean,
        Math.max(20, quotas.active - headingOverhead),
        encoding,
      );
      pushBucketSection(
        "active",
        "working/active.md",
        "Active Focus",
        activeClean,
        quotas.active,
        'call zhi_read("working/active.md") to expand',
        formatted,
      );
    }
  }

  // 3. Daily summaries bucket (today + yesterday, tail-first so latest updates survive)
  const dailyDocs: Array<{ day: string; path: string; body: string }> = [];
  for (const offset of [0, -1]) {
    const day = formatDayOffset(now, offset);
    const dailyPath = `working/daily/${day}.md`;
    const dailyBody = await readActiveDoc(dailyPath);
    if (dailyBody) {
      const cleaned = cleanBody(dailyBody);
      if (hasSubstantiveContent(cleaned)) {
        dailyDocs.push({ day, path: dailyPath, body: cleaned });
      }
    }
  }
  if (dailyDocs.length === 1) {
    const d = dailyDocs[0]!;
    const headingOverhead = countTokens(`\n### Daily (${d.day}) (${d.path})\n`, encoding);
    const formatted = formatTailFirstDaily(
      d.body,
      Math.max(20, quotas.daily - headingOverhead),
      d.path,
      encoding,
    );
    pushBucketSection(
      "daily",
      d.path,
      `Daily (${d.day})`,
      d.body,
      quotas.daily,
      `call zhi_read("${d.path}") to expand`,
      formatted,
    );
  } else if (dailyDocs.length === 2) {
    const today = dailyDocs[0]!;
    const yesterday = dailyDocs[1]!;
    const todayBudget = Math.max(24, Math.floor(quotas.daily * 0.65));
    const yesterdayBudget = Math.max(20, quotas.daily - todayBudget);
    const todayOh = countTokens(`\n### Daily (${today.day}) (${today.path})\n`, encoding);
    const yestOh = countTokens(`\n### Daily (${yesterday.day}) (${yesterday.path})\n`, encoding);
    pushBucketSection(
      "daily",
      today.path,
      `Daily (${today.day})`,
      today.body,
      todayBudget,
      `call zhi_read("${today.path}") to expand`,
      formatTailFirstDaily(today.body, Math.max(16, todayBudget - todayOh), today.path, encoding),
    );
    pushBucketSection(
      "daily",
      yesterday.path,
      `Daily (${yesterday.day})`,
      yesterday.body,
      yesterdayBudget,
      `call zhi_read("${yesterday.path}") to expand`,
      formatTailFirstDaily(
        yesterday.body,
        Math.max(16, yesterdayBudget - yestOh),
        yesterday.path,
        encoding,
      ),
    );
  }

  // 4. Wiki Routing Card (guaranteed its own 800t quota — never starved by profile/active!):
  //    Disk wiki/index.md & space _index.md hold full active catalogs (up to 10k tokens);
  //    A-tier renders a high-density routing card (space headers + Hot + Cold/More topics + grep/search guide).
  const slug = spaceSlug(options.currentSpace);
  const rootIdxBody = await readActiveDoc("wiki/index.md");
  const parsedSpaces = rootIdxBody ? parseRootWikiIndexCatalog(cleanBody(rootIdxBody)) : [];

  let currentSpaceFound = false;
  if (slug) {
    if (parsedSpaces.some((s) => s.space === slug)) {
      currentSpaceFound = true;
    } else {
      const subIdxBody = await readActiveDoc(`wiki/spaces/${slug}/_index.md`);
      if (subIdxBody && hasSubstantiveContent(cleanBody(subIdxBody))) {
        const parsedSub = parseSingleSpaceIndexCatalog(slug, cleanBody(subIdxBody));
        if (parsedSub) {
          parsedSpaces.unshift(parsedSub);
          currentSpaceFound = true;
        }
      }
    }
  }

  if (parsedSpaces.length > 0) {
    const mapLogicalPath =
      slug && currentSpaceFound ? `wiki/spaces/${slug}/_index.md` : "wiki/index.md";
    const mapTitle =
      slug && currentSpaceFound ? `Wiki Routing Map (${slug} + all spaces)` : "Wiki Routing Map";
    const headingOverhead = countTokens(`\n### ${mapTitle} (${mapLogicalPath})\n`, encoding);
    const cardBudget = Math.max(40, quotas.space_index - headingOverhead);
    const card = buildWikiRoutingCard(parsedSpaces, slug, cardBudget, encoding);
    pushBucketSection(
      "space_index",
      mapLogicalPath,
      mapTitle,
      card.text,
      quotas.space_index,
      'call zhi_search(query) or zhi_read("wiki/index.md", section="<space>") to expand',
      card,
    );
  } else if (slug) {
    // Backwards-compatible fallback for minimal custom _index.md files without standard headings
    const idxPath = `wiki/spaces/${slug}/_index.md`;
    const idxBody = await readActiveDoc(idxPath);
    if (idxBody && hasSubstantiveContent(cleanBody(idxBody))) {
      pushBucketSection(
        "space_index",
        idxPath,
        `Wiki Map (${slug})`,
        idxBody,
        quotas.space_index,
        `call zhi_search(query="<topic>", scope="space:${slug}") to browse full space`,
      );
    }
  } else if (rootIdxBody && hasSubstantiveContent(cleanBody(rootIdxBody))) {
    pushBucketSection(
      "space_index",
      "wiki/index.md",
      "Wiki Map (all spaces)",
      rootIdxBody,
      quotas.space_index,
      'call zhi_read("wiki/index.md", section="<space>") or zhi_search(query="<topic>") to browse',
    );
  }

  // 5. Pending in-host consolidation reminder (guaranteed notice quota)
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
        pushBucketSection(
          "notice",
          `staging/inbox#${harnessKey}`,
          "Pending Consolidation",
          noticeBody,
          Math.max(quotas.notice, 120),
          "run /zhi-review to digest pending sessions",
        );
      }
    }
  }

  if (includedPaths.length === 0) {
    return {
      text: "",
      estimatedTokens: 0,
      maxTokens,
      encoding,
      includedPaths: [],
      truncated: false,
      truncatedSections: [],
      sectionStats: [],
      pendingConsolidationCount,
    };
  }

  const finalText = `${header}${blocks.join("")}`.trimEnd();
  return {
    text: finalText,
    estimatedTokens: countTokens(finalText, encoding),
    maxTokens,
    encoding,
    includedPaths,
    truncated: truncatedSections.length > 0,
    truncatedSections,
    sectionStats,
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
  encoding?: TokenEncoding | undefined;
  truncated?: boolean | undefined;
}

/**
 * B-tier silent first-turn pre-recall (Spec 02 §2.1):
 * Runs one fast hybrid search on the user's opening prompt and returns up to 3
 * high-confidence compact cards (<= maxTokens real BPE tokens) without consuming an agent tool call.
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

  const encoding: TokenEncoding = config.budgets.token_encoding ?? "o200k_base";
  const minScore = options.minScore ?? config.loop.prerecall_min_score;
  const maxTokens = Math.max(
    100,
    options.maxTokens ?? config.loop.prerecall_max_tokens,
  );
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

  // Exclude kinds already injected by A-tier startup context (profile/preferences/active/daily/index)
  const A_TIER_KINDS = new Set([
    "index",
    "profile",
    "preference",
    "interest",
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
    return { text: "", hitIds: [], estimatedTokens: 0, encoding, truncated: false };
  }

  const header =
    "[zhi pre-recall — high-confidence context for this task; call zhi_read(id) only if full details are needed]\n";
  let text = header;
  let usedTokens = countTokens(header, encoding);
  const hitIds: string[] = [];
  let truncated = false;

  for (let i = 0; i < selected.length; i++) {
    const hit = selected[i]!;
    const line = `- [${hit.kind}] ${hit.title} (${hit.id}): ${hit.snippet}\n`;
    const lineTokens = countTokens(line, encoding);
    if (usedTokens + lineTokens > maxTokens) {
      truncated = true;
      const omitted = selected.length - i;
      const notice = `…[truncated: omitted ${omitted} pre-recall hit(s); call zhi_search(query) for more]\n`;
      if (usedTokens + countTokens(notice, encoding) <= maxTokens) {
        text += notice;
        usedTokens += countTokens(notice, encoding);
      }
      break;
    }
    text += line;
    usedTokens += lineTokens;
    hitIds.push(hit.id);
  }

  if (hitIds.length === 0) {
    return { text: "", hitIds: [], estimatedTokens: 0, encoding, truncated };
  }

  const trimmed = text.trimEnd();
  return {
    text: trimmed,
    hitIds,
    estimatedTokens: countTokens(trimmed, encoding),
    encoding,
    truncated,
  };
}
