import YAML from "yaml";
import { normalizeLineEndings } from "./hash.ts";
import {
  type DocumentFrontmatter,
  type RawDocument,
  type RawDocumentFrontmatter,
  type ZhiDocument,
  isDocumentKind,
  isDocumentStatus,
  isValidScope,
  isValidUri,
} from "./types.ts";
import { isValidUlid } from "./ulid.ts";

export class FrontmatterValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid frontmatter: ${issues.join("; ")}`);
    this.name = "FrontmatterValidationError";
    this.issues = issues;
  }
}

const FRONTMATTER_REGEX = /^---\n([\s\S]*?)\n---(?:\n|$)/;

function splitFrontmatter(raw: string): { yamlBlock: string; body: string } {
  const normalized = normalizeLineEndings(raw);
  const match = FRONTMATTER_REGEX.exec(normalized);
  if (!match) {
    throw new FrontmatterValidationError([
      "document must start with YAML frontmatter delimited by ---",
    ]);
  }
  const yamlBlock = match[1] ?? "";
  const body = normalized.slice(match[0].length).replace(/^\n+/, "");
  return { yamlBlock, body };
}

function asStringArray(value: unknown, field: string, issues: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    issues.push(`${field} must be an array of strings`);
    return [];
  }
  return value;
}

function asIsoString(value: unknown, field: string, issues: string[]): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    issues.push(`${field} must be a valid ISO-8601 timestamp`);
    return "";
  }
  return value;
}

export function validateFrontmatter(data: unknown): DocumentFrontmatter {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new FrontmatterValidationError(["frontmatter must be a YAML mapping"]);
  }

  const record = data as Record<string, unknown>;
  const issues: string[] = [];

  const id = typeof record.id === "string" ? record.id : "";
  if (!isValidUlid(id)) {
    issues.push("id must be a valid ULID");
  }

  const uri = typeof record.uri === "string" ? record.uri : "";
  if (!isValidUri(uri)) {
    issues.push("uri must match zhi://<logical-path>");
  }

  const scopeRaw = typeof record.scope === "string" ? record.scope : "";
  if (!isValidScope(scopeRaw)) {
    issues.push("scope must be personal, space:<slug>, or session:<id>");
  }

  const kindRaw = typeof record.kind === "string" ? record.kind : "";
  if (!isDocumentKind(kindRaw)) {
    issues.push("kind must be a valid DocumentKind");
  }

  const statusRaw = typeof record.status === "string" ? record.status : "";
  if (!isDocumentStatus(statusRaw)) {
    issues.push("status must be candidate, active, superseded, or retired");
  }

  const pinned = record.pinned === undefined ? false : record.pinned;
  if (typeof pinned !== "boolean") {
    issues.push("pinned must be a boolean");
  }

  const ttlRaw = record.ttl_days === undefined ? null : record.ttl_days;
  if (
    ttlRaw !== null &&
    (typeof ttlRaw !== "number" || !Number.isInteger(ttlRaw) || ttlRaw <= 0)
  ) {
    issues.push("ttl_days must be null or a positive integer");
  }

  const taskStateRaw = record.task_state === undefined ? undefined : record.task_state;
  if (
    taskStateRaw !== undefined &&
    taskStateRaw !== null &&
    taskStateRaw !== "ongoing" &&
    taskStateRaw !== "completed"
  ) {
    issues.push("task_state must be ongoing, completed, or null");
  }

  const supersedes = asStringArray(record.supersedes, "supersedes", issues);

  const supersededBy =
    record.superseded_by === undefined ? null : record.superseded_by;
  if (supersededBy !== null && typeof supersededBy !== "string") {
    issues.push("superseded_by must be null or a string");
  }

  const sources = asStringArray(record.sources, "sources", issues);
  const entities = asStringArray(record.entities, "entities", issues);

  const createdAt = asIsoString(record.created_at, "created_at", issues);
  const updatedAt = asIsoString(record.updated_at, "updated_at", issues);

  const lastAiHash =
    record.last_ai_hash === undefined ? null : record.last_ai_hash;
  if (lastAiHash !== null && typeof lastAiHash !== "string") {
    issues.push("last_ai_hash must be null or a string");
  }

  if (issues.length > 0) {
    throw new FrontmatterValidationError(issues);
  }

  return {
    id,
    uri,
    scope: scopeRaw as DocumentFrontmatter["scope"],
    kind: kindRaw as DocumentFrontmatter["kind"],
    status: statusRaw as DocumentFrontmatter["status"],
    pinned: pinned as boolean,
    ttl_days: ttlRaw as number | null,
    ...(taskStateRaw === "ongoing" || taskStateRaw === "completed"
      ? { task_state: taskStateRaw }
      : {}),
    supersedes,
    superseded_by: supersededBy as string | null,
    sources,
    entities,
    created_at: createdAt,
    updated_at: updatedAt,
    last_ai_hash: lastAiHash as string | null,
  };
}

export function parseMarkdownDocument(raw: string): ZhiDocument {
  const { yamlBlock, body } = splitFrontmatter(raw);
  const parsed = YAML.parse(yamlBlock) as unknown;
  const frontmatter = validateFrontmatter(parsed);
  return { frontmatter, body };
}

export function serializeMarkdownDocument(doc: ZhiDocument): string {
  const validated = validateFrontmatter(doc.frontmatter);
  const ordered: DocumentFrontmatter = {
    id: validated.id,
    uri: validated.uri,
    scope: validated.scope,
    kind: validated.kind,
    status: validated.status,
    pinned: validated.pinned,
    ttl_days: validated.ttl_days,
    ...(validated.task_state ? { task_state: validated.task_state } : {}),
    supersedes: validated.supersedes,
    superseded_by: validated.superseded_by,
    sources: validated.sources,
    entities: validated.entities,
    created_at: validated.created_at,
    updated_at: validated.updated_at,
    last_ai_hash: validated.last_ai_hash,
  };

  const yamlText = YAML.stringify(ordered, { lineWidth: 0 }).trimEnd();
  const cleanBody = normalizeLineEndings(doc.body).trimEnd();
  return cleanBody.length > 0
    ? `---\n${yamlText}\n---\n\n${cleanBody}\n`
    : `---\n${yamlText}\n---\n`;
}

export function validateRawFrontmatter(data: unknown): RawDocumentFrontmatter {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new FrontmatterValidationError(["raw frontmatter must be a YAML mapping"]);
  }
  const record = data as Record<string, unknown>;
  const issues: string[] = [];

  const id = typeof record.id === "string" ? record.id : "";
  if (!isValidUlid(id)) issues.push("id must be a valid ULID");

  const uri = typeof record.uri === "string" ? record.uri : "";
  if (!isValidUri(uri)) issues.push("uri must match zhi://<logical-path>");

  const scopeRaw = typeof record.scope === "string" ? record.scope : "";
  if (!isValidScope(scopeRaw)) {
    issues.push("scope must be personal, space:<slug>, or session:<id>");
  }

  if (record.kind !== "raw") issues.push("kind must be raw");

  const sourceChannel =
    typeof record.source_channel === "string" && record.source_channel.trim()
      ? record.source_channel.trim()
      : "";
  if (!sourceChannel) issues.push("source_channel must be a non-empty string");

  const sourceRef =
    typeof record.source_ref === "string" && record.source_ref.trim()
      ? record.source_ref.trim()
      : "";
  if (!sourceRef) issues.push("source_ref must be a non-empty string");

  const title = record.title === undefined ? null : record.title;
  if (title !== null && typeof title !== "string") {
    issues.push("title must be null or a string");
  }

  const contentHash =
    typeof record.content_hash === "string" && record.content_hash.startsWith("sha256:")
      ? record.content_hash
      : "";
  if (!contentHash) issues.push("content_hash must be a sha256:<hex> string");

  const attachment = record.attachment === undefined ? null : record.attachment;
  if (attachment !== null && typeof attachment !== "string") {
    issues.push("attachment must be null or a string");
  }

  const ingestedAt = asIsoString(record.ingested_at, "ingested_at", issues);

  if (issues.length > 0) {
    throw new FrontmatterValidationError(issues);
  }

  return {
    id,
    uri,
    scope: scopeRaw as RawDocumentFrontmatter["scope"],
    kind: "raw",
    source_channel: sourceChannel,
    source_ref: sourceRef,
    title: title as string | null,
    content_hash: contentHash,
    attachment: attachment as string | null,
    ingested_at: ingestedAt,
  };
}

export function parseRawDocument(raw: string): RawDocument {
  const { yamlBlock, body } = splitFrontmatter(raw);
  const parsed = YAML.parse(yamlBlock) as unknown;
  const frontmatter = validateRawFrontmatter(parsed);
  return { frontmatter, body };
}

export function serializeRawDocument(doc: RawDocument): string {
  const validated = validateRawFrontmatter(doc.frontmatter);
  const yamlText = YAML.stringify(validated, { lineWidth: 0 }).trimEnd();
  const cleanBody = normalizeLineEndings(doc.body).trimEnd();
  return cleanBody.length > 0
    ? `---\n${yamlText}\n---\n\n${cleanBody}\n`
    : `---\n${yamlText}\n---\n`;
}

/**
 * Extract [[target]] or [[target|alias]] wikilinks while ignoring fenced code blocks
 * and inline code spans.
 */
export function extractWikiLinks(body: string): string[] {
  const normalized = normalizeLineEndings(body);
  // Strip fenced code blocks and inline code spans before scanning for links
  const withoutFences = normalized.replace(/```[\s\S]*?```/g, "");
  const withoutInlineCode = withoutFences.replace(/`[^`\n]+`/g, "");

  const seen = new Set<string>();
  const links: string[] = [];
  const regex = /\[\[([^[\]\n]+)\]\]/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(withoutInlineCode)) !== null) {
    const rawTarget = (match[1] ?? "").split("|")[0]?.split("#")[0]?.trim() ?? "";
    if (rawTarget && !seen.has(rawTarget)) {
      seen.add(rawTarget);
      links.push(rawTarget);
    }
  }
  return links;
}
