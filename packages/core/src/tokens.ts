import { createRequire } from "node:module";
import type { TokenEncoding } from "./types.ts";

interface TokenizerModule {
  encode(text: string): number[];
  decode(tokens: number[]): string;
  countTokens(text: string): number;
}

const require = createRequire(import.meta.url);
const cachedEncoders = new Map<TokenEncoding, TokenizerModule | null>();

function loadEncoder(encoding: TokenEncoding): TokenizerModule | null {
  if (cachedEncoders.has(encoding)) {
    return cachedEncoders.get(encoding) ?? null;
  }
  const subpath =
    encoding === "cl100k_base"
      ? "gpt-tokenizer/encoding/cl100k_base"
      : "gpt-tokenizer/encoding/o200k_base";
  try {
    const mod = require(subpath) as Partial<TokenizerModule>;
    if (
      typeof mod.countTokens === "function" &&
      typeof mod.encode === "function" &&
      typeof mod.decode === "function"
    ) {
      const encoder = mod as TokenizerModule;
      cachedEncoders.set(encoding, encoder);
      return encoder;
    }
  } catch {
    // Fall back to CJK-aware weighted estimator if tokenizer module is unavailable
  }
  cachedEncoders.set(encoding, null);
  return null;
}

/**
 * CJK-aware fallback estimator used only if gpt-tokenizer cannot be loaded.
 */
function fallbackCountTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      tokens += 0.95;
    } else if (code < 0x80) {
      tokens += 0.28;
    } else {
      tokens += 0.7;
    }
  }
  return Math.max(1, Math.ceil(tokens));
}

/**
 * Count exact BPE tokens using gpt-tokenizer (lazy-loaded on first call).
 */
export function countTokens(
  text: string,
  encoding: TokenEncoding = "o200k_base",
): number {
  if (!text) return 0;
  const enc = loadEncoder(encoding);
  if (enc) {
    return enc.countTokens(text);
  }
  return fallbackCountTokens(text);
}

export interface TokenTruncateResult {
  text: string;
  tokens: number;
  totalTokens: number;
  omittedTokens: number;
  truncated: boolean;
}

/**
 * Truncate text strictly to `maxTokens` using exact BPE token slices, snapping
 * cleanly to the nearest prior line break when that retains >= 75% of the slice.
 */
export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
  encoding: TokenEncoding = "o200k_base",
): TokenTruncateResult {
  if (!text || maxTokens <= 0) {
    const total = countTokens(text, encoding);
    return {
      text: "",
      tokens: 0,
      totalTokens: total,
      omittedTokens: total,
      truncated: total > 0,
    };
  }

  const enc = loadEncoder(encoding);
  if (enc) {
    const allIds = enc.encode(text);
    const totalTokens = allIds.length;
    if (totalTokens <= maxTokens) {
      return {
        text,
        tokens: totalTokens,
        totalTokens,
        omittedTokens: 0,
        truncated: false,
      };
    }

    let sliced = enc.decode(allIds.slice(0, maxTokens));
    // Avoid broken surrogate / replacement char at slice boundary
    sliced = sliced.replace(/\uFFFD+$/g, "");
    const lastNl = sliced.lastIndexOf("\n");
    if (lastNl >= Math.floor(sliced.length * 0.75)) {
      sliced = sliced.slice(0, lastNl);
    }
    const clean = sliced.trimEnd();
    const usedTokens = enc.countTokens(clean);
    return {
      text: clean,
      tokens: usedTokens,
      totalTokens,
      omittedTokens: Math.max(0, totalTokens - usedTokens),
      truncated: true,
    };
  }

  // Fallback path (only if gpt-tokenizer unavailable)
  const totalTokens = fallbackCountTokens(text);
  if (totalTokens <= maxTokens) {
    return {
      text,
      tokens: totalTokens,
      totalTokens,
      omittedTokens: 0,
      truncated: false,
    };
  }
  const ratio = maxTokens / Math.max(1, totalTokens);
  let cut = Math.max(1, Math.floor(text.length * ratio));
  while (cut > 1 && fallbackCountTokens(text.slice(0, cut)) > maxTokens) {
    cut = Math.max(1, Math.floor(cut * 0.92));
  }
  let sliced = text.slice(0, cut);
  const lastNl = sliced.lastIndexOf("\n");
  if (lastNl >= Math.floor(sliced.length * 0.75)) {
    sliced = sliced.slice(0, lastNl);
  }
  const clean = sliced.trimEnd();
  const usedTokens = fallbackCountTokens(clean);
  return {
    text: clean,
    tokens: usedTokens,
    totalTokens,
    omittedTokens: Math.max(0, totalTokens - usedTokens),
    truncated: true,
  };
}
