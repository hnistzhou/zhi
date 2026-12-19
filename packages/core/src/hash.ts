import { createHash } from "node:crypto";

export function normalizeLineEndings(input: string): string {
  return input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function normalizeBodyForHash(body: string): string {
  return normalizeLineEndings(body).trim();
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function hashContent(content: string): string {
  return `sha256:${sha256Hex(normalizeLineEndings(content))}`;
}

export function hashBody(body: string): string {
  return `sha256:${sha256Hex(normalizeBodyForHash(body))}`;
}
