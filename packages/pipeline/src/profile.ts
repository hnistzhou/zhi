import { normalizeCandidateKey } from "./candidates.ts";

export interface ProfileSection {
  heading: string;
  onDemand: boolean;
  lines: string[];
  substantiveText: string;
  isEmpty: boolean;
}

export interface ParsedProfileBody {
  preambleLines: string[];
  sections: ProfileSection[];
}

export interface ProfileEntryMatch {
  sectionHeading: string | null;
  lineIndex: number; // index within full body lines
  matchedTitle: string;
  lineText: string;
}

const ON_DEMAND_RE = /[（([【]\s*on[-_\s]?demand\s*[）)\]】]/i;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const DATE_SUFFIX_RE = /\s*[（(]\d{4}-\d{2}-\d{2}[)）]\s*$/;

const zhSeg =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

export function isOnDemandSectionHeading(heading: string): boolean {
  return ON_DEMAND_RE.test(heading);
}

export function stripHtmlComments(text: string): string {
  return text.replace(HTML_COMMENT_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

export function normalizeSectionKey(heading: string): string {
  return heading
    .replace(ON_DEMAND_RE, "")
    .trim()
    .toLowerCase()
    .replace(/[\s/·\-_—]+/g, "");
}

function normalizeTitleForCompare(title: string): string {
  return title
    .replace(DATE_SUFFIX_RE, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function extractOverlapTokens(text: string): Set<string> {
  const cleaned = stripHtmlComments(text).toLowerCase();
  const tokens = new Set<string>();
  if (zhSeg) {
    for (const s of zhSeg.segment(cleaned)) {
      const piece = s.segment.trim();
      if (s.isWordLike && piece.length >= 2) tokens.add(piece);
    }
  } else {
    for (const p of cleaned.split(/\s+/)) {
      if (p.length >= 2) tokens.add(p);
    }
  }
  return tokens;
}

function tokenOverlapRatio(a: string, b: string): number {
  const ta = extractOverlapTokens(a);
  const tb = extractOverlapTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const t of ta) {
    if (tb.has(t)) common++;
  }
  return common / Math.min(ta.size, tb.size);
}

/**
 * Strip a leading Markdown H1/H2 heading from entry content when it repeats the entry title
 * (prevents double-heading artifacts like "## Foo (2026-12-21)\n\n# Foo — Details").
 */
export function stripDuplicateLeadingHeading(title: string, content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let firstIdx = 0;
  while (firstIdx < lines.length && lines[firstIdx]!.trim() === "") {
    firstIdx++;
  }
  if (firstIdx >= lines.length) return "";

  const firstLine = lines[firstIdx]!.trim();
  const headingMatch = /^#{1,2}\s+(.+)$/.exec(firstLine);
  if (headingMatch?.[1]) {
    const hNorm = normalizeTitleForCompare(headingMatch[1]);
    const tNorm = normalizeTitleForCompare(title);
    const isH1 = firstLine.startsWith("# ");
    if (
      isH1 ||
      (tNorm.length > 0 &&
        (hNorm === tNorm ||
          hNorm.includes(tNorm) ||
          tNorm.includes(hNorm) ||
          tokenOverlapRatio(headingMatch[1], title) >= 0.6))
    ) {
      return lines.slice(firstIdx + 1).join("\n").trim();
    }
  }
  return content.replace(/\r\n/g, "\n").trim();
}

export function parseProfileSections(body: string): ParsedProfileBody {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const preambleLines: string[] = [];
  const sections: ProfileSection[] = [];
  let current: { heading: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const raw = current.lines.join("\n");
    const substantiveText = stripHtmlComments(raw);
    sections.push({
      heading: current.heading,
      onDemand: isOnDemandSectionHeading(current.heading),
      lines: current.lines,
      substantiveText,
      isEmpty: substantiveText.length === 0,
    });
    current = null;
  };

  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m?.[1]) {
      flush();
      current = { heading: m[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  flush();

  return { preambleLines, sections };
}

/**
 * Filter profile/preferences Markdown for A-tier startup context:
 * - Drops HTML metadata comments (saves tokens without losing disk provenance)
 * - Drops empty H2 sections (0 tokens for unused default slots)
 * - Drops sections marked with `（on-demand）` / `(on-demand)` (privacy & relevance gate)
 * - Preserves all custom user H2 sections verbatim
 */
export function filterProfileSectionsForStartup(body: string): string {
  const parsed = parseProfileSections(body);
  const parts: string[] = [];

  const preambleClean = stripHtmlComments(parsed.preambleLines.join("\n"));
  if (preambleClean) {
    parts.push(preambleClean);
  }

  for (const section of parsed.sections) {
    if (section.onDemand || section.isEmpty) continue;
    const cleaned = stripHtmlComments(section.lines.join("\n"));
    if (!cleaned) continue;
    parts.push(`## ${section.heading}\n${cleaned}`);
  }

  return parts.join("\n\n").trim();
}

export interface ProfileSectionSummary {
  heading: string;
  visibility: "startup" | "on-demand" | "empty";
  entryCount: number;
  entries: string[];
}

export function summarizeProfileDocument(body: string): ProfileSectionSummary[] {
  const parsed = parseProfileSections(body);
  return parsed.sections.map((section) => {
    const entries = section.substantiveText
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && (l.startsWith("- ") || l.startsWith("* ") || l.startsWith("### ")));
    return {
      heading: section.heading,
      visibility: section.onDemand ? "on-demand" : section.isEmpty ? "empty" : "startup",
      entryCount: entries.length,
      entries,
    };
  });
}

/**
 * Format active profile/preferences sections and entries for consolidation prompts
 * so the LLM can emit `reinforce`/`update`/`conflict` instead of duplicating existing items.
 */
export function formatExistingProfileSummary(
  profileBody: string | null,
  prefBody: string | null,
): string {
  const lines: string[] = [];

  const formatOne = (label: string, body: string | null) => {
    if (!body) return;
    const parsed = parseProfileSections(body);
    if (parsed.sections.length === 0 && !stripHtmlComments(parsed.preambleLines.join("\n"))) {
      return;
    }
    lines.push(`${label}:`);
    for (const sec of parsed.sections) {
      const tag = sec.onDemand ? " [on-demand]" : sec.isEmpty ? " [empty]" : "";
      lines.push(`  ## ${sec.heading}${tag}`);
      if (!sec.isEmpty) {
        for (const rawLine of sec.lines) {
          const clean = stripHtmlComments(rawLine).trim();
          if (!clean) continue;
          if (clean.startsWith("- ") || clean.startsWith("* ") || clean.startsWith("### ")) {
            lines.push(`    ${clean.slice(0, 160)}`);
          }
        }
      }
    }
  };

  formatOne("profile/profile.md", profileBody);
  formatOne("profile/preferences.md", prefBody);
  return lines.join("\n");
}

/**
 * Find an existing active bullet/entry matching the incoming title or statement.
 * Prevents duplicate candidates or duplicate sections even when wording differs slightly.
 */
export function findMatchingProfileEntry(
  body: string,
  title: string,
  statement: string,
): ProfileEntryMatch | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const titleNorm = normalizeTitleForCompare(title);
  const incomingText = `${title} ${statement}`;
  const incomingKey = normalizeCandidateKey("preference", title).replace(/^preference:/, "");

  let currentHeading: string | null = null;
  let bestMatch: { match: ProfileEntryMatch; score: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2?.[1]) {
      currentHeading = h2[1].trim();
      const hClean = currentHeading.replace(DATE_SUFFIX_RE, "");
      const hNorm = normalizeTitleForCompare(hClean);
      const hKey = normalizeCandidateKey("preference", hClean).replace(/^preference:/, "");
      if (
        (titleNorm.length >= 2 && (hNorm === titleNorm || hNorm.includes(titleNorm) || titleNorm.includes(hNorm))) ||
        (incomingKey.length >= 4 && hKey === incomingKey)
      ) {
        return {
          sectionHeading: currentHeading,
          lineIndex: i,
          matchedTitle: hClean,
          lineText: line,
        };
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) continue;
    const cleanBullet = stripHtmlComments(trimmed.slice(2));
    if (!cleanBullet) continue;

    const boldTitleMatch = /^\*\*(.+?)\*\*\s*[:：]?\s*(.*)$/.exec(cleanBullet);
    const entryTitle = boldTitleMatch?.[1]?.trim() ?? cleanBullet.split(/[:：]/)[0]?.trim() ?? cleanBullet;
    const entryNorm = normalizeTitleForCompare(entryTitle);

    if (titleNorm.length >= 2 && entryNorm.length >= 2 && entryNorm === titleNorm) {
      return {
        sectionHeading: currentHeading,
        lineIndex: i,
        matchedTitle: entryTitle,
        lineText: line,
      };
    }

    const overlapTitle = tokenOverlapRatio(title, cleanBullet);
    const overlapFull = tokenOverlapRatio(incomingText, cleanBullet);
    const score = Math.max(overlapTitle * 0.95, overlapFull);
    if (score >= 0.55 && (!bestMatch || score > bestMatch.score)) {
      bestMatch = {
        score,
        match: {
          sectionHeading: currentHeading,
          lineIndex: i,
          matchedTitle: entryTitle,
          lineText: line,
        },
      };
    }
  }

  return bestMatch?.match ?? null;
}

/**
 * Refresh `<!-- verified: YYYY-MM-DD, sources: ... -->` metadata on an existing profile entry line
 * without altering the human-written wording before the comment.
 */
export function reinforceProfileEntryLine(
  body: string,
  lineIndex: number,
  dateStr: string,
  newSources: string[],
): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  if (lineIndex < 0 || lineIndex >= lines.length) return body;

  const original = lines[lineIndex]!;
  const existingSources: string[] = [];
  const commentRe = /<!--\s*([^>]*?)\s*-->/g;
  let m: RegExpExecArray | null;
  while ((m = commentRe.exec(original)) !== null) {
    const rawIds = m[1]!.match(/raw:[0-9A-Z]{26}/g);
    if (rawIds) existingSources.push(...rawIds);
  }

  const mergedSources = Array.from(new Set([...existingSources, ...newSources])).slice(-8);
  const metaParts = [`verified: ${dateStr}`];
  if (mergedSources.length > 0) {
    metaParts.push(`sources: ${mergedSources.join(", ")}`);
  }
  const metaComment = `<!-- ${metaParts.join(", ")} -->`;

  const withoutMeta = original.replace(/\s*<!--[\s\S]*?-->\s*$/, "").trimEnd();
  lines[lineIndex] = `${withoutMeta} ${metaComment}`;
  return lines.join("\n");
}

export interface UpsertProfileEntryOptions {
  section?: string | undefined;
  defaultSection: string;
  title: string;
  content: string;
  dateStr: string;
  sources?: string[] | undefined;
  autoPromoted?: boolean | undefined;
  onDemand?: boolean | undefined;
}

function extractRawSourcesFromText(text: string): string[] {
  const found: string[] = [];
  const commentRe = /<!--\s*([^>]*?)\s*-->/g;
  let m: RegExpExecArray | null;
  while ((m = commentRe.exec(text)) !== null) {
    const rawIds = m[1]!.match(/raw:[0-9A-Z]{26}/g);
    if (rawIds) found.push(...rawIds);
  }
  return found;
}

function buildMetaComment(
  dateStr: string,
  sources: string[],
  autoPromoted?: boolean,
): string {
  const metaParts: string[] = [];
  if (autoPromoted) metaParts.push("auto-promoted");
  metaParts.push(`verified: ${dateStr}`);
  const merged = Array.from(new Set(sources)).slice(-8);
  if (merged.length > 0) {
    metaParts.push(`sources: ${merged.join(", ")}`);
  }
  return `<!-- ${metaParts.join(", ")} -->`;
}

function extractBoldFieldKey(line: string): string | null {
  const clean = stripHtmlComments(line).trim();
  const m = /^[-*]\s+\*\*(.+?)\*\*\s*[:：]/.exec(clean);
  if (!m?.[1]) return null;
  const norm = normalizeTitleForCompare(m[1]);
  return norm.length >= 2 ? norm : null;
}

/**
 * Split multi-bullet content (e.g. "- **出生年份**：1987\n- **性别**：男") into individual bullet entries.
 * Returns null if content is not a pure list of top-level bullets.
 */
function splitPureBulletList(content: string): string[] | null {
  const rawLines = content.split("\n").map((l) => l.trimEnd());
  const nonEmpty = rawLines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return null;
  if (!nonEmpty.every((l) => /^[-*]\s+/.test(l.trim()))) return null;
  return nonEmpty.map((l) => l.trim().replace(/\s*<!--[\s\S]*?-->\s*$/, "").trimEnd());
}

/**
 * Insert or update entries in an existing H2 section (or create a new custom H2 section).
 * - Open-ended: never restricts section names to a fixed enum.
 * - Cross-section field dedup: when an incoming `- **Field**：...` matches an existing bullet key
 *   anywhere in the file, updates it in-place (keeping its existing section if caller omitted `section`,
 *   preventing accidental duplicates or `(on-demand)` privacy leaks).
 * - Smart section inference: when caller omits `section`, matches existing sections by `title`
 *   (e.g. "用户个人背景" -> "个人背景（on-demand）") or sibling matched fields before falling back.
 */
export function upsertEntryIntoProfileSection(
  body: string,
  options: UpsertProfileEntryOptions,
): { body: string; sectionHeading: string } {
  const cleanContent = stripDuplicateLeadingHeading(options.title, options.content);
  const incomingSources = options.sources ?? [];
  const metaComment = buildMetaComment(
    options.dateStr,
    incomingSources,
    options.autoPromoted,
  );

  const parsed = parseProfileSections(body);
  const explicitSectionRaw = options.section?.trim().replace(/^#+\s*/, "") || null;
  const explicitHeading = explicitSectionRaw
    ? options.onDemand && !isOnDemandSectionHeading(explicitSectionRaw)
      ? `${explicitSectionRaw}（on-demand）`
      : explicitSectionRaw
    : null;
  const explicitKey = explicitHeading ? normalizeSectionKey(explicitHeading) : null;

  // Locate existing bullet by normalized bold key across all sections
  const findExistingBulletByKey = (
    fieldKey: string,
  ): { secIdx: number; lineIdx: number; existingLine: string } | null => {
    for (let si = 0; si < parsed.sections.length; si++) {
      const sec = parsed.sections[si]!;
      for (let li = 0; li < sec.lines.length; li++) {
        const key = extractBoldFieldKey(sec.lines[li]!);
        if (key && key === fieldKey) {
          return { secIdx: si, lineIdx: li, existingLine: sec.lines[li]! };
        }
      }
    }
    return null;
  };

  // Infer an existing section from `title` when caller omitted `section`
  const inferSectionIdxFromTitle = (): number => {
    const titleKey = normalizeSectionKey(options.title);
    if (titleKey.length < 2) return -1;
    let bestIdx = -1;
    let bestLen = 0;
    for (let si = 0; si < parsed.sections.length; si++) {
      const secKey = normalizeSectionKey(parsed.sections[si]!.heading);
      if (
        secKey.length >= 2 &&
        (secKey === titleKey || titleKey.includes(secKey) || secKey.includes(titleKey))
      ) {
        if (secKey.length > bestLen) {
          bestIdx = si;
          bestLen = secKey.length;
        }
      }
    }
    return bestIdx;
  };

  const ensureSection = (heading: string): number => {
    const key = normalizeSectionKey(heading);
    const idx = parsed.sections.findIndex(
      (s) => normalizeSectionKey(s.heading) === key,
    );
    if (idx >= 0) return idx;
    parsed.sections.push({
      heading,
      onDemand: isOnDemandSectionHeading(heading),
      lines: [],
      substantiveText: "",
      isEmpty: true,
    });
    return parsed.sections.length - 1;
  };

  const appendLineToSection = (secIdx: number, line: string) => {
    const sec = parsed.sections[secIdx]!;
    while (sec.lines.length > 0 && sec.lines[sec.lines.length - 1]!.trim() === "") {
      sec.lines.pop();
    }
    sec.lines.push(line);
    sec.substantiveText = stripHtmlComments(sec.lines.join("\n"));
    sec.isEmpty = sec.substantiveText.length === 0;
  };

  const bulletList = splitPureBulletList(cleanContent);
  const isSingleLine = !cleanContent.includes("\n");
  const startsWithBullet = /^[-*]\s+/.test(cleanContent);

  // Build normalized individual items when content is a pure bullet list or single line
  let itemLines: string[] | null = null;
  if (bulletList) {
    itemLines = bulletList;
  } else if (isSingleLine && !startsWithBullet) {
    const titleAlreadyStarts = normalizeTitleForCompare(cleanContent).startsWith(
      normalizeTitleForCompare(options.title),
    );
    itemLines = [
      titleAlreadyStarts
        ? `- ${cleanContent}`
        : `- **${options.title}**：${cleanContent}`,
    ];
  }

  let chosenHeading = explicitHeading ?? options.defaultSection;

  if (itemLines) {
    // First pass: check which existing section(s) any incoming fields already belong to
    const inferredFromTitleIdx = explicitHeading ? -1 : inferSectionIdxFromTitle();
    let inferredFromSiblingIdx = -1;
    if (!explicitHeading) {
      for (const rawBullet of itemLines) {
        const fk = extractBoldFieldKey(rawBullet);
        if (!fk) continue;
        const found = findExistingBulletByKey(fk);
        if (found) {
          inferredFromSiblingIdx = found.secIdx;
          break;
        }
      }
    }

    const fallbackHeading = explicitHeading
      ? explicitHeading
      : options.onDemand && !isOnDemandSectionHeading(options.defaultSection)
        ? `${options.defaultSection}（on-demand）`
        : options.defaultSection;

    const resolveFallbackSecIdx = (): number => {
      if (explicitHeading) return ensureSection(explicitHeading);
      if (inferredFromTitleIdx >= 0) return inferredFromTitleIdx;
      if (inferredFromSiblingIdx >= 0) return inferredFromSiblingIdx;
      return ensureSection(fallbackHeading);
    };

    for (const rawBullet of itemLines) {
      const fk = extractBoldFieldKey(rawBullet);
      const existing = fk ? findExistingBulletByKey(fk) : null;

      if (existing) {
        const mergedSources = [
          ...extractRawSourcesFromText(existing.existingLine),
          ...incomingSources,
        ];
        const mergedMeta = buildMetaComment(
          options.dateStr,
          mergedSources,
          options.autoPromoted,
        );
        const updatedLine = `${rawBullet} ${mergedMeta}`;

        const existingSec = parsed.sections[existing.secIdx]!;
        const sameSection =
          !explicitKey || normalizeSectionKey(existingSec.heading) === explicitKey;

        if (sameSection) {
          existingSec.lines[existing.lineIdx] = updatedLine;
          existingSec.substantiveText = stripHtmlComments(existingSec.lines.join("\n"));
          existingSec.isEmpty = existingSec.substantiveText.length === 0;
          chosenHeading = existingSec.heading;
        } else {
          // Caller explicitly requested a different section -> move without leaving a duplicate
          existingSec.lines.splice(existing.lineIdx, 1);
          existingSec.substantiveText = stripHtmlComments(existingSec.lines.join("\n"));
          existingSec.isEmpty = existingSec.substantiveText.length === 0;
          const destIdx = ensureSection(explicitHeading!);
          appendLineToSection(destIdx, updatedLine);
          chosenHeading = parsed.sections[destIdx]!.heading;
        }
      } else {
        const destIdx = resolveFallbackSecIdx();
        appendLineToSection(destIdx, `${rawBullet} ${metaComment}`);
        chosenHeading = parsed.sections[destIdx]!.heading;
      }
    }
  } else {
    const formattedEntry = startsWithBullet
      ? `${cleanContent}\n${metaComment}`
      : `- **${options.title}**\n${cleanContent
          .split("\n")
          .map((l) => (l.trim() ? `  ${l}` : ""))
          .join("\n")}\n  ${metaComment}`;

    const inferredIdx = explicitHeading ? -1 : inferSectionIdxFromTitle();
    const fallbackHeading = explicitHeading
      ? explicitHeading
      : options.onDemand && !isOnDemandSectionHeading(options.defaultSection)
        ? `${options.defaultSection}（on-demand）`
        : options.defaultSection;
    const destIdx = inferredIdx >= 0 ? inferredIdx : ensureSection(fallbackHeading);
    appendLineToSection(destIdx, formattedEntry);
    chosenHeading = parsed.sections[destIdx]!.heading;
  }

  const out: string[] = [];
  const preamble = parsed.preambleLines.join("\n").trimEnd();
  if (preamble) out.push(preamble);
  for (const sec of parsed.sections) {
    const contentLines = [...sec.lines];
    while (contentLines.length > 0 && contentLines[0]!.trim() === "") {
      contentLines.shift();
    }
    while (contentLines.length > 0 && contentLines[contentLines.length - 1]!.trim() === "") {
      contentLines.pop();
    }
    out.push(`## ${sec.heading}\n${contentLines.join("\n")}`.trimEnd());
  }

  return { body: out.join("\n\n").trimEnd(), sectionHeading: chosenHeading };
}
