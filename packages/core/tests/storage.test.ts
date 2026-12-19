import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ConflictError,
  InvalidLogicalPathError,
  LocalFsStorage,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-storage-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("LocalFsStorage", () => {
  test("supports atomic write, read, list, append, and delete", async () => {
    const dir = await makeTempDir();
    const storage = new LocalFsStorage(dir);

    expect(await storage.read("profile/preferences.md")).toBeNull();

    const first = await storage.write("profile/preferences.md", "hello\n", null);
    const snap = await storage.read("profile/preferences.md");
    expect(snap).not.toBeNull();
    expect(snap?.content).toBe("hello\n");
    expect(snap?.etag).toBe(first.etag);

    await storage.append("staging/inbox/events.jsonl", '{"type":"stop"}');
    await storage.append("staging/inbox/events.jsonl", '{"type":"end"}');
    const logSnap = await storage.read("staging/inbox/events.jsonl");
    expect(logSnap?.content).toBe('{"type":"stop"}\n{"type":"end"}\n');

    const listed = await storage.list();
    expect(listed.map((e) => e.path)).toEqual([
      "profile/preferences.md",
      "staging/inbox/events.jsonl",
    ]);

    expect(await storage.delete("profile/preferences.md")).toBe(true);
    expect(await storage.delete("profile/preferences.md")).toBe(false);
  });

  test("enforces CAS expectedEtag on write", async () => {
    const dir = await makeTempDir();
    const storage = new LocalFsStorage(dir);

    const w1 = await storage.write("wiki/a.md", "v1", null);
    // Creating again with expectedEtag=null must fail
    await expect(storage.write("wiki/a.md", "v2", null)).rejects.toThrow(
      ConflictError,
    );
    // Wrong etag must fail
    await expect(
      storage.write("wiki/a.md", "v2", "sha256:wrong"),
    ).rejects.toThrow(ConflictError);
    // Matching etag succeeds
    const w2 = await storage.write("wiki/a.md", "v2", w1.etag);
    expect(w2.etag).not.toBe(w1.etag);
  });

  test("rejects path traversal attempts", async () => {
    const dir = await makeTempDir();
    const storage = new LocalFsStorage(dir);

    await expect(storage.read("../escape.txt")).rejects.toThrow(
      InvalidLogicalPathError,
    );
    await expect(storage.write("a/../../escape.txt", "x")).rejects.toThrow(
      InvalidLogicalPathError,
    );
  });

  test("acquires exclusive locks and reclaims stale dead-PID locks", async () => {
    const dir = await makeTempDir();
    const storage = new LocalFsStorage(dir);

    const lock1 = await storage.acquireLock("consolidate", 30_000);
    expect(lock1).not.toBeNull();

    // Active lock blocks a second contender
    const lock2 = await storage.acquireLock("consolidate", 30_000);
    expect(lock2).toBeNull();

    await lock1!.release();

    // Write a stale lock owned by a non-existent PID
    await writeFile(
      path.join(dir, ".consolidate.lock"),
      JSON.stringify({
        pid: 99999999,
        host: os.hostname(),
        acquiredAt: "2026-01-01T00:00:00Z",
        expiresAt: Date.now() + 60_000,
      }),
      "utf8",
    );

    const reclaimed = await storage.acquireLock("consolidate", 30_000);
    expect(reclaimed).not.toBeNull();
    await reclaimed!.release();
  });
});
