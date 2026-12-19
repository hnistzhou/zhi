import { describe, expect, test } from "bun:test";
import {
  FrontmatterValidationError,
  type RawDocument,
  type ZhiDocument,
  extractWikiLinks,
  generateUlid,
  hashBody,
  isValidUlid,
  parseMarkdownDocument,
  parseRawDocument,
  serializeMarkdownDocument,
  serializeRawDocument,
} from "../src/index.ts";

describe("ULID", () => {
  test("generates valid monotonic ULIDs within the same millisecond", () => {
    const fixedTime = 1766044800000;
    const ids = Array.from({ length: 10 }, () => generateUlid(fixedTime));
    for (const id of ids) {
      expect(isValidUlid(id)).toBe(true);
      expect(id.length).toBe(26);
    }
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
    expect(new Set(ids).size).toBe(10);
  });

  test("rejects malformed ULIDs", () => {
    expect(isValidUlid("not-a-ulid")).toBe(false);
    expect(isValidUlid("80000000000000000000000000")).toBe(false); // leading > 7
  });
});

describe("Markdown frontmatter codec", () => {
  test("round-trips a canonical ZhiDocument", () => {
    const body = "# SQLite Index\n\nUse [[bun-sqlite]] and [[fts5|FTS5 Search]].";
    const doc: ZhiDocument = {
      frontmatter: {
        id: generateUlid(),
        uri: "zhi://space/zhi/decisions/sqlite-index",
        scope: "space:zhi",
        kind: "decision",
        status: "active",
        pinned: false,
        ttl_days: null,
        supersedes: [],
        superseded_by: null,
        sources: ["raw:01JXYZ00000000000000000000"],
        entities: ["sqlite", "fts5"],
        created_at: "2026-12-18T08:00:00Z",
        updated_at: "2026-12-18T08:30:00Z",
        last_ai_hash: hashBody(body),
      },
      body,
    };

    const serialized = serializeMarkdownDocument(doc);
    const parsed = parseMarkdownDocument(serialized);

    expect(parsed.frontmatter).toEqual(doc.frontmatter);
    expect(parsed.body.trim()).toBe(body.trim());
  });

  test("rejects missing or invalid frontmatter fields", () => {
    expect(() => parseMarkdownDocument("# No frontmatter")).toThrow(
      FrontmatterValidationError,
    );

    const invalid = `---
id: bad-id
uri: http://wrong
scope: invalid_scope
kind: unknown
status: weird
created_at: not-a-date
updated_at: also-bad
---
Hello`;
    expect(() => parseMarkdownDocument(invalid)).toThrow(
      FrontmatterValidationError,
    );
  });

  test("round-trips a RawDocument", () => {
    const rawDoc: RawDocument = {
      frontmatter: {
        id: generateUlid(),
        uri: "zhi://raw/2026/12/test",
        scope: "space:zhi",
        kind: "raw",
        source_channel: "codex-session",
        source_ref: "session-123",
        title: "Architecture discussion",
        content_hash: hashBody("Raw transcript body"),
        attachment: null,
        ingested_at: "2026-12-18T08:00:00Z",
      },
      body: "Raw transcript body",
    };

    const text = serializeRawDocument(rawDoc);
    const parsed = parseRawDocument(text);
    expect(parsed.frontmatter).toEqual(rawDoc.frontmatter);
    expect(parsed.body.trim()).toBe("Raw transcript body");
  });
});

describe("extractWikiLinks", () => {
  test("extracts targets with aliases/headings and ignores code spans", () => {
    const md = `
See [[decisions/sqlite-index]] and [[concepts/bm25|BM25 Guide]].
Also [[decisions/sqlite-index#rationale]] should deduplicate.
Inline \`[[not-a-link]]\` is ignored.

\`\`\`markdown
[[also-not-a-link]]
\`\`\`
`;
    expect(extractWikiLinks(md)).toEqual([
      "decisions/sqlite-index",
      "concepts/bm25",
    ]);
  });
});
