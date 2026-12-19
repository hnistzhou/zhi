const zhSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const IDENTIFIER_REGEX = /[a-zA-Z0-9]+(?:[:._/-][a-zA-Z0-9]+)+/g;

/**
 * Segment mixed Chinese/English text into space-delimited tokens for SQLite FTS5.
 * Uses native Intl.Segmenter('zh-CN') + CJK character bigrams + compound ASCII identifier
 * preservation (e.g. bun:sqlite, zhi_search) so both natural Chinese and code symbols recall cleanly.
 */
export function segmentText(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";

  const tokens: string[] = [];

  // Preserve compound technical identifiers intact (e.g. bun:sqlite, zhi_search)
  for (const match of trimmed.matchAll(IDENTIFIER_REGEX)) {
    const id = match[0].toLowerCase();
    if (id.length >= 3) {
      tokens.push(id);
    }
  }

  if (zhSegmenter) {
    for (const seg of zhSegmenter.segment(trimmed)) {
      const piece = seg.segment.trim();
      if (!piece || !seg.isWordLike) continue;

      const lower = piece.toLowerCase();
      tokens.push(lower);

      // For multi-char CJK words (>= 3 chars), also emit bigrams to improve substring recall
      if (CJK_REGEX.test(lower) && lower.length >= 3) {
        const chars = Array.from(lower);
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(`${chars[i]}${chars[i + 1]}`);
        }
      }
    }
  } else {
    for (const piece of trimmed.split(/\s+/)) {
      if (piece) tokens.push(piece.toLowerCase());
    }
  }

  return tokens.join(" ");
}

/**
 * Build a safe FTS5 MATCH expression from an arbitrary user query string.
 * Wraps each segmented token in double quotes so special characters never trigger FTS5 syntax errors.
 */
export function buildFtsQuery(query: string): string | null {
  const segmented = segmentText(query);
  if (!segmented) return null;

  const uniqueTokens = Array.from(
    new Set(
      segmented
        .split(/\s+/)
        .map((t) => t.replace(/"/g, "").trim())
        .filter((t) => t.length > 0),
    ),
  );

  if (uniqueTokens.length === 0) return null;

  return uniqueTokens.map((t) => `"${t}"`).join(" OR ");
}
