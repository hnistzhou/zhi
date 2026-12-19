import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LocalFsStorage,
  type ZhiDocument,
  generateUlid,
  parseMarkdownDocument,
  writeDocumentAsAi,
  writeDocumentAsHuman,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeStorage(): Promise<LocalFsStorage> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-conflict-test-"));
  tempDirs.push(dir);
  return new LocalFsStorage(dir);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeDoc(id: string, body: string): ZhiDocument {
  return {
    frontmatter: {
      id,
      uri: "zhi://space/zhi/decisions/example",
      scope: "space:zhi",
      kind: "decision",
      status: "active",
      pinned: false,
      ttl_days: null,
      supersedes: [],
      superseded_by: null,
      sources: ["raw:01JXYZ00000000000000000000"],
      entities: ["zhi"],
      created_at: "2026-12-18T08:00:00Z",
      updated_at: "2026-12-18T08:00:00Z",
      last_ai_hash: null,
    },
    body,
  };
}

describe("Human-Wins conflict guard", () => {
  test("AI can update its own unmodified document seamlessly", async () => {
    const storage = await makeStorage();
    const id = generateUlid();
    const docPath = "wiki/spaces/zhi/decisions/example.md";

    const r1 = await writeDocumentAsAi(storage, docPath, makeDoc(id, "AI v1"));
    expect(r1.outcome).toBe("written");

    const r2 = await writeDocumentAsAi(storage, docPath, makeDoc(id, "AI v2"));
    expect(r2.outcome).toBe("written");

    const snap = await storage.read(docPath);
    expect(parseMarkdownDocument(snap!.content).body.trim()).toBe("AI v2");
  });

  test("preserves human edit and writes AI proposal to staging/conflicts/", async () => {
    const storage = await makeStorage();
    const id = generateUlid();
    const docPath = "wiki/spaces/zhi/decisions/example.md";

    await writeDocumentAsAi(storage, docPath, makeDoc(id, "AI v1"));

    // Simulate a user directly editing the markdown file in Obsidian/editor
    const snap = await storage.read(docPath);
    const edited = snap!.content.replace("AI v1", "Human refined decision");
    await storage.write(docPath, edited);

    // Subsequent AI consolidation must NOT overwrite the human edit
    const r2 = await writeDocumentAsAi(storage, docPath, makeDoc(id, "AI v2"));
    expect(r2.outcome).toBe("conflict_preserved");
    if (r2.outcome === "conflict_preserved") {
      expect(r2.reason).toBe("human_modified");
      expect(r2.conflictPath.startsWith("staging/conflicts/")).toBe(true);
      const proposal = await storage.read(r2.conflictPath);
      expect(proposal).not.toBeNull();
      expect(parseMarkdownDocument(proposal!.content).body.trim()).toBe("AI v2");
    }

    // Original file still holds the human edit intact
    const finalSnap = await storage.read(docPath);
    expect(parseMarkdownDocument(finalSnap!.content).body.trim()).toBe(
      "Human refined decision",
    );
  });

  test("protects human-authored documents (last_ai_hash = null)", async () => {
    const storage = await makeStorage();
    const id = generateUlid();
    const docPath = "profile/preferences.md";

    await writeDocumentAsHuman(storage, docPath, makeDoc(id, "My own rule"));

    const r = await writeDocumentAsAi(storage, docPath, makeDoc(id, "AI override"));
    expect(r.outcome).toBe("conflict_preserved");

    const snap = await storage.read(docPath);
    expect(parseMarkdownDocument(snap!.content).body.trim()).toBe("My own rule");
  });
});
