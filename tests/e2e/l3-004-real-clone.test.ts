import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore, parseMarkdownDocument } from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import { rememberItem } from "@zhi/pipeline";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/src/bin.ts");
const MCP_BIN = path.join(REPO_ROOT, "packages/mcp/src/bin.ts");
const REAL_ZHI_HOME = path.join(os.homedir(), ".zhi");

const tempDirs: string[] = [];

interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  options?: { stdin?: string; env?: Record<string, string | undefined>; timeoutMs?: number },
): Promise<CmdResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["run", CLI_BIN, ...args],
      {
        cwd: REPO_ROOT,
        timeout: options?.timeoutMs ?? 20_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, ...(options?.env ?? {}) },
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: number }).code === "number"
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      },
    );
    if (options?.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    }
  });
}

function runMcpRequests(
  homeDir: string,
  requests: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const input = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
    const child = execFile(
      process.execPath,
      ["run", MCP_BIN, "--home", homeDir, "--cwd", REPO_ROOT, "--harness", "antigravity"],
      {
        cwd: REPO_ROOT,
        timeout: 20_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, ZHI_CAPTURE_DISABLED: "1" },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        const parsed = stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        resolve(parsed);
      },
    );
    child.stdin?.write(input);
    child.stdin?.end();
  });
}

async function snapshotRealStoreState(): Promise<{
  exists: boolean;
  conflicts: string[];
  prefsMtimeMs: number | null;
  dashboardMtimeMs: number | null;
}> {
  if (!existsSync(REAL_ZHI_HOME)) {
    return { exists: false, conflicts: [], prefsMtimeMs: null, dashboardMtimeMs: null };
  }
  const conflictsDir = path.join(REAL_ZHI_HOME, "staging/conflicts");
  const conflicts = existsSync(conflictsDir)
    ? (await readdir(conflictsDir)).sort()
    : [];
  const prefsPath = path.join(REAL_ZHI_HOME, "profile/preferences.md");
  const dashPath = path.join(REAL_ZHI_HOME, "wiki/_dashboard.md");
  const prefsMtimeMs = existsSync(prefsPath) ? (await stat(prefsPath)).mtimeMs : null;
  const dashboardMtimeMs = existsSync(dashPath) ? (await stat(dashPath)).mtimeMs : null;
  return { exists: true, conflicts, prefsMtimeMs, dashboardMtimeMs };
}

/**
 * Create an isolated temporary clone of the user's real ~/.zhi (never touching ~/.zhi).
 * On machines without ~/.zhi (e.g. CI), seeds a realistic equivalent fixture automatically.
 */
async function createIsolatedZhiClone(): Promise<{
  cloneHome: string;
  usedRealClone: boolean;
  coldQuery: string;
  coldDocId: string;
  decisionPath: string;
  decisionId: string;
}> {
  const cloneHome = await mkdtemp(path.join(os.tmpdir(), "zhi-e2e-clone-"));
  tempDirs.push(cloneHome);

  const hasRealStore =
    existsSync(path.join(REAL_ZHI_HOME, "config.yaml")) &&
    existsSync(path.join(REAL_ZHI_HOME, "index/zhi.sqlite"));

  if (hasRealStore) {
    await cp(REAL_ZHI_HOME, cloneHome, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        return (
          !base.endsWith(".lock") &&
          !base.endsWith("-wal") &&
          !base.endsWith("-shm")
        );
      },
    });

    // Reset telemetry ONLY inside the isolated clone so Case 1 starts from clean cold baseline
    const cloneDb = new Database(path.join(cloneHome, "index/zhi.sqlite"));
    try {
      cloneDb.exec("CREATE TABLE IF NOT EXISTS doc_telemetry (doc_id TEXT PRIMARY KEY, recall_count INTEGER NOT NULL DEFAULT 0, last_recalled_at TEXT);");
      cloneDb.exec("DELETE FROM doc_telemetry;");
      // Pick an existing cold (>90d) active wiki doc from the cloned store
      const coldRow = cloneDb
        .query(
          `SELECT id, title, path FROM documents
           WHERE status = 'active' AND pinned = 0 AND path LIKE 'wiki/%'
             AND kind NOT IN ('index', 'raw')
             AND updated_at < '2026-09-01T00:00:00Z'
           ORDER BY CASE WHEN id = '01KTTYD1385BYZ6GG7BWHK2RS8' THEN 0 ELSE 1 END, updated_at ASC
           LIMIT 1`,
        )
        .get() as { id: string; title: string; path: string } | null;

      const decRow = cloneDb
        .query(
          `SELECT id, path FROM documents
           WHERE status = 'active' AND path = 'wiki/spaces/zhi/decisions/zhi-项目统一使用-bun-运行测试.md'
           LIMIT 1`,
        )
        .get() as { id: string; path: string } | null;

      if (coldRow) {
        // Close raw DB handle before writing any optional synthetic seed inside cloneHome
        cloneDb.close();
        let resolvedDecisionPath = decRow?.path;
        let resolvedDecisionId = decRow?.id;
        if (!resolvedDecisionPath || !resolvedDecisionId) {
          const cloneStore = ZhiStore.openLocal(cloneHome);
          const cloneIdx = ZhiIndex.openForStore(cloneStore);
          try {
            const seededDec = await rememberItem(
              cloneStore,
              cloneIdx,
              {
                title: "zhi 项目统一使用 Bun 运行测试",
                content: "统一使用 bun test 运行测试，不引入 npm test。",
                scope: "space:zhi",
                kind: "decision",
                author: "ai",
              },
              { now: new Date("2026-12-19T12:00:00Z") },
            );
            resolvedDecisionPath = seededDec.path;
            resolvedDecisionId = seededDec.id;
          } finally {
            cloneIdx.close();
          }
        }

        // If the real ~/.zhi currently has 0 unresolved conflicts, seed one synthetic
        // conflict proposal strictly inside the isolated clone so Case 2A always tests
        // dashboard conflict inspection without mutating real ~/.zhi.
        const cloneConflictsDir = path.join(cloneHome, "staging/conflicts");
        await mkdir(cloneConflictsDir, { recursive: true });
        const existingConflicts = (await readdir(cloneConflictsDir)).filter((f) =>
          f.endsWith(".md"),
        );
        if (existingConflicts.length === 0) {
          await writeFile(
            path.join(
              cloneConflictsDir,
              "01SYNTHETIC000000000000000-2026-12-19T00-00-00-000Z.proposed.md",
            ),
            "# Proposed Active Focus\n\nAI proposed update awaiting human review (seeded in isolated clone).\n",
            "utf8",
          );
        }

        return {
          cloneHome,
          usedRealClone: true,
          coldQuery:
            coldRow.id === "01KTTYD1385BYZ6GG7BWHK2RS8"
              ? "agent isolation patterns"
              : coldRow.title,
          coldDocId: coldRow.id,
          decisionPath: resolvedDecisionPath,
          decisionId: resolvedDecisionId,
        };
      }
    } finally {
      cloneDb.close();
    }
  }

  // Portable CI fallback fixture (only used when ~/.zhi does not exist or lacks expected docs)
  const store = ZhiStore.openLocal(cloneHome);
  await store.init();
  const idx = ZhiIndex.openForStore(store);
  try {
    const coldDoc = await rememberItem(
      store,
      idx,
      {
        title: "agent-isolation-patterns",
        content: "Three environment-layer isolation patterns: ephemeral container, HITL sandbox, and local VM.",
        scope: "personal",
        kind: "concept",
      },
      { now: new Date("2026-06-11T08:57:23.816Z") },
    );
    const decDoc = await rememberItem(
      store,
      idx,
      {
        title: "zhi 项目统一使用 Bun 运行测试",
        content: "统一使用 bun test 运行测试，不引入 npm test。",
        scope: "space:zhi",
        kind: "decision",
        author: "ai",
      },
      { now: new Date("2026-12-19T12:00:00Z") },
    );
    // Seed one synthetic conflict in the fallback clone
    await store.storage.write(
      "staging/conflicts/01FALLBACK0000000000000000-2026-12-19T00-00-00-000Z.proposed.md",
      "# Proposed Active Focus\n\nAI proposed update awaiting human review.\n",
    );
    return {
      cloneHome,
      usedRealClone: false,
      coldQuery: "agent isolation patterns",
      coldDocId: coldDoc.id,
      decisionPath: decDoc.path,
      decisionId: decDoc.id,
    };
  } finally {
    idx.close();
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("L3-004 Automated E2E (Isolated Clone of ~/.zhi)", () => {
  test("Case 1: cold/hot separation + search does NOT over-warm + read re-warms + dashboard & prerecall sync", async () => {
    const realBefore = await snapshotRealStoreState();
    const { cloneHome, coldQuery, coldDocId } = await createIsolatedZhiClone();

    // 1. B-tier prerecall BEFORE read -> must exclude the >90d cold document
    const pre1 = await runCli([
      "prerecall",
      coldQuery,
      "--home",
      cloneHome,
      "--cwd",
      REPO_ROOT,
    ]);
    expect(pre1.code).toBe(0);
    expect(pre1.stdout).not.toContain(coldDocId);

    // 2. C-tier full search -> MUST find the cold document and label it temperature="cold"
    const searchRes = await runCli([
      "search",
      coldQuery,
      "--json",
      "--home",
      cloneHome,
      "--cwd",
      REPO_ROOT,
    ]);
    expect(searchRes.code).toBe(0);
    const searchJson = JSON.parse(searchRes.stdout) as {
      hits: Array<{ id: string; temperature: string; recallCount: number }>;
    };
    const coldHit = searchJson.hits.find((h) => h.id === coldDocId);
    expect(coldHit).toBeDefined();
    expect(coldHit?.temperature).toBe("cold");
    expect(coldHit?.recallCount).toBe(0);

    // 2b. Verify zhi search alone does NOT prematurely warm cold documents into the 90d Hot Set
    const preAfterSearch = await runCli([
      "prerecall",
      coldQuery,
      "--home",
      cloneHome,
      "--cwd",
      REPO_ROOT,
    ]);
    expect(preAfterSearch.code).toBe(0);
    expect(preAfterSearch.stdout).not.toContain(coldDocId);

    // 3. zhi read <coldDocId> -> records recall and re-warms ONLY this document
    const readRes = await runCli([
      "read",
      coldDocId,
      "--json",
      "--home",
      cloneHome,
    ]);
    expect(readRes.code).toBe(0);
    const readJson = JSON.parse(readRes.stdout) as { id: string; title: string };
    expect(readJson.id).toBe(coldDocId);

    // 4. zhi dashboard -> updates Top Recalled and increments hot count
    const dashRes = await runCli([
      "dashboard",
      "--json",
      "--home",
      cloneHome,
    ]);
    expect(dashRes.code).toBe(0);
    const dashJson = JSON.parse(dashRes.stdout) as {
      report: { topRecalledCount: number };
      markdown: string;
    };
    expect(dashJson.report.topRecalledCount).toBeGreaterThanOrEqual(1);
    expect(dashJson.markdown).toContain(readJson.title);
    expect(dashJson.markdown).toContain("召回 1 次");

    // 5. B-tier prerecall AFTER read -> NOW immediately hits the re-warmed document
    const preAfterRead = await runCli([
      "prerecall",
      coldQuery,
      "--home",
      cloneHome,
      "--cwd",
      REPO_ROOT,
    ]);
    expect(preAfterRead.code).toBe(0);
    expect(preAfterRead.stdout).toContain(coldDocId);

    // Verify real ~/.zhi was 100% untouched
    const realAfter = await snapshotRealStoreState();
    expect(realAfter).toEqual(realBefore);
  }, 30_000);

  test("Case 2A: unified 4 skills (read-first /zhi-review & /zhi-ingest) & real MCP dashboard conflict inspection (non-destructive on isolated clone)", async () => {
    const realBefore = await snapshotRealStoreState();
    const { cloneHome } = await createIsolatedZhiClone();

    // Verify unified 4 skills are shipped for Antigravity, Codex, AND DSH (native ctx.skills provider)
    const agyReview = await readFile(
      path.join(REPO_ROOT, "adapters/antigravity/skills/review/SKILL.md"),
      "utf8",
    );
    const codexReview = await readFile(
      path.join(REPO_ROOT, "adapters/codex/skills/review/SKILL.md"),
      "utf8",
    );
    const agyIngest = await readFile(
      path.join(REPO_ROOT, "adapters/antigravity/skills/ingest/SKILL.md"),
      "utf8",
    );
    expect(agyReview).toContain('action: "dashboard"');
    expect(agyReview).toContain("Auto-Consolidate Conflict-Free Queues");
    expect(codexReview).toContain('action: "dashboard"');
    expect(codexReview).toContain("Auto-Consolidate Conflict-Free Queues");
    expect(agyIngest).toContain('harness: "ingest"');

    const dshMod = await import(path.join(REPO_ROOT, "adapters/dsh/src/index.mjs"));
    const dshProviders: Array<{ list: (opts?: Record<string, unknown>) => Promise<Array<{ name: string; path: string }>>; get: (c: { name: string; path: string }) => Promise<{ name: string; content: string } | undefined> }> = [];
    // Simulate Cordis 4.2 strict proxy: reading ctx.skills without declaring "skills" in inject throws.
    const strictCordisCtx = {
      tools: { register: () => {} },
      get skills() {
        throw new Error('cannot get property "skills" without inject');
      },
      inject(deps: string[], cb: (subCtx: Record<string, unknown>) => void) {
        if (deps.includes("skills")) {
          cb({
            skills: {
              registerProvider: (factory: () => (typeof dshProviders)[number]) =>
                dshProviders.push(factory()),
            },
          });
        }
      },
      on: () => {},
    };
    dshMod.apply(strictCordisCtx, { home: cloneHome, repoRoot: REPO_ROOT });
    expect(dshProviders.length).toBe(1);
    const dshSkills = await dshProviders[0]!.list({});
    const dshSkillNames = dshSkills.map((s) => s.name).sort();
    expect(dshSkillNames).toEqual([
      "zhi-ingest",
      "zhi-remember",
      "zhi-review",
      "zhi-search",
    ]);
    const dshReview = dshSkills.find((s) => s.name === "zhi-review")!;
    const dshIngest = dshSkills.find((s) => s.name === "zhi-ingest")!;
    const dshReviewBody = await dshProviders[0]!.get(dshReview);
    const dshIngestBody = await dshProviders[0]!.get(dshIngest);
    expect(dshReviewBody?.content).toContain('action: "dashboard"');
    expect(dshReviewBody?.content).toContain("Auto-Consolidate Conflict-Free Queues");
    expect(dshIngestBody?.content).toContain('harness: "ingest"');

    // Run real stdio MCP server against isolated clone to execute zhi_status(action="dashboard")
    const responses = await runMcpRequests(cloneHome, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "zhi_status", arguments: { action: "dashboard" } },
      },
    ]);

    const dashResp = responses.find((r) => r.id === 2) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    expect(dashResp?.result?.isError).toBe(false);

    const payload = JSON.parse(dashResp.result!.content![0]!.text) as {
      report: { conflictsCount: number };
      markdown: string;
    };
    expect(payload.report.conflictsCount).toBeGreaterThanOrEqual(1);
    expect(payload.markdown).toContain("人工编辑冲突");

    // Inspect original file vs first conflict proposal inside isolated clone (diff evidence without resolving/deleting)
    const cloneConflictsDir = path.join(cloneHome, "staging/conflicts");
    const cloneConflicts = (await readdir(cloneConflictsDir)).sort();
    expect(cloneConflicts.length).toBe(payload.report.conflictsCount);

    const firstProposal = await readFile(
      path.join(cloneConflictsDir, cloneConflicts[0]!),
      "utf8",
    );
    const originalActive = await readFile(
      path.join(cloneHome, "working/active.md"),
      "utf8",
    );
    expect(firstProposal.trim()).not.toBe(originalActive.trim());

    // Confirm conflicts remain intact (no auto-resolution) and real ~/.zhi is untouched
    const cloneConflictsAfter = (await readdir(cloneConflictsDir)).sort();
    expect(cloneConflictsAfter).toEqual(cloneConflicts);
    const realAfter = await snapshotRealStoreState();
    expect(realAfter).toEqual(realBefore);
  }, 30_000);

  test("Case 2B: Curated ingest Update-in-Place expands existing wiki decision while automatic session hook is hard-gated to working/tasks/", async () => {
    const realBefore = await snapshotRealStoreState();
    const { cloneHome, decisionPath, decisionId } = await createIsolatedZhiClone();

    const decisionsDir = path.join(cloneHome, "wiki/spaces/zhi/decisions");
    const beforeFiles = (await readdir(decisionsDir)).sort();
    const beforeContent = await readFile(path.join(cloneHome, decisionPath), "utf8");

    // 1. Curated user ingest (`zhi ingest`) -> enters the `ingest` wiki-curation bucket
    const ingestRes = await runCli(
      [
        "ingest",
        "--title",
        "Bun Test Isolation Addendum",
        "--scope",
        "space:zhi",
        "--text",
        "补充一下我们之前定的 Bun 测试规范：所有测试必须用 mkdtemp 隔离临时目录，严禁触碰用户真实 ~/.zhi。",
        "--json",
        "--home",
        cloneHome,
      ],
      { env: { ZHI_CAPTURE_DISABLED: "1" } },
    );
    expect(ingestRes.code).toBe(0);

    // 2. Prepare `ingest` consolidation bundle -> active wiki catalog injects existing decisionId & title
    const prepRes = await runCli(
      [
        "consolidate",
        "--prepare",
        "--harness",
        "ingest",
        "--json",
        "--home",
        cloneHome,
      ],
      { env: { ZHI_CAPTURE_DISABLED: "1" } },
    );
    expect(prepRes.code).toBe(0);
    const bundle = JSON.parse(prepRes.stdout) as {
      rawIds: string[];
      userPrompt: string;
    };
    expect(bundle.rawIds.length).toBeGreaterThanOrEqual(1);
    expect(bundle.userPrompt).toContain(decisionId);
    expect(bundle.userPrompt).toContain("zhi 项目统一使用 Bun 运行测试");

    // 3. Apply extraction with update_target_id -> updates existing page in place without spawning duplicate file
    const extractionPayload = JSON.stringify({
      daily_summary: "- 补充 Bun 测试规范：所有测试必须使用 mkdtemp 隔离目录。",
      items: [
        {
          title: "zhi 项目统一使用 Bun 运行测试",
          content: "所有自动化测试必须使用 `mkdtemp` 隔离临时目录，严禁触碰用户真实 `~/.zhi`。",
          scope: "space:zhi",
          kind: "decision",
          entities: ["bun", "mkdtemp"],
          supersedes: [],
          sources: [`raw:${bundle.rawIds[0]}`],
          ttl_days: null,
          update_target_id: decisionId,
        },
      ],
    });

    const applyRes = await runCli(
      [
        "consolidate",
        "--apply",
        "--harness",
        "ingest",
        "--json",
        "--home",
        cloneHome,
      ],
      { stdin: extractionPayload, env: { ZHI_CAPTURE_DISABLED: "1" } },
    );
    expect(applyRes.code).toBe(0);
    const report = JSON.parse(applyRes.stdout) as {
      writtenPaths: string[];
      conflictPaths: string[];
    };
    expect(report.writtenPaths).toContain(decisionPath);
    expect(report.conflictPaths).toEqual([]);

    // Confirm file count unchanged (no duplicate fragment) and content updated cleanly
    const afterFiles = (await readdir(decisionsDir)).sort();
    expect(afterFiles).toEqual(beforeFiles);

    const afterContent = await readFile(path.join(cloneHome, decisionPath), "utf8");
    const parsedAfter = parseMarkdownDocument(afterContent);
    expect(parsedAfter.frontmatter.id).toBe(decisionId);
    expect(parsedAfter.frontmatter.sources).toContain(`raw:${bundle.rawIds[0]}`);
    expect(afterContent).toContain("## Update (");
    expect(afterContent).toContain("mkdtemp");
    expect(afterContent).toContain(parseMarkdownDocument(beforeContent).body.trim());

    // 4. Verify automatic session hook (`opencode`) is hard-gated from touching wiki/
    const hookRes = await runCli(
      ["hook", "Stop", "--harness", "opencode", "--cwd", REPO_ROOT, "--home", cloneHome],
      {
        stdin: JSON.stringify({
          session_id: "oc-session-gate-1",
          last_assistant_message: "User: 统计一下仓库代码行数\n\nAssistant: 共 10000 行代码。",
        }),
      },
    );
    expect(hookRes.code).toBe(0);
    const sessionPrep = await runCli(
      ["consolidate", "--prepare", "--harness", "opencode", "--json", "--home", cloneHome],
      { env: { ZHI_CAPTURE_DISABLED: "1" } },
    );
    expect(sessionPrep.code).toBe(0);
    const sessionBundle = JSON.parse(sessionPrep.stdout) as { rawIds: string[]; userPrompt: string };
    expect(sessionBundle.userPrompt).not.toContain(decisionId);

    const rogueSessionApply = await runCli(
      ["consolidate", "--apply", "--harness", "opencode", "--json", "--home", cloneHome],
      {
        stdin: JSON.stringify({
          daily_summary: "- 统计仓库代码行数。",
          items: [
            {
              title: "仓库代码行数统计口径",
              content: "共 10000 行代码。",
              scope: "space:zhi",
              kind: "playbook",
              entities: ["loc"],
              supersedes: [],
              sources: [`raw:${sessionBundle.rawIds[0]}`],
              ttl_days: null,
              update_target_id: decisionId,
            },
          ],
        }),
        env: { ZHI_CAPTURE_DISABLED: "1" },
      },
    );
    expect(rogueSessionApply.code).toBe(0);
    const sessionReport = JSON.parse(rogueSessionApply.stdout) as { writtenPaths: string[] };
    expect(sessionReport.writtenPaths.some((p) => p.startsWith("wiki/"))).toBe(false);
    expect(sessionReport.writtenPaths.some((p) => p.startsWith("working/tasks/"))).toBe(true);

    // Verify real ~/.zhi was 100% untouched
    const realAfter = await snapshotRealStoreState();
    expect(realAfter).toEqual(realBefore);
  }, 30_000);
});
