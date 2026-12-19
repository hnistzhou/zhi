import { hashBody } from "./hash.ts";
import { parseMarkdownDocument, serializeMarkdownDocument } from "./markdown.ts";
import {
  ConflictError,
  type StorageBackend,
  normalizeLogicalPath,
} from "./storage.ts";
import type { ZhiDocument } from "./types.ts";

export type AiWriteResult =
  | {
      outcome: "written";
      path: string;
      etag: string;
    }
  | {
      outcome: "conflict_preserved";
      path: string;
      conflictPath: string;
      reason: "human_modified" | "concurrent_write" | "unparseable_existing";
    };

function buildConflictPath(docId: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `staging/conflicts/${docId}-${stamp}.proposed.md`;
}

/**
 * Check whether a parsed document has been edited by a human since the last AI write.
 * - If last_ai_hash is null, the file is treated as human-authored (protected).
 * - If hashBody(doc.body) differs from last_ai_hash, a human edited it (protected).
 */
export function isHumanModified(doc: ZhiDocument): boolean {
  if (doc.frontmatter.last_ai_hash === null) {
    return true;
  }
  return hashBody(doc.body) !== doc.frontmatter.last_ai_hash;
}

/**
 * Write a Markdown document on behalf of AI consolidation/extraction.
 * Enforces Constitution Rule 2 & 4 (Human-Wins + Concurrency Safety):
 * - Never overwrites a file edited by a human; writes the AI proposal to staging/conflicts/ instead.
 * - Uses CAS expectedEtag to guard against concurrent writers.
 */
export async function writeDocumentAsAi(
  storage: StorageBackend,
  logicalPath: string,
  proposed: ZhiDocument,
  now: Date = new Date(),
): Promise<AiWriteResult> {
  const normPath = normalizeLogicalPath(logicalPath);
  const existingSnapshot = await storage.read(normPath);

  const stampedDoc: ZhiDocument = {
    frontmatter: {
      ...proposed.frontmatter,
      updated_at: now.toISOString(),
      last_ai_hash: hashBody(proposed.body),
    },
    body: proposed.body,
  };
  const serialized = serializeMarkdownDocument(stampedDoc);

  if (existingSnapshot !== null) {
    let existingDoc: ZhiDocument;
    try {
      existingDoc = parseMarkdownDocument(existingSnapshot.content);
    } catch {
      const conflictPath = buildConflictPath(proposed.frontmatter.id, now);
      await storage.write(conflictPath, serialized);
      return {
        outcome: "conflict_preserved",
        path: normPath,
        conflictPath,
        reason: "unparseable_existing",
      };
    }

    if (isHumanModified(existingDoc)) {
      const conflictPath = buildConflictPath(proposed.frontmatter.id, now);
      await storage.write(conflictPath, serialized);
      return {
        outcome: "conflict_preserved",
        path: normPath,
        conflictPath,
        reason: "human_modified",
      };
    }
  }

  try {
    const result = await storage.write(
      normPath,
      serialized,
      existingSnapshot?.etag ?? null,
    );
    return {
      outcome: "written",
      path: result.path,
      etag: result.etag,
    };
  } catch (err) {
    if (err instanceof ConflictError) {
      const conflictPath = buildConflictPath(proposed.frontmatter.id, now);
      await storage.write(conflictPath, serialized);
      return {
        outcome: "conflict_preserved",
        path: normPath,
        conflictPath,
        reason: "concurrent_write",
      };
    }
    throw err;
  }
}

/**
 * Write a Markdown document authored or edited directly by a human.
 * Leaves last_ai_hash as null so future AI consolidation respects human ownership.
 */
export async function writeDocumentAsHuman(
  storage: StorageBackend,
  logicalPath: string,
  doc: ZhiDocument,
  expectedEtag?: string | null,
  now: Date = new Date(),
): Promise<{ path: string; etag: string }> {
  const normPath = normalizeLogicalPath(logicalPath);
  const humanDoc: ZhiDocument = {
    frontmatter: {
      ...doc.frontmatter,
      updated_at: now.toISOString(),
      last_ai_hash: null,
    },
    body: doc.body,
  };
  const serialized = serializeMarkdownDocument(humanDoc);
  return storage.write(normPath, serialized, expectedEtag);
}
