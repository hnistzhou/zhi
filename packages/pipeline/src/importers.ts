import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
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

export interface NormalizedSource {
  title: string | null;
  body: string;
  sourceChannel: string;
  sourceRef: string;
  attachment: string | null;
}

export interface SourceImporter {
  readonly name: string;
  canHandle(input: IngestInput): boolean;
  normalize(input: IngestInput): Promise<NormalizedSource>;
}

export function stripHtmlToText(html: string): { title: string | null; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, " ").trim() : null;

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(br|p|div|li|h[1-6]|tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text: cleaned };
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
    const body = (await readFile(filePath, "utf8")).trim();
    if (!body) throw new Error(`File is empty: ${filePath}`);
    return {
      title: input.title ?? path.basename(filePath, path.extname(filePath)),
      body,
      sourceChannel: input.sourceChannel ?? "local-file",
      sourceRef: input.sourceRef ?? path.basename(filePath),
      attachment: null,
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

    if (input.kind === "url" && input.url) {
      const resp = await fetch(input.url, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        throw new Error(`Failed to fetch URL (${resp.status}): ${input.url}`);
      }
      html = await resp.text();
      ref = input.url;
      channel = input.sourceChannel ?? "web-url";
    } else {
      const filePath = path.resolve(input.filePath!);
      html = await readFile(filePath, "utf8");
      ref = path.basename(filePath);
      channel = input.sourceChannel ?? "local-html";
    }

    const { title, text } = stripHtmlToText(html);
    if (!text) throw new Error(`No extractable text found in ${ref}`);

    return {
      title: input.title ?? title,
      body: text,
      sourceChannel: channel,
      sourceRef: input.sourceRef ?? ref,
      attachment: null,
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
    const text = xml
      .replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    if (!text) throw new Error(`No extractable text found in DOCX: ${filePath}`);
    return {
      title: input.title ?? path.basename(filePath, ".docx"),
      body: text,
      sourceChannel: input.sourceChannel ?? "docx",
      sourceRef: input.sourceRef ?? path.basename(filePath),
      attachment: path.basename(filePath),
    };
  }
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
    try {
      const text = execFileSync("pdftotext", [filePath, "-"], {
        encoding: "utf8",
        maxBuffer: 20 * 1024 * 1024,
      }).trim();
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
        `PDF extraction requires "pdftotext" (poppler) on PATH: ${(err as Error).message}`,
      );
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
    body: normalized.body,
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
  };
}
