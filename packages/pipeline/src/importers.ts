import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type RawDocument,
  type ScopeRef,
  type ZhiStore,
  generateUlid,
  hashBody,
  serializeRawDocument,
} from "@zhi/core";
import type { EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";

export interface IngestInput {
  kind: "text" | "file" | "url";
  content?: string | undefined;
  filePath?: string | undefined;
  url?: string | undefined;
  title?: string | undefined;
  scope: ScopeRef;
  sourceChannel?: string | undefined;
  sourceRef?: string | undefined;
}

export interface ExtractedAsset {
  filename: string;
  data: Uint8Array;
}

export interface NormalizedSource {
  title: string | null;
  body: string;
  sourceChannel: string;
  sourceRef: string;
  attachment: string | null;
  assets?: ExtractedAsset[] | undefined;
}

export interface SourceImporter {
  readonly name: string;
  canHandle(input: IngestInput): boolean;
  normalize(input: IngestInput): Promise<NormalizedSource>;
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
]);

const MAX_EXTRACTED_ASSETS = 60;
const MAX_SINGLE_ASSET_BYTES = 15 * 1024 * 1024;

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'");
}

function cleanInvisibleChars(input: string): string {
  return input
    .replace(/[\u2060\u200B\u200C\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ");
}

function sanitizeAssetFilename(rawName: string, fallbackExt = ".png"): string {
  const parsed = path.parse(rawName);
  const ext = parsed.ext.toLowerCase() || fallbackExt;
  const base = parsed.name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${base || "asset"}${ext}`;
}

function uniqueAssetFilename(
  used: Set<string>,
  desired: string,
  fallbackExt = ".png",
): string {
  const safe = sanitizeAssetFilename(desired, fallbackExt);
  if (!used.has(safe)) {
    used.add(safe);
    return safe;
  }
  const parsed = path.parse(safe);
  let idx = 2;
  while (used.has(`${parsed.name}-${idx}${parsed.ext}`)) {
    idx++;
  }
  const next = `${parsed.name}-${idx}${parsed.ext}`;
  used.add(next);
  return next;
}

/**
 * Merge adjacent Markdown links that point to the exact same URL (common when
 * PDF/HTML text spans wrap across lines inside one hyperlink).
 */
function mergeAdjacentMarkdownLinks(text: string): string {
  let prev = text;
  for (let i = 0; i < 6; i++) {
    const next = prev.replace(
      /\[([^\]]+)\]\(([^)\s]+)\)(\s*)\[([^\]]+)\]\(\2\)/g,
      (_m, a: string, url: string, ws: string, b: string) =>
        `[${a}${ws || " "}${b}](${url})`,
    );
    if (next === prev) break;
    prev = next;
  }
  return prev
    .replace(/\[\(\s*([^\]]+)\]\(([^)\s]+)\)/g, "([$1]($2)")
    .replace(/\[([^\]]+?)\s+([.,;:!?])\]\(([^)\s]+)\)/g, "[$1]($3)$2");
}

export function stripHtmlToText(html: string): { title: string | null; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch
    ? decodeXmlEntities(titleMatch[1]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim()
    : null;

  const markdown = htmlToMarkdownSync(html);
  return { title, text: markdown };
}

function htmlToMarkdownSync(
  html: string,
  imageRewriter?: (src: string, alt: string) => string | null,
): string {
  // Prefer <article> or <main> or <body> when present to drop navigation chrome
  let source = html;
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(source);
  const mainMatch = !articleMatch ? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(source) : null;
  const bodyMatch =
    !articleMatch && !mainMatch ? /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(source) : null;
  if (articleMatch?.[1]) source = articleMatch[1];
  else if (mainMatch?.[1]) source = mainMatch[1];
  else if (bodyMatch?.[1]) source = bodyMatch[1];

  // Drop non-content blocks
  source = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|svg|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  // Preserve fenced code blocks before inline transforms
  const codeBlocks: string[] = [];
  source = source.replace(
    /<pre\b[^>]*>\s*(?:<code\b[^>]*class=["'][^"']*language-([a-zA-Z0-9_+-]+)[^"']*["'][^>]*>|<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi,
    (_m, lang: string | undefined, code: string) => {
      const cleaned = decodeXmlEntities(code.replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
      const idx = codeBlocks.length;
      codeBlocks.push(`\`\`\`${lang ?? ""}\n${cleaned}\n\`\`\``);
      return `\n\n@@CODEBLOCK_${idx}@@\n\n`;
    },
  );

  // Images
  source = source.replace(/<img\b([^>]*?)\/?>/gi, (_m, attrs: string) => {
    const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(attrs);
    const altMatch = /\balt=["']([^"']*)["']/i.exec(attrs);
    const src = srcMatch?.[1]?.trim() ?? "";
    const alt = decodeXmlEntities(altMatch?.[1] ?? "").replace(/[\[\]]/g, "").trim();
    if (!src || src.startsWith("data:")) return "";
    if (imageRewriter) {
      const rewritten = imageRewriter(src, alt);
      if (rewritten) return `\n\n${rewritten}\n\n`;
    }
    return `\n\n![${alt}](${src})\n\n`;
  });

  // Headings h1-h6
  for (let level = 1; level <= 6; level++) {
    const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}>`, "gi");
    source = source.replace(re, (_m, inner: string) => {
      const text = decodeXmlEntities(inner.replace(/<[^>]+>/g, ""))
        .replace(/\s+/g, " ")
        .trim();
      return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "\n\n";
    });
  }

  // Links
  source = source.replace(
    /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => {
      const label = decodeXmlEntities(inner.replace(/<[^>]+>/g, ""))
        .replace(/\s+/g, " ")
        .trim();
      const cleanHref = href.trim();
      if (!label) return "";
      if (!cleanHref || cleanHref.startsWith("javascript:") || cleanHref.startsWith("#")) {
        return label;
      }
      return `[${label}](${cleanHref})`;
    },
  );

  // Inline code, bold, italic
  source = source
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const code = decodeXmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
      return code ? `\`${code}\`` : "";
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, "").trim();
      return txt ? `**${txt}**` : "";
    })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, "").trim();
      return txt ? `*${txt}*` : "";
    });

  // Blockquotes & lists & breaks
  source = source
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const text = decodeXmlEntities(inner.replace(/<[^>]+>/g, ""))
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => `> ${l}`)
        .join("\n");
      return text ? `\n\n${text}\n\n` : "\n\n";
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      return text ? `\n- ${text}` : "";
    })
    .replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|tr|ul|ol|table|figure|figcaption)>/gi, "\n\n")
    .replace(/<(td|th)\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  source = decodeXmlEntities(cleanInvisibleChars(source));
  source = source
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Restore fenced code blocks
  source = source.replace(/@@CODEBLOCK_(\d+)@@/g, (_m, idx: string) => {
    return codeBlocks[Number(idx)] ?? "";
  });

  return mergeAdjacentMarkdownLinks(source);
}

export class TextImporter implements SourceImporter {
  readonly name = "text";

  canHandle(input: IngestInput): boolean {
    return input.kind === "text";
  }

  async normalize(input: IngestInput): Promise<NormalizedSource> {
    const body = (input.content ?? "").trim();
    if (!body) {
      throw new Error("Text ingest requires non-empty content.");
    }
    return {
      title: input.title ?? null,
      body,
      sourceChannel: input.sourceChannel ?? "manual-text",
      sourceRef: input.sourceRef ?? `text:${generateUlid()}`,
      attachment: null,
    };
  }
}

export class MarkdownFileImporter implements SourceImporter {
  readonly name = "markdown-file";

  canHandle(input: IngestInput): boolean {
    if (input.kind !== "file" || !input.filePath) return false;
    const ext = path.extname(input.filePath).toLowerCase();
    return ext === ".md" || ext === ".markdown" || ext === ".txt" || ext === "";
  }

  async normalize(input: IngestInput): Promise<NormalizedSource> {
    const filePath = path.resolve(input.filePath!);
    const rawBody = (await readFile(filePath, "utf8")).trim();
    if (!rawBody) throw new Error(`File is empty: ${filePath}`);

    const baseDir = path.dirname(filePath);
    const assets: ExtractedAsset[] = [];
    const usedNames = new Set<string>();
    const pathToAssetName = new Map<string, string>();

    const imgRegex = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
    const replacements: Array<{ full: string; alt: string; target: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = imgRegex.exec(rawBody)) !== null) {
      replacements.push({
        full: match[0],
        alt: match[1] ?? "",
        target: (match[2] ?? "").trim().replace(/^<|>$/g, ""),
      });
    }

    let body = rawBody;
    for (const rep of replacements) {
      if (assets.length >= MAX_EXTRACTED_ASSETS) break;
      const targetNoTitle = rep.target.split(/\s+"/)[0]?.trim() ?? rep.target;
      if (
        !targetNoTitle ||
        /^https?:\/\//i.test(targetNoTitle) ||
        targetNoTitle.startsWith("data:") ||
        targetNoTitle.startsWith("{{ASSET:")
      ) {
        continue;
      }
      const ext = path.extname(targetNoTitle).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(ext)) continue;

      const resolvedImg = path.resolve(baseDir, decodeURIComponent(targetNoTitle));
      if (!existsSync(resolvedImg)) continue;

      let assetName = pathToAssetName.get(resolvedImg);
      if (!assetName) {
        try {
          const data = await readFile(resolvedImg);
          if (data.byteLength === 0 || data.byteLength > MAX_SINGLE_ASSET_BYTES) continue;
          assetName = uniqueAssetFilename(usedNames, path.basename(resolvedImg), ext);
          pathToAssetName.set(resolvedImg, assetName);
          assets.push({ filename: assetName, data: new Uint8Array(data) });
        } catch {
          continue;
        }
      }
      body = body.replace(rep.full, `![${rep.alt}]({{ASSET:${assetName}}})`);
    }

    return {
      title: input.title ?? path.basename(filePath, path.extname(filePath)),
      body,
      sourceChannel: input.sourceChannel ?? "local-file",
      sourceRef: input.sourceRef ?? path.basename(filePath),
      attachment: null,
      ...(assets.length > 0 ? { assets } : {}),
    };
  }
}

export class HtmlImporter implements SourceImporter {
  readonly name = "html";

  canHandle(input: IngestInput): boolean {
    if (input.kind === "url" && Boolean(input.url)) return true;
    if (input.kind === "file" && input.filePath) {
      const ext = path.extname(input.filePath).toLowerCase();
      return ext === ".html" || ext === ".htm";
    }
    return false;
  }

  async normalize(input: IngestInput): Promise<NormalizedSource> {
    let html: string;
    let ref: string;
    let channel: string;
    let baseUrl: string | null = null;
    let baseDir: string | null = null;

    if (input.kind === "url" && input.url) {
      const resp = await fetch(input.url, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        throw new Error(`Failed to fetch URL (${resp.status}): ${input.url}`);
      }
      html = await resp.text();
      ref = input.url;
      baseUrl = input.url;
      channel = input.sourceChannel ?? "web-url";
    } else {
      const filePath = path.resolve(input.filePath!);
      html = await readFile(filePath, "utf8");
      ref = path.basename(filePath);
      baseDir = path.dirname(filePath);
      channel = input.sourceChannel ?? "local-html";
    }

    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = titleMatch
      ? decodeXmlEntities(titleMatch[1]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim()
      : null;

    // Collect candidate image URLs/paths referenced in HTML and fetch/copy into assets
    const rawImgSrcs: string[] = [];
    const imgTagRe = /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = imgTagRe.exec(html)) !== null) {
      const src = m[1]?.trim();
      if (src && !src.startsWith("data:") && !rawImgSrcs.includes(src)) {
        rawImgSrcs.push(src);
      }
    }

    const assets: ExtractedAsset[] = [];
    const usedNames = new Set<string>();
    const srcToAsset = new Map<string, string>();

    for (const src of rawImgSrcs.slice(0, MAX_EXTRACTED_ASSETS)) {
      try {
        if (baseDir && !/^https?:\/\//i.test(src)) {
          const resolved = path.resolve(baseDir, decodeURIComponent(src.split("?")[0]!));
          if (!existsSync(resolved)) continue;
          const data = await readFile(resolved);
          if (data.byteLength === 0 || data.byteLength > MAX_SINGLE_ASSET_BYTES) continue;
          const ext = path.extname(resolved).toLowerCase() || ".png";
          const name = uniqueAssetFilename(usedNames, path.basename(resolved), ext);
          assets.push({ filename: name, data: new Uint8Array(data) });
          srcToAsset.set(src, name);
        } else if (baseUrl || /^https?:\/\//i.test(src)) {
          const resolvedUrl = baseUrl ? new URL(src, baseUrl).href : src;
          const resp = await fetch(resolvedUrl, { signal: AbortSignal.timeout(5_000) });
          if (!resp.ok) continue;
          const ct = resp.headers.get("content-type") ?? "";
          if (!ct.startsWith("image/")) continue;
          const buf = new Uint8Array(await resp.arrayBuffer());
          if (buf.byteLength === 0 || buf.byteLength > MAX_SINGLE_ASSET_BYTES) continue;
          const urlPath = new URL(resolvedUrl).pathname;
          const extFromCt =
            ct.includes("jpeg") || ct.includes("jpg")
              ? ".jpg"
              : ct.includes("webp")
                ? ".webp"
                : ct.includes("gif")
                  ? ".gif"
                  : ct.includes("svg")
                    ? ".svg"
                    : ".png";
          const rawName = path.basename(urlPath) || `img${extFromCt}`;
          const name = uniqueAssetFilename(usedNames, rawName, extFromCt);
          assets.push({ filename: name, data: buf });
          srcToAsset.set(src, name);
        }
      } catch {
        // Keep original URL on image fetch failure
      }
    }

    const body = htmlToMarkdownSync(html, (src, alt) => {
      const assetName = srcToAsset.get(src);
      return assetName ? `![${alt}]({{ASSET:${assetName}}})` : null;
    });

    if (!body) throw new Error(`No extractable text found in ${ref}`);

    return {
      title: input.title ?? title,
      body,
      sourceChannel: channel,
      sourceRef: input.sourceRef ?? ref,
      attachment: null,
      ...(assets.length > 0 ? { assets } : {}),
    };
  }
}

export class DocxImporter implements SourceImporter {
  readonly name = "docx";

  canHandle(input: IngestInput): boolean {
    return (
      input.kind === "file" &&
      Boolean(input.filePath) &&
      path.extname(input.filePath!).toLowerCase() === ".docx"
    );
  }

  async normalize(input: IngestInput): Promise<NormalizedSource> {
    const filePath = path.resolve(input.filePath!);
    const xml = execFileSync("unzip", ["-p", filePath, "word/document.xml"], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });

    // Read relationships to map embedded rId -> word/media/* images and hyperlinks
    const relMap = new Map<string, { target: string; type: string }>();
    try {
      const relsXml = execFileSync(
        "unzip",
        ["-p", filePath, "word/_rels/document.xml.rels"],
        { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      );
      const relRe = /<Relationship\b[^>]*>/g;
      let rmMatch: RegExpExecArray | null;
      while ((rmMatch = relRe.exec(relsXml)) !== null) {
        const tag = rmMatch[0];
        const id = /\bId="([^"]+)"/.exec(tag)?.[1];
        const target = /\bTarget="([^"]+)"/.exec(tag)?.[1];
        const type = /\bType="([^"]+)"/.exec(tag)?.[1] ?? "";
        if (id && target) relMap.set(id, { target, type });
      }
    } catch {
      // Optional rels file
    }

    const assets: ExtractedAsset[] = [];
    const usedNames = new Set<string>();
    const rIdToAsset = new Map<string, string>();

    const extractDocxImage = (rId: string): string | null => {
      if (rIdToAsset.has(rId)) return rIdToAsset.get(rId)!;
      if (assets.length >= MAX_EXTRACTED_ASSETS) return null;
      const rel = relMap.get(rId);
      if (!rel || !rel.type.includes("/image")) return null;
      const zipPath = rel.target.startsWith("word/")
        ? rel.target
        : `word/${rel.target.replace(/^\/+/, "")}`;
      try {
        const data = execFileSync("unzip", ["-p", filePath, zipPath], {
          maxBuffer: MAX_SINGLE_ASSET_BYTES,
        });
        if (!data || data.byteLength === 0) return null;
        const ext = path.extname(zipPath).toLowerCase() || ".png";
        const name = uniqueAssetFilename(usedNames, path.basename(zipPath), ext);
        assets.push({ filename: name, data: new Uint8Array(data) });
        rIdToAsset.set(rId, name);
        return name;
      } catch {
        return null;
      }
    };

    const renderParagraph = (pXml: string): string => {
      const styleVal = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(pXml)?.[1] ?? "";
      const isList = /<w:numPr\b/.test(pXml);
      let headingLevel = 0;
      if (/^Title$/i.test(styleVal)) headingLevel = 1;
      else {
        const hMatch = /^Heading([1-6])$/i.exec(styleVal);
        if (hMatch) headingLevel = Number(hMatch[1]);
      }

      const pieces: string[] = [];
      // Extract embedded images & text runs in document order
      const tokenRe = /<w:r\b[\s\S]*?<\/w:r>|<a:blip\b[^>]*r:embed="([^"]+)"[^>]*\/?>/g;
      let tok: RegExpExecArray | null;
      while ((tok = tokenRe.exec(pXml)) !== null) {
        if (tok[1]) {
          const asset = extractDocxImage(tok[1]);
          if (asset) pieces.push(`\n\n![Figure]({{ASSET:${asset}}})\n\n`);
          continue;
        }
        const runXml = tok[0];
        const blipMatch = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(runXml);
        if (blipMatch?.[1]) {
          const asset = extractDocxImage(blipMatch[1]);
          if (asset) pieces.push(`\n\n![Figure]({{ASSET:${asset}}})\n\n`);
        }
        const texts = Array.from(runXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)).map(
          (t) => decodeXmlEntities(t[1] ?? ""),
        );
        let txt = texts.join("");
        if (!txt) continue;
        const isBold = /<w:b(?:\s*\/>|\s+w:val="(?:1|true)")/.test(runXml);
        const isItalic = /<w:i(?:\s*\/>|\s+w:val="(?:1|true)")/.test(runXml);
        if (headingLevel === 0 && txt.trim()) {
          if (isBold && isItalic) txt = `***${txt.trim()}***`;
          else if (isBold) txt = `**${txt.trim()}**`;
          else if (isItalic) txt = `*${txt.trim()}*`;
        }
        pieces.push(txt);
      }

      const combined = pieces.join("").replace(/[ \t]+/g, " ").trim();
      if (!combined) return "";
      if (headingLevel > 0) {
        return `${"#".repeat(headingLevel)} ${combined.replace(/\n+/g, " ")}`;
      }
      if (isList) {
        return `- ${combined}`;
      }
      return combined;
    };

    const blocks: string[] = [];
    const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
    let bm: RegExpExecArray | null;
    while ((bm = blockRe.exec(xml)) !== null) {
      const chunk = bm[0];
      if (chunk.startsWith("<w:tbl")) {
        const rows = Array.from(chunk.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)).map((r) =>
          Array.from(r[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)).map((c) =>
            Array.from(c[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g))
              .map((t) => decodeXmlEntities(t[1] ?? ""))
              .join("")
              .replace(/\s+/g, " ")
              .replace(/\|/g, "\\|")
              .trim(),
          ),
        );
        const nonEmpty = rows.filter((r) => r.some((cell) => cell.length > 0));
        if (nonEmpty.length > 0) {
          const cols = Math.max(...nonEmpty.map((r) => r.length));
          const pad = (r: string[]) =>
            Array.from({ length: cols }, (_, i) => r[i] ?? "");
          const header = `| ${pad(nonEmpty[0]!).join(" | ")} |`;
          const sep = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
          const rest = nonEmpty
            .slice(1)
            .map((r) => `| ${pad(r).join(" | ")} |`);
          blocks.push([header, sep, ...rest].join("\n"));
        }
      } else {
        const rendered = renderParagraph(chunk);
        if (rendered) blocks.push(rendered);
      }
    }

    const body = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!body) throw new Error(`No extractable text found in DOCX: ${filePath}`);

    const firstHeading = body
      .split("\n")
      .find((l) => l.startsWith("# "))
      ?.slice(2)
      .trim();

    return {
      title: input.title ?? firstHeading ?? path.basename(filePath, ".docx"),
      body,
      sourceChannel: input.sourceChannel ?? "docx",
      sourceRef: input.sourceRef ?? path.basename(filePath),
      attachment: path.basename(filePath),
      ...(assets.length > 0 ? { assets } : {}),
    };
  }
}

interface PdfFontSpec {
  id: string;
  size: number;
  family: string;
  color: string;
}

interface PdfTextSpan {
  top: number;
  left: number;
  width: number;
  height: number;
  fontId: string;
  markdown: string;
  plain: string;
}

interface PdfImageBox {
  kind: "image";
  pageNumber: number;
  top: number;
  left: number;
  width: number;
  height: number;
  src: string;
}

interface PdfVisualLine {
  kind: "line";
  pageNumber: number;
  top: number;
  bottom: number;
  left: number;
  fontSize: number;
  fontFamily: string;
  height: number;
  isBold: boolean;
  markdown: string;
  plain: string;
}

function parseXmlAttr(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m?.[1] ?? "";
}

function renderPdfTextInnerXml(innerXml: string): { markdown: string; plain: string } {
  const plain = cleanInvisibleChars(
    decodeXmlEntities(innerXml.replace(/<[^>]+>/g, "")),
  );
  if (!plain.trim()) {
    return { markdown: "", plain: "" };
  }

  // Convert poppler inline tags (<a>, <b>, <i>) to Markdown while preserving spacing
  let md = innerXml;
  md = md.replace(
    /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => {
      const cleanHref = decodeXmlEntities(href).trim();
      const label = cleanInvisibleChars(
        decodeXmlEntities(inner.replace(/<[^>]+>/g, "")),
      );
      if (!label.trim()) return label;
      if (!cleanHref || cleanHref.startsWith("#")) return label;
      const lead = /^\s+/.exec(label)?.[0] ?? "";
      const trail = /\s+$/.exec(label)?.[0] ?? "";
      return `${lead}[${label.trim()}](${cleanHref})${trail}`;
    },
  );
  md = md.replace(/<b\b[^>]*>([\s\S]*?)<\/b>/gi, (_m, inner: string) => {
    const t = cleanInvisibleChars(decodeXmlEntities(inner.replace(/<[^>]+>/g, "")));
    if (!t.trim()) return t;
    const lead = /^\s+/.exec(t)?.[0] ?? "";
    const trail = /\s+$/.exec(t)?.[0] ?? "";
    return `${lead}**${t.trim()}**${trail}`;
  });
  md = md.replace(/<i\b[^>]*>([\s\S]*?)<\/i>/gi, (_m, inner: string) => {
    const t = cleanInvisibleChars(decodeXmlEntities(inner.replace(/<[^>]+>/g, "")));
    if (!t.trim()) return t;
    const lead = /^\s+/.exec(t)?.[0] ?? "";
    const trail = /\s+$/.exec(t)?.[0] ?? "";
    return `${lead}*${t.trim()}*${trail}`;
  });
  md = cleanInvisibleChars(decodeXmlEntities(md.replace(/<[^>]+>/g, "")));

  return { markdown: md, plain };
}

function normalizeMarginSignature(text: string): string {
  return text
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isStandalonePageNumber(text: string): boolean {
  const t = text.trim();
  return /^(?:page\s*)?\d+(?:\s*\/\s*\d+)?$|^[-–—]\s*\d+\s*[-–—]$/i.test(t);
}

/**
 * Convert poppler `pdftohtml -xml` output + extracted images into structured Markdown
 * with headings, flowing paragraphs, lists, hyperlinks, and in-place image references.
 */
export async function convertPdfXmlToMarkdown(
  xml: string,
): Promise<{ title: string | null; body: string; assets: ExtractedAsset[] }> {
  const fontSpecs = new Map<string, PdfFontSpec>();
  const fontRe = /<fontspec\b[^>]*\/>/g;
  let fm: RegExpExecArray | null;
  while ((fm = fontRe.exec(xml)) !== null) {
    const tag = fm[0];
    const id = parseXmlAttr(tag, "id");
    const size = Number(parseXmlAttr(tag, "size")) || 12;
    const family = parseXmlAttr(tag, "family");
    const color = parseXmlAttr(tag, "color");
    if (id) fontSpecs.set(id, { id, size, family, color });
  }

  interface ParsedPage {
    number: number;
    height: number;
    width: number;
    lines: PdfVisualLine[];
    images: PdfImageBox[];
  }

  const pages: ParsedPage[] = [];
  const pageRe = /<page\b([^>]*)>([\s\S]*?)<\/page>/g;
  let pm: RegExpExecArray | null;

  while ((pm = pageRe.exec(xml)) !== null) {
    const attrs = pm[1] ?? "";
    const inner = pm[2] ?? "";
    const pageNumber = Number(parseXmlAttr(attrs, "number")) || pages.length + 1;
    const height = Number(parseXmlAttr(attrs, "height")) || 1000;
    const width = Number(parseXmlAttr(attrs, "width")) || 800;

    // Parse text spans
    const spans: PdfTextSpan[] = [];
    const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
    let tm: RegExpExecArray | null;
    while ((tm = textRe.exec(inner)) !== null) {
      const tAttrs = tm[1] ?? "";
      const rendered = renderPdfTextInnerXml(tm[2] ?? "");
      if (!rendered.plain.trim()) continue;
      spans.push({
        top: Number(parseXmlAttr(tAttrs, "top")) || 0,
        left: Number(parseXmlAttr(tAttrs, "left")) || 0,
        width: Number(parseXmlAttr(tAttrs, "width")) || 0,
        height: Number(parseXmlAttr(tAttrs, "height")) || 14,
        fontId: parseXmlAttr(tAttrs, "font"),
        markdown: rendered.markdown,
        plain: rendered.plain,
      });
    }

    // Group spans into visual lines (same `top` within 4px, sorted left-to-right)
    spans.sort((a, b) => a.top - b.top || a.left - b.left);
    const grouped: PdfTextSpan[][] = [];
    for (const span of spans) {
      const target = grouped.find((g) => Math.abs(g[0]!.top - span.top) <= 4);
      if (target) target.push(span);
      else grouped.push([span]);
    }

    const lines: PdfVisualLine[] = [];
    for (const g of grouped) {
      g.sort((a, b) => a.left - b.left);
      let mdOut = "";
      let plainOut = "";
      let weightedSize = 0;
      let totalChars = 0;
      let boldChars = 0;
      const familyWeights = new Map<string, number>();
      let maxHeight = 0;
      let minTop = Number.POSITIVE_INFINITY;
      let maxBottom = 0;

      for (let i = 0; i < g.length; i++) {
        const s = g[i]!;
        const prev = i > 0 ? g[i - 1]! : null;
        const spec = fontSpecs.get(s.fontId);
        const sz = spec?.size ?? Math.round(s.height * 0.85);
        const fam = spec?.family ?? "";
        const charLen = s.plain.trim().length;
        weightedSize += sz * charLen;
        totalChars += charLen;
        if (fam) {
          familyWeights.set(fam, (familyWeights.get(fam) ?? 0) + charLen);
        }
        if (spec?.family?.toLowerCase().includes("bold") || s.markdown.includes("**")) {
          boldChars += charLen;
        }
        maxHeight = Math.max(maxHeight, s.height);
        minTop = Math.min(minTop, s.top);
        maxBottom = Math.max(maxBottom, s.top + s.height);

        // Insert space between adjacent spans when visually separated
        if (prev) {
          const gap = s.left - (prev.left + prev.width);
          const needsSpace =
            gap > 2 &&
            !plainOut.endsWith(" ") &&
            !s.plain.startsWith(" ") &&
            !/^[,.;:!?)\]}]/.test(s.plain.trim());
          if (needsSpace) {
            mdOut += " ";
            plainOut += " ";
          }
        }
        mdOut += s.markdown;
        plainOut += s.plain;
      }

      const cleanPlain = plainOut.replace(/[ \t]+/g, " ").trim();
      const cleanMd = mergeAdjacentMarkdownLinks(mdOut.replace(/[ \t]+/g, " ").trim());
      if (!cleanPlain) continue;

      let dominantFamily = "";
      let maxFamW = -1;
      for (const [fam, w] of familyWeights.entries()) {
        if (w > maxFamW) {
          maxFamW = w;
          dominantFamily = fam;
        }
      }

      lines.push({
        kind: "line",
        pageNumber,
        top: minTop,
        bottom: maxBottom,
        left: g[0]!.left,
        fontSize: totalChars > 0 ? weightedSize / totalChars : 14,
        fontFamily: dominantFamily,
        height: maxHeight || 16,
        isBold: totalChars > 0 && boldChars / totalChars >= 0.7,
        markdown: cleanMd,
        plain: cleanPlain,
      });
    }

    // Parse image elements
    const images: PdfImageBox[] = [];
    const imgRe = /<image\b([^>]*)\/>/g;
    let im: RegExpExecArray | null;
    while ((im = imgRe.exec(inner)) !== null) {
      const iAttrs = im[1] ?? "";
      const imgW = Number(parseXmlAttr(iAttrs, "width")) || 0;
      const imgH = Number(parseXmlAttr(iAttrs, "height")) || 0;
      const src = parseXmlAttr(iAttrs, "src");
      // Filter out tiny decorative icons/avatars (e.g. 27x27 X avatar)
      if (!src || (imgW <= 48 && imgH <= 48) || imgW < 32 || imgH < 32) {
        continue;
      }
      images.push({
        kind: "image",
        pageNumber,
        top: Number(parseXmlAttr(iAttrs, "top")) || 0,
        left: Number(parseXmlAttr(iAttrs, "left")) || 0,
        width: imgW,
        height: imgH,
        src,
      });
    }

    pages.push({ number: pageNumber, height, width, lines, images });
  }

  // Detect repeated top/bottom margin boilerplate across pages (Chrome print headers/footers)
  const marginCounts = new Map<string, Set<number>>();
  if (pages.length >= 2) {
    for (const page of pages) {
      for (const line of page.lines) {
        const inMargin =
          line.top < page.height * 0.055 || line.top > page.height * 0.94;
        if (!inMargin) continue;
        const sig = normalizeMarginSignature(line.plain);
        if (!sig) continue;
        const set = marginCounts.get(sig) ?? new Set<number>();
        set.add(page.number);
        marginCounts.set(sig, set);
      }
    }
  }

  const repeatedMargins = new Set<string>();
  for (const [sig, pageSet] of marginCounts.entries()) {
    if (pageSet.size >= 2) repeatedMargins.add(sig);
  }

  // Determine document body font size & family (weighted mode across non-margin lines)
  const sizeHistogram = new Map<number, number>();
  const bodyFamilyHistogram = new Map<string, number>();
  for (const page of pages) {
    for (const line of page.lines) {
      const inMargin =
        line.top < page.height * 0.055 || line.top > page.height * 0.94;
      if (inMargin && (repeatedMargins.has(normalizeMarginSignature(line.plain)) || isStandalonePageNumber(line.plain))) {
        continue;
      }
      const bucket = Math.round(line.fontSize);
      sizeHistogram.set(bucket, (sizeHistogram.get(bucket) ?? 0) + line.plain.length);
      if (line.fontFamily) {
        bodyFamilyHistogram.set(
          line.fontFamily,
          (bodyFamilyHistogram.get(line.fontFamily) ?? 0) + line.plain.length,
        );
      }
    }
  }
  let bodySize = 14;
  let maxWeight = -1;
  for (const [sz, weight] of sizeHistogram.entries()) {
    if (weight > maxWeight) {
      maxWeight = weight;
      bodySize = sz;
    }
  }
  let bodyFamily = "";
  let maxBodyFamWeight = -1;
  for (const [fam, weight] of bodyFamilyHistogram.entries()) {
    if (weight > maxBodyFamWeight) {
      maxBodyFamWeight = weight;
      bodyFamily = fam;
    }
  }

  // Extract assets and reconstruct structured Markdown blocks in exact reading order
  const assets: ExtractedAsset[] = [];
  const usedNames = new Set<string>();
  const blocks: Array<
    | { type: "heading"; level: number; text: string }
    | { type: "paragraph"; text: string }
    | { type: "list"; text: string }
    | { type: "image"; text: string }
  > = [];

  let firstH1: string | null = null;

  for (const page of pages) {
    const filteredLines = page.lines.filter((line) => {
      const inMargin =
        line.top < page.height * 0.055 || line.top > page.height * 0.94;
      if (inMargin) {
        if (
          repeatedMargins.has(normalizeMarginSignature(line.plain)) ||
          isStandalonePageNumber(line.plain)
        ) {
          return false;
        }
      }
      return true;
    });

    const pageItems: Array<PdfVisualLine | PdfImageBox> = [
      ...filteredLines,
      ...page.images,
    ].sort((a, b) => a.top - b.top || a.left - b.left);

    let imgCounter = 0;
    let prevLine: PdfVisualLine | null = null;

    for (const item of pageItems) {
      if (item.kind === "image") {
        prevLine = null;
        if (assets.length >= MAX_EXTRACTED_ASSETS) continue;
        if (!existsSync(item.src)) continue;
        try {
          const data = await readFile(item.src);
          if (data.byteLength === 0 || data.byteLength > MAX_SINGLE_ASSET_BYTES) continue;
          imgCounter++;
          const ext = path.extname(item.src).toLowerCase() || ".png";
          const desired = `page-${String(page.number).padStart(2, "0")}-img-${String(imgCounter).padStart(2, "0")}${ext}`;
          const filename = uniqueAssetFilename(usedNames, desired, ext);
          assets.push({ filename, data: new Uint8Array(data) });
          blocks.push({
            type: "image",
            text: `![Page ${page.number} Figure ${imgCounter}]({{ASSET:${filename}}})`,
          });
        } catch {
          // Skip unreadable image file
        }
        continue;
      }

      // Classify text line: heading vs list vs paragraph
      const ratio = item.fontSize / Math.max(bodySize, 1);
      const distinctHeadingFace =
        Boolean(item.fontFamily && bodyFamily && item.fontFamily !== bodyFamily) ||
        item.isBold;
      const listMatch = /^(?:(\d+[.)])\s+|([•▪◦‣–—*-])\s+)(.*)$/.exec(item.plain);
      let headingLevel = 0;
      if (!listMatch && item.plain.length <= 160) {
        if (ratio >= 1.45) headingLevel = 1;
        else if (ratio >= 1.15) headingLevel = 2;
        else if (ratio > 1.03 && distinctHeadingFace) headingLevel = 2;
        else if (
          distinctHeadingFace &&
          ratio >= 0.98 &&
          item.plain.length <= 80 &&
          !/[.。!?,;:]$/.test(item.plain) &&
          prevLine !== null &&
          item.top - prevLine.top > Math.max(prevLine.height, item.height) * 1.75
        ) {
          headingLevel = 3;
        }
      }

      const dy = prevLine ? item.top - prevLine.top : Number.POSITIVE_INFINITY;
      const lineStep = prevLine ? Math.max(prevLine.height, item.height) : item.height;
      const isTightContinuation = prevLine !== null && dy <= lineStep * 1.75;

      if (headingLevel > 0) {
        const last = blocks[blocks.length - 1];
        const headingText = item.plain;
        if (last && last.type === "heading" && last.level === headingLevel && isTightContinuation) {
          last.text = `${last.text} ${headingText}`.replace(/\s+/g, " ").trim();
        } else {
          blocks.push({ type: "heading", level: headingLevel, text: headingText });
          if (headingLevel === 1 && !firstH1) firstH1 = headingText;
        }
      } else if (listMatch) {
        const normalizedMd = item.markdown.replace(/^[•▪◦‣–—]\s+/, "- ");
        blocks.push({ type: "list", text: normalizedMd });
      } else {
        const last = blocks[blocks.length - 1];
        const crossPageContinuation =
          prevLine === null &&
          last !== undefined &&
          (last.type === "paragraph" || last.type === "list") &&
          !/[.!?:。！？；]$/.test(last.text.trim()) &&
          /^[a-z0-9(\u4e00-\u9fff]/.test(item.plain);

        if (
          last &&
          (last.type === "paragraph" || last.type === "list") &&
          (isTightContinuation || crossPageContinuation)
        ) {
          const joiner = last.text.endsWith("-") && /^[a-z]/.test(item.markdown) ? "" : " ";
          const base = joiner === "" ? last.text.slice(0, -1) : last.text;
          last.text = mergeAdjacentMarkdownLinks(`${base}${joiner}${item.markdown}`);
        } else {
          blocks.push({ type: "paragraph", text: item.markdown });
        }
      }

      prevLine = item;
    }
  }

  // Serialize blocks into clean Markdown
  const mdParts: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const prev = i > 0 ? blocks[i - 1]! : null;
    if (b.type === "heading") {
      mdParts.push(`${prev ? "\n\n" : ""}${"#".repeat(b.level)} ${b.text}`);
    } else if (b.type === "list") {
      mdParts.push(`${prev && prev.type === "list" ? "\n" : prev ? "\n\n" : ""}${b.text}`);
    } else {
      mdParts.push(`${prev ? "\n\n" : ""}${b.text}`);
    }
  }

  const body = mergeAdjacentMarkdownLinks(mdParts.join(""))
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title: firstH1, body, assets };
}

export class PdfImporter implements SourceImporter {
  readonly name = "pdf";

  canHandle(input: IngestInput): boolean {
    return (
      input.kind === "file" &&
      Boolean(input.filePath) &&
      path.extname(input.filePath!).toLowerCase() === ".pdf"
    );
  }

  async normalize(input: IngestInput): Promise<NormalizedSource> {
    const filePath = path.resolve(input.filePath!);
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "zhi-pdf-"));

    try {
      // Primary path: poppler `pdftohtml -xml` preserves headings, links, paragraphs, and in-place images
      try {
        const outPrefix = path.join(tmpDir, "doc");
        execFileSync("pdftohtml", ["-xml", "-nodrm", "-q", filePath, outPrefix], {
          encoding: "utf8",
          maxBuffer: 40 * 1024 * 1024,
        });
        const xmlPath = `${outPrefix}.xml`;
        if (existsSync(xmlPath)) {
          const xml = await readFile(xmlPath, "utf8");
          const converted = await convertPdfXmlToMarkdown(xml);
          if (converted.body) {
            return {
              title: input.title ?? converted.title ?? path.basename(filePath, ".pdf"),
              body: converted.body,
              sourceChannel: input.sourceChannel ?? "pdf",
              sourceRef: input.sourceRef ?? path.basename(filePath),
              attachment: path.basename(filePath),
              ...(converted.assets.length > 0 ? { assets: converted.assets } : {}),
            };
          }
        }
      } catch {
        // Fall through to pdftotext fallback below
      }

      // Fallback path: plain `pdftotext` when pdftohtml is absent or fails
      try {
        const text = cleanInvisibleChars(
          execFileSync("pdftotext", [filePath, "-"], {
            encoding: "utf8",
            maxBuffer: 20 * 1024 * 1024,
          }),
        ).trim();
        if (!text) throw new Error("pdftotext returned empty text");
        return {
          title: input.title ?? path.basename(filePath, ".pdf"),
          body: text,
          sourceChannel: input.sourceChannel ?? "pdf",
          sourceRef: input.sourceRef ?? path.basename(filePath),
          attachment: path.basename(filePath),
        };
      } catch (err) {
        throw new Error(
          `PDF extraction requires "pdftohtml" or "pdftotext" (poppler) on PATH: ${(err as Error).message}`,
        );
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export class ImporterRegistry {
  private readonly importers: SourceImporter[];

  constructor(importers?: SourceImporter[]) {
    this.importers = importers ?? [
      new TextImporter(),
      new MarkdownFileImporter(),
      new HtmlImporter(),
      new DocxImporter(),
      new PdfImporter(),
    ];
  }

  register(importer: SourceImporter): void {
    this.importers.unshift(importer);
  }

  resolve(input: IngestInput): SourceImporter {
    const found = this.importers.find((imp) => imp.canHandle(input));
    if (!found) {
      throw new Error(
        `No importer registered for kind=${input.kind} file=${input.filePath ?? "-"}`,
      );
    }
    return found;
  }
}

export interface IngestResult {
  rawId: string;
  rawPath: string;
  uri: string;
  deduplicated: boolean;
  queuedForConsolidation: boolean;
  assetsCount?: number | undefined;
}

export async function ingestSource(
  store: ZhiStore,
  index: ZhiIndex | null,
  input: IngestInput,
  options?: {
    registry?: ImporterRegistry | undefined;
    embedder?: EmbeddingProvider | undefined;
    queueForConsolidation?: boolean | undefined;
    now?: Date | undefined;
  },
): Promise<IngestResult> {
  const registry = options?.registry ?? new ImporterRegistry();
  const importer = registry.resolve(input);
  const normalized = await importer.normalize(input);
  const contentHash = hashBody(normalized.body);
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();

  // Deduplicate identical raw content within the same scope
  const existingRawFiles = await store.storage.list("raw");
  for (const entry of existingRawFiles) {
    if (!entry.path.endsWith(".raw.md")) continue;
    const snap = await store.storage.read(entry.path);
    if (!snap) continue;
    if (
      snap.content.includes(`content_hash: ${contentHash}`) &&
      snap.content.includes(`scope: ${input.scope}`)
    ) {
      const idMatch = /^id:\s*(\S+)/m.exec(snap.content);
      const uriMatch = /^uri:\s*(\S+)/m.exec(snap.content);
      if (idMatch && uriMatch) {
        return {
          rawId: idMatch[1]!,
          rawPath: entry.path,
          uri: uriMatch[1]!,
          deduplicated: true,
          queuedForConsolidation: false,
        };
      }
    }
  }

  const id = generateUlid(now.getTime());
  const year = nowIso.slice(0, 4);
  const month = nowIso.slice(5, 7);
  const rawPath = `raw/${year}/${month}/${id}.raw.md`;
  const uri = `zhi://raw/${year}/${month}/${id.toLowerCase()}`;

  let finalBody = normalized.body;
  let assetsCount = 0;

  if (normalized.assets && normalized.assets.length > 0 && store.storage.writeBinary) {
    const assetsDir = `raw/${year}/${month}/${id}.assets`;
    for (const asset of normalized.assets) {
      await store.storage.writeBinary(`${assetsDir}/${asset.filename}`, asset.data);
      assetsCount++;
    }
    finalBody = finalBody.replace(
      /\{\{ASSET:([^}]+)\}\}/g,
      (_m, filename: string) => `${id}.assets/${filename}`,
    );
  }

  const rawDoc: RawDocument = {
    frontmatter: {
      id,
      uri,
      scope: input.scope,
      kind: "raw",
      source_channel: normalized.sourceChannel,
      source_ref: normalized.sourceRef,
      title: normalized.title,
      content_hash: contentHash,
      attachment: normalized.attachment,
      ingested_at: nowIso,
    },
    body: finalBody,
  };

  await store.storage.write(rawPath, serializeRawDocument(rawDoc), null);

  if (index) {
    await index.upsertFile(store, rawPath, options?.embedder);
  }

  const shouldQueue = options?.queueForConsolidation ?? true;
  if (shouldQueue) {
    const inboxLine = JSON.stringify({
      type: "ingested_raw",
      rawId: id,
      rawPath,
      scope: input.scope,
      title: normalized.title,
      sourceChannel: normalized.sourceChannel,
      timestamp: nowIso,
    });
    await store.storage.append(`staging/inbox/ingest-${id}.jsonl`, inboxLine);
  }

  return {
    rawId: id,
    rawPath,
    uri,
    deduplicated: false,
    queuedForConsolidation: shouldQueue,
    ...(assetsCount > 0 ? { assetsCount } : {}),
  };
}
