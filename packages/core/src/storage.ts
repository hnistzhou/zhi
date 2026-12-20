import { createHash, randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashContent } from "./hash.ts";

export interface FileSnapshot {
  path: string;
  content: string;
  etag: string;
  mtimeMs: number;
  size: number;
}

export interface FileEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface WriteResult {
  path: string;
  etag: string;
}

export interface LockHandle {
  readonly name: string;
  release(): Promise<void>;
}

export class ConflictError extends Error {
  readonly logicalPath: string;
  readonly expectedEtag: string | undefined;
  readonly actualEtag: string | null;

  constructor(
    logicalPath: string,
    expectedEtag: string | undefined,
    actualEtag: string | null,
  ) {
    super(
      `Concurrent write conflict on "${logicalPath}": expected ${expectedEtag ?? "<absent>"}, found ${actualEtag ?? "<absent>"}`,
    );
    this.name = "ConflictError";
    this.logicalPath = logicalPath;
    this.expectedEtag = expectedEtag;
    this.actualEtag = actualEtag;
  }
}

export class InvalidLogicalPathError extends Error {
  constructor(logicalPath: string) {
    super(`Invalid logical storage path: "${logicalPath}"`);
    this.name = "InvalidLogicalPathError";
  }
}

export interface StorageBackend {
  readonly kind: string;
  readonly location: string;
  exists(logicalPath: string): Promise<boolean>;
  read(logicalPath: string): Promise<FileSnapshot | null>;
  write(
    logicalPath: string,
    content: string,
    expectedEtag?: string | null,
  ): Promise<WriteResult>;
  writeBinary?(logicalPath: string, data: Uint8Array): Promise<WriteResult>;
  append(logicalPath: string, line: string): Promise<void>;
  ensureDir(logicalPrefix: string): Promise<void>;
  list(prefix?: string): Promise<FileEntry[]>;
  delete(logicalPath: string): Promise<boolean>;
  acquireLock(name: string, ttlMs?: number): Promise<LockHandle | null>;
}

export function normalizeLogicalPath(logicalPath: string): string {
  const cleaned = logicalPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) {
    throw new InvalidLogicalPathError(logicalPath);
  }
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new InvalidLogicalPathError(logicalPath);
  }
  return parts.join("/");
}

function normalizeOptionalPrefix(prefix?: string): string {
  if (!prefix) return "";
  const trimmed = prefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  return normalizeLogicalPath(trimmed);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

interface LockPayload {
  pid: number;
  host: string;
  acquiredAt: string;
  expiresAt: number;
}

export class LocalFsStorage implements StorageBackend {
  readonly kind = "local-fs";
  readonly location: string;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.location = this.rootDir;
  }

  private resolveSafe(logicalPath: string): string {
    const norm = normalizeLogicalPath(logicalPath);
    const full = path.resolve(this.rootDir, norm);
    if (full !== this.rootDir && !full.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new InvalidLogicalPathError(logicalPath);
    }
    return full;
  }

  private resolvePrefix(prefix?: string): string {
    const norm = normalizeOptionalPrefix(prefix);
    if (!norm) return this.rootDir;
    return this.resolveSafe(norm);
  }

  async exists(logicalPath: string): Promise<boolean> {
    const full = this.resolveSafe(logicalPath);
    try {
      await stat(full);
      return true;
    } catch {
      return false;
    }
  }

  async read(logicalPath: string): Promise<FileSnapshot | null> {
    const norm = normalizeLogicalPath(logicalPath);
    const full = this.resolveSafe(norm);
    try {
      const [content, info] = await Promise.all([
        readFile(full, "utf8"),
        stat(full),
      ]);
      return {
        path: norm,
        content,
        etag: hashContent(content),
        mtimeMs: info.mtimeMs,
        size: info.size,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async write(
    logicalPath: string,
    content: string,
    expectedEtag?: string | null,
  ): Promise<WriteResult> {
    const norm = normalizeLogicalPath(logicalPath);
    const full = this.resolveSafe(norm);
    await mkdir(path.dirname(full), { recursive: true });

    if (expectedEtag !== undefined) {
      const current = await this.read(norm);
      const actualEtag = current?.etag ?? null;
      if (expectedEtag === null && actualEtag !== null) {
        throw new ConflictError(norm, undefined, actualEtag);
      }
      if (expectedEtag !== null && actualEtag !== expectedEtag) {
        throw new ConflictError(norm, expectedEtag, actualEtag);
      }
    }

    const tmpName = `.${path.basename(full)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const tmpFull = path.join(path.dirname(full), tmpName);

    const handle = await open(tmpFull, "wx", 0o644);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => {});
      await unlink(tmpFull).catch(() => {});
      throw err;
    }
    await handle.close();

    await rename(tmpFull, full);
    return {
      path: norm,
      etag: hashContent(content),
    };
  }

  async writeBinary(logicalPath: string, data: Uint8Array): Promise<WriteResult> {
    const norm = normalizeLogicalPath(logicalPath);
    const full = this.resolveSafe(norm);
    await mkdir(path.dirname(full), { recursive: true });

    const tmpName = `.${path.basename(full)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const tmpFull = path.join(path.dirname(full), tmpName);

    const handle = await open(tmpFull, "wx", 0o644);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => {});
      await unlink(tmpFull).catch(() => {});
      throw err;
    }
    await handle.close();

    await rename(tmpFull, full);
    const etag = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    return { path: norm, etag };
  }

  async append(logicalPath: string, line: string): Promise<void> {
    const full = this.resolveSafe(logicalPath);
    await mkdir(path.dirname(full), { recursive: true });
    const data = line.endsWith("\n") ? line : `${line}\n`;
    await appendFile(full, data, "utf8");
  }

  async ensureDir(logicalPrefix: string): Promise<void> {
    const full = this.resolvePrefix(logicalPrefix);
    await mkdir(full, { recursive: true });
  }

  async list(prefix?: string): Promise<FileEntry[]> {
    const startDir = this.resolvePrefix(prefix);
    const entries: FileEntry[] = [];

    const walk = async (dir: string): Promise<void> => {
      let dirEntries;
      try {
        dirEntries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }

      for (const entry of dirEntries) {
        if (entry.name.startsWith(".") && entry.name.includes(".tmp-")) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const info = await stat(full);
          const rel = path
            .relative(this.rootDir, full)
            .split(path.sep)
            .join("/");
          entries.push({
            path: rel,
            size: info.size,
            mtimeMs: info.mtimeMs,
          });
        }
      }
    };

    await walk(startDir);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
  }

  async delete(logicalPath: string): Promise<boolean> {
    const full = this.resolveSafe(logicalPath);
    try {
      await unlink(full);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  async acquireLock(
    name: string,
    ttlMs: number = 60_000,
  ): Promise<LockHandle | null> {
    const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const lockFull = path.join(this.rootDir, `.${safeName}.lock`);
    await mkdir(this.rootDir, { recursive: true });

    const payload: LockPayload = {
      pid: process.pid,
      host: os.hostname(),
      acquiredAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlMs,
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(lockFull, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(payload), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        let released = false;
        return {
          name: safeName,
          release: async () => {
            if (released) return;
            released = true;
            await unlink(lockFull).catch(() => {});
          },
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
        // Inspect existing lock to see if owner died or TTL expired
        try {
          const raw = await readFile(lockFull, "utf8");
          const existing = JSON.parse(raw) as Partial<LockPayload>;
          const expired =
            typeof existing.expiresAt === "number" &&
            Date.now() > existing.expiresAt;
          const sameHost = existing.host === os.hostname();
          const ownerDead =
            sameHost &&
            typeof existing.pid === "number" &&
            !isPidAlive(existing.pid);

          if (expired || ownerDead) {
            await unlink(lockFull).catch(() => {});
            continue;
          }
        } catch {
          // Corrupted lock file: reclaim if mtime is older than 5 seconds
          const info = await stat(lockFull).catch(() => null);
          if (info && Date.now() - info.mtimeMs > 5_000) {
            await unlink(lockFull).catch(() => {});
            continue;
          }
        }
        return null;
      }
    }

    return null;
  }
}
