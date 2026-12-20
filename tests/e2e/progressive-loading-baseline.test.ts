import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ScopeRef,
  ZhiStore,
  type ZhiDocument,
  generateUlid,
  parseMarkdownDocument,
  serializeMarkdownDocument,
  serializeRawDocument,
} from "@zhi/core";
import {
  type EmbeddingBatchResult,
  type EmbeddingProvider,
  ZhiIndex,
} from "@zhi/index-sqlite";
import {
  assembleFirstTurnPreRecall,
  assembleStartupContext,
  compactDocumentWithArchive,
  consolidate,
  estimateTokens,
  refreshWikiIndexes,
  restoreItem,
} from "@zhi/pipeline";

const REAL_ZHI_HOME = path.join(os.homedir(), ".zhi");
const EMBED_DIMS = 1024; // Match production Ollama bge-m3:latest vector byte size (4096 bytes/chunk)
const tempDirs: string[] = [];

/**
 * Deterministic 1024-dim unit-vector embedder using token feature hashing.
 * Matches bge-m3 byte footprint in SQLite while keeping benchmarks fast and 100% reproducible.
 */
class DeterministicHashEmbedder implements EmbeddingProvider {
  async embed(texts: string[]): Promise<EmbeddingBatchResult> {
    const vectors = texts.map((text) => {
      const vec = new Float32Array(EMBED_DIMS);
      const tokens = text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .split(/\s+/)
        .filter((t) => t.length >= 2);
      for (const tok of tokens) {
        let h = 2166136261;
        for (let i = 0; i < tok.length; i++) {
          h ^= tok.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        const bucket = (h >>> 0) % EMBED_DIMS;
        vec[bucket] = (vec[bucket] ?? 0) + 1;
      }
      // Also add CJK bigrams so Chinese queries share vector geometry faithfully
      const cjk = text.match(/[\p{Script=Han}]+/gu) ?? [];
      for (const seq of cjk) {
        for (let i = 0; i < seq.length - 1; i++) {
          const bg = seq.slice(i, i + 2);
          let h = 2166136261;
          for (let j = 0; j < bg.length; j++) {
            h ^= bg.charCodeAt(j);
            h = Math.imul(h, 16777619);
          }
          const bucket = (h >>> 0) % EMBED_DIMS;
          vec[bucket] = (vec[bucket] ?? 0) + 1.5;
        }
      }
      let norm = 0;
      for (let i = 0; i < EMBED_DIMS; i++) norm += vec[i]! * vec[i]!;
      norm = Math.sqrt(norm);
      if (norm > 0) {
        for (let i = 0; i < EMBED_DIMS; i++) vec[i] = vec[i]! / norm;
      }
      return vec;
    });
    return { model: "deterministic-1024d", vectors };
  }
}

interface RealTokenCounts {
  available: boolean;
  o200k: Record<string, number>;
  cl100k: Record<string, number>;
}

/**
 * Batch-count exact BPE tokens via local python tiktoken (o200k_base & cl100k_base).
 * Falls back cleanly if tiktoken is not installed.
 */
function measureRealBpeTokens(samples: Record<string, string>): RealTokenCounts {
  try {
    const py = [
      "import json, sys, tiktoken",
      "data = json.load(sys.stdin)",
      "e_o200 = tiktoken.get_encoding('o200k_base')",
      "e_cl100 = tiktoken.get_encoding('cl100k_base')",
      "out = {'o200k': {}, 'cl100k': {}}",
      "for k, v in data.items():",
      "    out['o200k'][k] = len(e_o200.encode(v))",
      "    out['cl100k'][k] = len(e_cl100.encode(v))",
      "print(json.dumps(out))",
    ].join("\n");
    const stdout = execFileSync("python3", ["-c", py], {
      input: JSON.stringify(samples),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as {
      o200k: Record<string, number>;
      cl100k: Record<string, number>;
    };
    return { available: true, ...parsed };
  } catch {
    return { available: false, o200k: {}, cl100k: {} };
  }
}

async function snapshotRealStoreGuard(): Promise<{
  exists: boolean;
  fileCount: number;
  prefsMtimeMs: number | null;
  sqliteMtimeMs: number | null;
}> {
  if (!existsSync(REAL_ZHI_HOME)) {
    return { exists: false, fileCount: 0, prefsMtimeMs: null, sqliteMtimeMs: null };
  }
  const top = await readdir(REAL_ZHI_HOME);
  const prefsPath = path.join(REAL_ZHI_HOME, "profile/preferences.md");
  const sqlitePath = path.join(REAL_ZHI_HOME, "index/zhi.sqlite");
  return {
    exists: true,
    fileCount: top.length,
    prefsMtimeMs: existsSync(prefsPath) ? (await stat(prefsPath)).mtimeMs : null,
    sqliteMtimeMs: existsSync(sqlitePath) ? (await stat(sqlitePath)).mtimeMs : null,
  };
}

async function cloneStoreToTemp(label: string): Promise<{
  cloneHome: string;
  usedRealClone: boolean;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `zhi-baseline-${label}-`));
  tempDirs.push(dir);
  const cloneHome = path.join(dir, "zhi-home");

  if (existsSync(path.join(REAL_ZHI_HOME, "config.yaml"))) {
    await cp(REAL_ZHI_HOME, cloneHome, {
      recursive: true,
      filter: (src) =>
        !src.endsWith(".lock") &&
        !src.endsWith("-wal") &&
        !src.endsWith("-shm"),
    });
    return { cloneHome, usedRealClone: true };
  }

  const store = ZhiStore.openLocal(cloneHome);
  await store.init();
  return { cloneHome, usedRealClone: false };
}

interface ScaleSpec {
  name: string;
  extraPreferences: number;
  extraActiveItems: number;
  dailyDays: number;
  dailyUpdatesPerDay: number;
  extraTasks: number;
  extraWikiPages: number;
  extraRetiredWikiPages: number;
  extraRawDocs: number;
  rawParagraphRepeat: number;
}

const SCALES: ScaleSpec[] = [
  {
    name: "S0_current",
    extraPreferences: 0,
    extraActiveItems: 0,
    dailyDays: 0,
    dailyUpdatesPerDay: 0,
    extraTasks: 0,
    extraWikiPages: 0,
    extraRetiredWikiPages: 0,
    extraRawDocs: 0,
    rawParagraphRepeat: 0,
  },
  {
    name: "S1_3months_growth",
    extraPreferences: 12,
    extraActiveItems: 8,
    dailyDays: 60,
    dailyUpdatesPerDay: 3,
    extraTasks: 120,
    extraWikiPages: 45,
    extraRetiredWikiPages: 25,
    extraRawDocs: 60,
    rawParagraphRepeat: 18,
  },
  {
    name: "S2_1year_heavy",
    extraPreferences: 22,
    extraActiveItems: 16,
    dailyDays: 180,
    dailyUpdatesPerDay: 4,
    extraTasks: 300,
    extraWikiPages: 90,
    extraRetiredWikiPages: 80,
    extraRawDocs: 180,
    rawParagraphRepeat: 24,
  },
];

interface SeedAnchors {
  activeTaskId: string;
  activeTaskQuery: string;
  longRunningTaskId: string;
  longRunningTaskQuery: string;
  retiredHistoryId: string;
  retiredHistoryQuery: string;
  rawOnlyId: string;
  rawOnlyQuery: string;
  longWikiPath: string;
  longRawTarget: string;
}

async function seedGrowthData(
  store: ZhiStore,
  spec: ScaleSpec,
  now: Date,
): Promise<SeedAnchors> {
  const nowIso = now.toISOString();
  const daysAgoIso = (d: number) =>
    new Date(now.getTime() - d * 86_400_000).toISOString();

  // 1. Always plant deterministic recall probes (even in S0_current clone, inside isolated copy only)
  // Probe A: Recent active task
  const activeTaskId = generateUlid(now.getTime() - 2 * 86_400_000);
  const activeTaskDoc: ZhiDocument = {
    frontmatter: {
      id: activeTaskId,
      uri: "zhi://working/tasks/ai-engineering-benchmark-probe-active",
      scope: "space:ai-engineering",
      kind: "task",
      status: "active",
      pinned: false,
      ttl_days: null,
      supersedes: [],
      superseded_by: null,
      sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
      entities: ["streaming-kv-cache", "prefill-disaggregation"],
      created_at: daysAgoIso(2),
      updated_at: daysAgoIso(2),
      last_ai_hash: null,
    },
    body: [
      "# Active Task: Prefill-Decode 分离集群的 KV Cache 路由排查",
      "",
      "当前仍在推进的集群排查任务：观察到跨节点 KV Cache 传输在 P99 出现 180ms 抖动，初步定位为 RDMA 队列拥塞，待下周压测验证双通道限速策略。",
    ].join("\n"),
  };
  await store.storage.write(
    "working/tasks/ai-engineering-benchmark-probe-active.md",
    serializeMarkdownDocument(activeTaskDoc),
  );

  // Probe B: Older (>95d) still-active ongoing task (tests "active items must not be hard-dropped by age")
  const longRunningTaskId = generateUlid(now.getTime() - 105 * 86_400_000);
  const longRunningTaskDoc: ZhiDocument = {
    frontmatter: {
      id: longRunningTaskId,
      uri: "zhi://working/tasks/ai-engineering-long-running-migration",
      scope: "space:ai-engineering",
      kind: "task",
      status: "active",
      pinned: false,
      ttl_days: null,
      task_state: "ongoing",
      supersedes: [],
      superseded_by: null,
      sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
      entities: ["sqlite-vec-migration", "zero-downtime"],
      created_at: daysAgoIso(105),
      updated_at: daysAgoIso(105),
      last_ai_hash: null,
    },
    body: [
      "# Long-Running Active Task: 零停机 SQLite-Vec 索引迁移方案",
      "",
      "跨季度持续推进中的存储迁移事项：保留双写影子表与一致性校验脚本，尚未切换到全量读流量，需要持续保留为活跃状态直到验收关闭。",
    ].join("\n"),
  };
  await store.storage.write(
    "working/tasks/ai-engineering-long-running-migration.md",
    serializeMarkdownDocument(longRunningTaskDoc),
  );

  // Probe C: Retired historical decision (must stay out of default search, return on includeHistory=true)
  const retiredHistoryId = generateUlid(now.getTime() - 200 * 86_400_000);
  const retiredHistoryDoc: ZhiDocument = {
    frontmatter: {
      id: retiredHistoryId,
      uri: "zhi://space/ai-engineering/decisions/legacy-grpc-broker-retired",
      scope: "space:ai-engineering",
      kind: "decision",
      status: "retired",
      pinned: false,
      ttl_days: null,
      supersedes: [],
      superseded_by: null,
      sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
      entities: ["legacy-grpc-broker"],
      created_at: daysAgoIso(200),
      updated_at: daysAgoIso(200),
      last_ai_hash: null,
    },
    body: [
      "# Retired Decision: 早期 gRPC Broker 中间层选型（已退役）",
      "",
      "2025 年曾采用自定义 gRPC Broker 聚合多模型流式响应，现已退役并由本地直连协议替代，仅作历史审计追溯保留。",
    ].join("\n"),
  };
  await store.storage.write(
    "wiki/spaces/ai-engineering/decisions/legacy-grpc-broker-retired.md",
    serializeMarkdownDocument(retiredHistoryDoc),
  );

  // Probe D: Raw-only document (must NOT hit default search, MUST hit includeRaw=true)
  const rawOnlyId = generateUlid(now.getTime() - 5 * 86_400_000);
  const rawOnlyPath = `raw/2026/12/${rawOnlyId}.raw.md`;
  await store.storage.write(
    rawOnlyPath,
    serializeRawDocument({
      frontmatter: {
        id: rawOnlyId,
        uri: `zhi://raw/${rawOnlyId}`,
        scope: "space:ai-engineering",
        kind: "raw",
        source_channel: "ingest",
        source_ref: "file:///synthetic/quartz-scheduler-audit.pdf",
        title: "Quartz-Zeta 分布式调度延迟审计原始记录",
        content_hash: `sha256:probe-${rawOnlyId}`,
        attachment: null,
        ingested_at: daysAgoIso(5),
      },
      body: [
        "# Quartz-Zeta 分布式调度延迟审计原始记录",
        "",
        "原始抓包日志显示 Quartz-Zeta 调度器在 32 核节点上出现 epoll 唤醒风暴，单次租约续期延迟峰值达到 412ms。这段细节仅存在于 raw 原始归档，尚未提炼为 wiki。",
      ].join("\n"),
    }),
  );

  // Probe E: Multi-update long wiki document (simulates repeated Update-in-Place growth)
  const longWikiPath = "wiki/spaces/ai-engineering/concepts/long-evolving-agent-runtime.md";
  const updateCount = spec.name === "S0_current" ? 1 : 8;
  const updateSections: string[] = [];
  for (let u = 1; u <= updateCount; u++) {
    updateSections.push(
      `## Update (2026-${String(((u - 1) % 12) + 1).padStart(2, "0")}-10)\n\n` +
        `第 ${u} 次演进补充：记录运行时沙箱权限分级、子进程信号回收、工具调用超时熔断与上下文压缩触发阈值的实测数据。`.repeat(12),
    );
  }
  await store.storage.write(
    longWikiPath,
    serializeMarkdownDocument({
      frontmatter: {
        id: generateUlid(now.getTime() - 3 * 86_400_000),
        uri: "zhi://space/ai-engineering/concepts/long-evolving-agent-runtime",
        scope: "space:ai-engineering",
        kind: "concept",
        status: "active",
        pinned: true,
        ttl_days: null,
        supersedes: [],
        superseded_by: null,
        sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
        entities: ["agent-runtime", "sandbox"],
        created_at: daysAgoIso(60),
        updated_at: daysAgoIso(3),
        last_ai_hash: null,
      },
      body: [
        "# Long-Evolving Agent Runtime Architecture",
        "",
        "核心架构概览：记录多宿主 Agent 运行时的核心约束、隔离模型与演进经验。",
        "",
        ...updateSections,
      ].join("\n\n"),
    }),
  );

  // Check if the real Elad Gil 21KB raw PDF exists in the clone; else create a 22KB synthetic raw PDF doc
  let longRawTarget = "raw:01MA8NY9A5SJHPRV1SX3G36V19";
  const realLongRaw = await store.storage.read("raw/2026/12/01MA8NY9A5SJHPRV1SX3G36V19.raw.md");
  if (!realLongRaw) {
    const syntheticLongRawId = generateUlid(now.getTime() - 1 * 86_400_000);
    longRawTarget = `raw:${syntheticLongRawId}`;
    const chapters = Array.from({ length: 16 }, (_, idx) =>
      `## Section ${idx + 1}: Large Technical Document Chapter ${idx + 1}\n\n` +
      `这是一段用于模拟 16 页技术长文的原始内容，包含架构权衡、吞吐基准、内存占用曲线与生产事故复盘分析。`.repeat(20),
    ).join("\n\n");
    await store.storage.write(
      `raw/2026/12/${syntheticLongRawId}.raw.md`,
      serializeRawDocument({
        frontmatter: {
          id: syntheticLongRawId,
          uri: `zhi://raw/${syntheticLongRawId}`,
          scope: "space:ai-research",
          kind: "raw",
          source_channel: "ingest",
          source_ref: "file:///synthetic/long-paper.pdf",
          title: "Synthetic 16-Page Technical Paper",
          content_hash: `sha256:long-${syntheticLongRawId}`,
          attachment: null,
          ingested_at: daysAgoIso(1),
        },
        body: `# Synthetic 16-Page Technical Paper\n\n${chapters}`,
      }),
    );
  }

  // 2. Grow profile/preferences.md (appending realistic preference sections)
  if (spec.extraPreferences > 0) {
    const prefSnap = await store.storage.read("profile/preferences.md");
    if (prefSnap) {
      const prefDoc = parseMarkdownDocument(prefSnap.content);
      const additions: string[] = [];
      for (let i = 1; i <= spec.extraPreferences; i++) {
        additions.push(
          [
            `## 工程偏好条目 #${i}：规范化输出与评审约束 (2026-12-${String((i % 20) + 1).padStart(2, "0")})`,
            "",
            `- 在涉及系统设计或排查结论时，优先列出可复现的验证命令与边界条件，不省略风险项（偏好编号 P-${i}）。`,
            `- 如果存在多个备选方案，必须明确说明默认推荐项以及触发切换方案的量化条件。`,
            `<!-- auto-promoted, sources: raw:01MA8JRG19JT8VFKK4CQB7HQ11 -->`,
          ].join("\n"),
        );
      }
      await store.storage.write(
        "profile/preferences.md",
        serializeMarkdownDocument({
          frontmatter: { ...prefDoc.frontmatter, updated_at: nowIso },
          body: `${prefDoc.body.trimEnd()}\n\n${additions.join("\n\n")}`,
        }),
      );
    }
  }

  // 3. Grow working/active.md (appending ongoing items to the single shared file, mirroring current behavior)
  if (spec.extraActiveItems > 0) {
    const actSnap = await store.storage.read("working/active.md");
    if (actSnap) {
      const actDoc = parseMarkdownDocument(actSnap.content);
      const items: string[] = [];
      for (let i = 1; i <= spec.extraActiveItems; i++) {
        const ageDays = i * 4;
        const stamp = daysAgoIso(ageDays).slice(0, 10);
        items.push(
          [
            `## 活跃事项 #${i}：推进模块 ${i} 性能与稳定性验收 (${stamp})`,
            "",
            `当前状态：进行中（持续 ${ageDays} 天）。需完成隔离压测、失败回滚演练以及跨宿主验收记录，未完成前保持活跃追踪。`,
          ].join("\n"),
        );
      }
      await store.storage.write(
        "working/active.md",
        serializeMarkdownDocument({
          frontmatter: { ...actDoc.frontmatter, updated_at: nowIso },
          body: `${actDoc.body.trimEnd()}\n\n${items.join("\n\n")}`,
        }),
      );
    }
  }

  // 4. Grow working/daily/YYYY-MM-DD.md (including multi-update entries for today & yesterday)
  for (let d = 0; d < spec.dailyDays; d++) {
    const dayIso = daysAgoIso(d);
    const dayStr = dayIso.slice(0, 10);
    const dailyPath = `working/daily/${dayStr}.md`;
    const updates: string[] = [];
    for (let u = 1; u <= spec.dailyUpdatesPerDay; u++) {
      updates.push(
        `## Update (${String(8 + u * 3).padStart(2, "0")}:15 UTC)\n\n` +
          `- [Day-${d} Update-${u}] 完成仓库模块 ${d}-${u} 排查与重构，确认回归测试通过并记录关键决策与下一步验证项。`,
      );
    }
    const body = [
      `# Daily Summary (${dayStr})`,
      "",
      `- [Day-${d} Morning] 启动当日任务队列，同步空间索引与基线指标。`,
      "",
      ...updates,
    ].join("\n");
    await store.storage.write(
      dailyPath,
      serializeMarkdownDocument({
        frontmatter: {
          id: generateUlid(now.getTime() - d * 86_400_000),
          uri: `zhi://working/daily/${dayStr}`,
          scope: "personal",
          kind: "daily",
          status: "active",
          pinned: false,
          ttl_days: null,
          supersedes: [],
          superseded_by: null,
          sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
          entities: [],
          created_at: dayIso,
          updated_at: dayIso,
          last_ai_hash: null,
        },
        body,
      }),
    );
  }

  // 5. Grow working/tasks/*.md (spread over 1..200 days, mimicking real task accumulation)
  const taskSpaces: ScopeRef[] = [
    "space:ai-engineering",
    "space:ai-research",
    "space:dsh-workspace",
    "space:zhi",
  ];
  for (let i = 1; i <= spec.extraTasks; i++) {
    const ageDays = Math.floor((i / Math.max(1, spec.extraTasks)) * 200);
    const tsIso = daysAgoIso(ageDays);
    const scope = taskSpaces[i % taskSpaces.length]!;
    const slug = `${scope.slice("space:".length)}-synthetic-task-${String(i).padStart(3, "0")}`;
    await store.storage.write(
      `working/tasks/${slug}.md`,
      serializeMarkdownDocument({
        frontmatter: {
          id: generateUlid(now.getTime() - ageDays * 86_400_000 - i),
          uri: `zhi://working/tasks/${slug}`,
          scope,
          kind: "task",
          status: "active",
          pinned: false,
          ttl_days: null,
          supersedes: [],
          superseded_by: null,
          sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
          entities: [`service-${i % 15}`, `pipeline-${i % 9}`],
          created_at: tsIso,
          updated_at: tsIso,
          last_ai_hash: null,
        },
        body: [
          `# Task #${i}: 模块 ${i % 15} 构建缓存与并发重试排查`,
          "",
          `任务背景：在 ${scope} 执行例行功能迭代与故障排查，对比了批量调度、超时重试与缓存命中率指标。`,
          `主要结论：调整并发度至 ${(i % 8) + 2} 并增加幂等键校验后，P95 延迟下降 ${10 + (i % 35)}%，相关脚本已提交测试。`,
        ].join("\n"),
      }),
    );
  }

  // 6. Grow wiki/ active + retired pages
  for (let i = 1; i <= spec.extraWikiPages; i++) {
    const ageDays = (i * 5) % 160;
    const tsIso = daysAgoIso(ageDays);
    const kind = i % 3 === 0 ? "playbook" : i % 3 === 1 ? "concept" : "decision";
    const folder = kind === "playbook" ? "playbooks" : kind === "decision" ? "decisions" : "concepts";
    const slug = `synthetic-wiki-${kind}-${String(i).padStart(3, "0")}`;
    await store.storage.write(
      `wiki/spaces/ai-engineering/${folder}/${slug}.md`,
      serializeMarkdownDocument({
        frontmatter: {
          id: generateUlid(now.getTime() - ageDays * 86_400_000 - 1000 - i),
          uri: `zhi://space/ai-engineering/${folder}/${slug}`,
          scope: "space:ai-engineering",
          kind,
          status: "active",
          pinned: i <= 3,
          ttl_days: null,
          supersedes: [],
          superseded_by: null,
          sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
          entities: [`topic-${i % 12}`, "ai-engineering"],
          created_at: tsIso,
          updated_at: tsIso,
          last_ai_hash: null,
        },
        body: [
          `# Synthetic Wiki ${kind} #${i}: 分布式 Agent 执行与容错模式`,
          "",
          `总结主题 ${i} 的架构边界、失败恢复机制与可观测性埋点建议，便于后续复杂工程决策复用。`.repeat(4),
        ].join("\n"),
      }),
    );
  }

  for (let i = 1; i <= spec.extraRetiredWikiPages; i++) {
    const ageDays = 370 + i;
    const tsIso = daysAgoIso(ageDays);
    const slug = `retired-archive-page-${String(i).padStart(3, "0")}`;
    await store.storage.write(
      `wiki/spaces/ai-engineering/concepts/${slug}.md`,
      serializeMarkdownDocument({
        frontmatter: {
          id: generateUlid(now.getTime() - ageDays * 86_400_000 - 2000 - i),
          uri: `zhi://space/ai-engineering/concepts/${slug}`,
          scope: "space:ai-engineering",
          kind: "concept",
          status: "retired",
          pinned: false,
          ttl_days: null,
          supersedes: [],
          superseded_by: null,
          sources: ["raw:01MA8JRG19JT8VFKK4CQB7HQ11"],
          entities: [`retired-topic-${i % 10}`],
          created_at: tsIso,
          updated_at: tsIso,
          last_ai_hash: null,
        },
        body: [
          `# Retired Archive Page #${i}: 历史旧版架构方案归档`,
          "",
          `历史方案 ${i} 的背景、实现与淘汰原因记录，仅在显式 include_history 查询时召回。`.repeat(4),
        ].join("\n"),
      }),
    );
  }

  // 7. Grow raw/YYYY/MM/ large documents (to measure raw chunk bloat & SQLite scan impact)
  for (let i = 1; i <= spec.extraRawDocs; i++) {
    const ageDays = (i * 2) % 180;
    const tsIso = daysAgoIso(ageDays);
    const rawId = generateUlid(now.getTime() - ageDays * 86_400_000 - 5000 - i);
    const para =
      `原始长文档 #${i} 段落：包含外部文章摘录、会议纪要、基准数字与多轮会话日志，用于模拟大规模 raw 归档下的 SQLite chunk_embeddings 扫描压力。`;
    const body = [
      `# Archived Raw Source #${i}`,
      "",
      ...Array.from(
        { length: spec.rawParagraphRepeat },
        (_, p) => `## Raw Part ${p + 1}\n\n${para.repeat(4)}`,
      ),
    ].join("\n\n");
    await store.storage.write(
      `raw/2026/12/${rawId}.raw.md`,
      serializeRawDocument({
        frontmatter: {
          id: rawId,
          uri: `zhi://raw/${rawId}`,
          scope: "space:ai-engineering",
          kind: "raw",
          source_channel: "ingest",
          source_ref: `file:///synthetic/raw-archive-${i}.md`,
          title: `Archived Raw Source #${i}`,
          content_hash: `sha256:synraw-${i}-${rawId}`,
          attachment: null,
          ingested_at: tsIso,
        },
        body,
      }),
    );
  }

  return {
    activeTaskId,
    activeTaskQuery: "Prefill-Decode KV Cache 路由排查 RDMA",
    longRunningTaskId,
    longRunningTaskQuery: "零停机 SQLite-Vec 索引迁移 影子表",
    retiredHistoryId,
    retiredHistoryQuery: "早期 gRPC Broker 中间层选型 退役",
    rawOnlyId,
    rawOnlyQuery: "Quartz-Zeta 分布式调度 epoll 唤醒风暴",
    longWikiPath,
    longRawTarget,
  };
}

function measureSectionChars(assembledText: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const parts = assembledText.split(/\n(?=### )/);
  sections["header"] = parts[0] ?? "";
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const firstLine = part.split("\n", 1)[0] ?? "";
    const match = /^### (.+?)(?:\s*\(([^()]+)\))$/.exec(firstLine.trim());
    const key = match?.[2] ?? match?.[1]?.trim() ?? `section_${i}`;
    sections[key] = part;
  }
  return sections;
}

function medianMs(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Number(
    (sorted.length % 2 === 0
      ? (sorted[mid - 1]! + sorted[mid]!) / 2
      : sorted[mid]!
    ).toFixed(2),
  );
}

async function benchLatency<T>(
  runs: number,
  fn: () => Promise<T>,
): Promise<{ result: T; medianMs: number; maxMs: number }> {
  const times: number[] = [];
  let last!: T;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    last = await fn();
    times.push(performance.now() - t0);
  }
  return {
    result: last,
    medianMs: medianMs(times),
    maxMs: Number(Math.max(...times).toFixed(2)),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await rm(d, { recursive: true, force: true });
  }
});

describe("Progressive Loading & Capacity Growth Baseline (Isolated Clone)", () => {
  test("measures token budgets, recall quality, and query latency across S0/S1/S2 without touching real ~/.zhi", async () => {
    const beforeReal = await snapshotRealStoreGuard();
    const embedder = new DeterministicHashEmbedder();
    const fixedNow = new Date("2026-12-20T14:00:00.000Z");

    const allReports: Array<Record<string, unknown>> = [];

    for (const spec of SCALES) {
      const { cloneHome, usedRealClone } = await cloneStoreToTemp(spec.name);
      const store = ZhiStore.openLocal(cloneHome);
      const anchors = await seedGrowthData(store, spec, fixedNow);

      const index = ZhiIndex.openForStore(store);
      try {
        await refreshWikiIndexes(store, index, fixedNow);
        const reindexReport = await index.reindex(store, embedder);

        // Inspect SQLite row composition (especially raw & retired embedding share)
        const rawDb = new Database(index.dbPath, { readonly: true });
        const dbBreakdown = rawDb
          .query(
            `SELECT d.status, d.kind, COUNT(DISTINCT d.id) as docs, COUNT(e.chunk_id) as embeddings
             FROM documents d
             LEFT JOIN chunks c ON c.doc_id = d.id
             LEFT JOIN chunk_embeddings e ON e.chunk_id = c.chunk_id
             GROUP BY d.status, d.kind`,
          )
          .all() as Array<{ status: string; kind: string; docs: number; embeddings: number }>;
        rawDb.close();

        const totalEmbeddings = dbBreakdown.reduce((s, r) => s + r.embeddings, 0);
        const rawAndRetiredEmbeddings = dbBreakdown
          .filter((r) => r.kind === "raw" || r.status !== "active")
          .reduce((s, r) => s + r.embeddings, 0);

        // 1. A-tier startup context assembly
        const startupBench = await benchLatency(5, () =>
          assembleStartupContext(store, {
            currentSpace: "space:ai-engineering",
            harness: "antigravity",
            now: fixedNow,
          }),
        );
        const startup = startupBench.result;
        const startupSections = measureSectionChars(startup.text);

        // Also check full raw size of each A-tier source file BEFORE truncation
        const rawSources: Record<string, string> = {};
        for (const p of [
          "profile/preferences.md",
          "profile/principles.md",
          "profile/interests.md",
          "working/active.md",
          `working/daily/${fixedNow.toISOString().slice(0, 10)}.md`,
          "wiki/spaces/ai-engineering/_index.md",
        ]) {
          const snap = await store.storage.read(p);
          if (snap) {
            try {
              rawSources[`source:${p}`] = parseMarkdownDocument(snap.content).body;
            } catch {
              rawSources[`source:${p}`] = snap.content;
            }
          }
        }

        // 2. B-tier first-turn prerecall (recent active task vs >90d ongoing task)
        const preRecallActiveBench = await benchLatency(5, () =>
          assembleFirstTurnPreRecall(
            store,
            index,
            {
              query: anchors.activeTaskQuery,
              currentSpace: "space:ai-engineering",
              now: fixedNow,
            },
            embedder,
          ),
        );
        const preRecallLongTaskBench = await benchLatency(5, () =>
          assembleFirstTurnPreRecall(
            store,
            index,
            {
              query: anchors.longRunningTaskQuery,
              currentSpace: "space:ai-engineering",
              now: fixedNow,
            },
            embedder,
          ),
        );

        // 3. C-tier search: active task, long-running task, retired history (default vs includeHistory), raw (default vs includeRaw)
        const searchActiveBench = await benchLatency(5, () =>
          index.search(
            {
              query: anchors.activeTaskQuery,
              currentSpace: "space:ai-engineering",
              nowMs: fixedNow.getTime(),
            },
            embedder,
          ),
        );
        const searchLongTaskBench = await benchLatency(5, () =>
          index.search(
            {
              query: anchors.longRunningTaskQuery,
              currentSpace: "space:ai-engineering",
              nowMs: fixedNow.getTime(),
            },
            embedder,
          ),
        );
        const searchHistoryDefaultBench = await benchLatency(5, () =>
          index.search(
            {
              query: anchors.retiredHistoryQuery,
              currentSpace: "space:ai-engineering",
              includeHistory: false,
              nowMs: fixedNow.getTime(),
            },
            embedder,
          ),
        );
        const searchHistoryIncludedBench = await benchLatency(5, () =>
          index.search(
            {
              query: anchors.retiredHistoryQuery,
              currentSpace: "space:ai-engineering",
              includeHistory: true,
              nowMs: fixedNow.getTime(),
            },
            embedder,
          ),
        );
        const searchRawDefaultBench = await benchLatency(5, () =>
          index.search(
            {
              query: anchors.rawOnlyQuery,
              currentSpace: "space:ai-engineering",
              includeRaw: false,
              nowMs: fixedNow.getTime(),
            },
            embedder,
          ),
        );
        const searchRawIncludedBench = await benchLatency(5, () =>
          index.search(
            {
              query: anchors.rawOnlyQuery,
              currentSpace: "space:ai-engineering",
              includeRaw: true,
              nowMs: fixedNow.getTime(),
            },
            embedder,
          ),
        );

        // 4. Long-document progressive zhi_read (using configured read_default_max_tokens + outline/section)
        const cfg = await store.getConfig();
        const readMaxTokens = cfg.budgets.read_default_max_tokens;
        const readLongRawBench = await benchLatency(5, async () =>
          index.readDocument(anchors.longRawTarget, {
            recordRecall: false,
            maxTokens: readMaxTokens,
            encoding: cfg.budgets.token_encoding,
          }),
        );
        const readLongWikiBench = await benchLatency(5, async () =>
          index.readDocument(anchors.longWikiPath, {
            recordRecall: false,
            maxTokens: readMaxTokens,
            encoding: cfg.budgets.token_encoding,
          }),
        );
        // Verify section-targeted progressive read on long raw PDF
        const secondHeading = readLongRawBench.result?.outline.find((o) => o.level === 2)?.heading;
        const readLongRawSection = secondHeading
          ? index.readDocument(anchors.longRawTarget, {
              recordRecall: false,
              section: secondHeading,
              maxTokens: readMaxTokens,
              encoding: cfg.budgets.token_encoding,
            })
          : null;

        // 5. Real BPE token measurement across all texts
        const tokenInputs: Record<string, string> = {
          "A_total_injected": startup.text,
          "B_prerecall_active": preRecallActiveBench.result.text,
          "C_search_json_active": JSON.stringify(searchActiveBench.result),
          "C_read_long_raw": readLongRawBench.result?.body ?? "",
          "C_read_long_wiki": readLongWikiBench.result?.body ?? "",
          ...rawSources,
        };
        for (const [secKey, secText] of Object.entries(startupSections)) {
          tokenInputs[`A_sec:${secKey}`] = secText;
        }
        const realTokens = measureRealBpeTokens(tokenInputs);

        // Verify post-upgrade behavioral invariants:
        // - Exact BPE token budget: real o200k tokens MUST NEVER exceed startup.maxTokens
        if (realTokens.available) {
          expect(realTokens.o200k["A_total_injected"]!).toBeLessThanOrEqual(startup.maxTokens);
          expect(startup.estimatedTokens).toBe(realTokens.o200k["A_total_injected"]!);
        }

        // - History recall: hidden by default, found when includeHistory=true
        const historyHiddenDefault = !searchHistoryDefaultBench.result.hits.some(
          (h) => h.id === anchors.retiredHistoryId,
        );
        const historyFoundExplicit = searchHistoryIncludedBench.result.hits.some(
          (h) => h.id === anchors.retiredHistoryId,
        );
        expect(historyHiddenDefault).toBe(true);
        expect(historyFoundExplicit).toBe(true);

        // - Raw recall: hidden by default, found when includeRaw=true
        const rawHiddenDefault = !searchRawDefaultBench.result.hits.some(
          (h) => h.id === anchors.rawOnlyId,
        );
        const rawFoundExplicit = searchRawIncludedBench.result.hits.some(
          (h) => h.id === anchors.rawOnlyId,
        );
        expect(rawHiddenDefault).toBe(true);
        expect(rawFoundExplicit).toBe(true);

        // - SQL pushdown: default search MUST NOT scan raw/retired embeddings
        const scannedDefault = searchActiveBench.result.scannedEmbeddings ?? totalEmbeddings;
        expect(scannedDefault).toBeLessThanOrEqual(totalEmbeddings - rawAndRetiredEmbeddings);

        // - Active task found in C-tier search
        const activeTaskRankC =
          searchActiveBench.result.hits.findIndex((h) => h.id === anchors.activeTaskId) + 1;
        expect(activeTaskRankC).toBeGreaterThan(0);

        // - Long-running (>105d) ongoing active task: MUST remain hot in B-tier AND rank in C-tier!
        const longTaskHitB = preRecallLongTaskBench.result.hitIds.includes(
          anchors.longRunningTaskId,
        );
        const longTaskRankC =
          searchLongTaskBench.result.hits.findIndex((h) => h.id === anchors.longRunningTaskId) + 1;
        expect(longTaskHitB).toBe(true);
        expect(longTaskRankC).toBeGreaterThan(0);

        // - A-tier per-section quotas: space _index.md & daily NEVER starved even at S2 heavy growth!
        const hasIndexInStartup = startup.includedPaths.includes(
          "wiki/spaces/ai-engineering/_index.md",
        );
        const hasActiveInStartup = startup.includedPaths.includes("working/active.md");
        const hasDailyInStartup = startup.includedPaths.some((p) =>
          p.startsWith("working/daily/"),
        );
        expect(hasIndexInStartup).toBe(true);
        expect(hasDailyInStartup).toBe(true);

        // - Tail-first daily: latest update MUST survive in A-tier!
        const dailyIncludedSection = Object.entries(startupSections).find(([k]) =>
          k.startsWith("working/daily/"),
        )?.[1] ?? "";
        const latestDailyMarker =
          spec.name === "S0_current"
            ? "04:04 UTC"
            : `Day-0 Update-${spec.dailyUpdatesPerDay}`;
        const dailyTailPreserved = dailyIncludedSection.includes(latestDailyMarker);
        expect(dailyTailPreserved).toBe(true);

        // - Explicit truncation notices whenever truncated
        if (startup.truncated) {
          expect(startup.text).toMatch(/…\[(truncated|folded):/);
        }

        // - Long raw PDF progressive read: capped at <= readMaxTokens with outline & section jump
        expect(readLongRawBench.result?.truncated).toBe(true);
        expect(readLongRawBench.result?.returnedTokens).toBeLessThanOrEqual(readMaxTokens);
        expect(readLongRawBench.result?.outline.length).toBeGreaterThan(1);
        expect(readLongRawBench.result?.truncationNotice).toContain("offset_chars=");
        if (readLongRawSection) {
          expect(readLongRawSection.body).toContain(secondHeading!);
        }

        // - Reversible restore + lossless compaction with raw archive snapshot (tested once on S0 clone)
        let lifecycleCheck: Record<string, unknown> | undefined;
        if (spec.name === "S0_current") {
          // Run consolidation sweep with no LLM: 105d ongoing task MUST stay active
          const sweep = await consolidate(store, index, { mode: "weekly", now: fixedNow });
          expect(sweep.retiredExpired).not.toContain(
            "working/tasks/ai-engineering-long-running-migration.md",
          );
          // Restore retired historical decision -> immediately returns in default search
          const restored = await restoreItem(store, index, anchors.retiredHistoryId, {
            embedder,
            now: fixedNow,
          });
          expect(restored.restored).toBe(true);
          const afterRestoreSearch = await index.search(
            {
              query: anchors.retiredHistoryQuery,
              currentSpace: "space:ai-engineering",
              includeHistory: false,
              nowMs: fixedNow.getTime(),
            },
            embedder,
          );
          expect(
            afterRestoreSearch.hits.some((h) => h.id === anchors.retiredHistoryId),
          ).toBe(true);

          // Compact wiki doc -> archives full pre-compaction text in raw/ and links in sources
          const compacted = await compactDocumentWithArchive(
            store,
            index,
            anchors.longWikiPath,
            "# Long-Evolving Agent Runtime Architecture\n\n精简版核心约束：沙箱隔离、超时熔断与分桶上下文预算。",
            { author: "human", embedder, now: fixedNow },
          );
          expect(compacted.found).toBe(true);
          expect(compacted.archiveRawId).toBeTruthy();
          expect(compacted.compactedTokens).toBeLessThan(compacted.previousTokens);
          const archiveDoc = index.readDocument(`raw:${compacted.archiveRawId}`, {
            recordRecall: false,
          });
          expect(archiveDoc?.body).toContain("核心架构概览");
          lifecycleCheck = {
            ongoingPreservedOnSweep: true,
            retiredRestoredToDefaultSearch: true,
            compactedOriginalPreservedRawId: compacted.archiveRawId,
          };
        }

        const report = {
          scale: spec.name,
          usedRealClone,
          corpus: {
            documents: reindexReport.indexedDocuments,
            chunks: reindexReport.indexedChunks,
            embeddings: totalEmbeddings,
            rawAndRetiredEmbeddings,
            scannedDefaultEmbeddings: scannedDefault,
            scanReductionPct: Number(
              (((totalEmbeddings - scannedDefault) / Math.max(1, totalEmbeddings)) * 100).toFixed(1),
            ),
            reindexMs: reindexReport.durationMs,
          },
          tokens: {
            tokenizerAvailable: realTokens.available,
            A_budget: startup.maxTokens,
            A_exact_counter: startup.estimatedTokens,
            A_real_o200k: realTokens.o200k["A_total_injected"] ?? null,
            A_real_cl100k: realTokens.cl100k["A_total_injected"] ?? null,
            A_truncated: startup.truncated,
            A_truncatedSections: startup.truncatedSections,
            A_includedPaths: startup.includedPaths,
            A_starved: {
              activeMissing: !hasActiveInStartup && spec.extraActiveItems > 0,
              dailyMissing: !hasDailyInStartup,
              spaceIndexMissing: !hasIndexInStartup,
              dailyLatestUpdateDropped: !dailyTailPreserved,
            },
            B_prerecall_o200k: realTokens.o200k["B_prerecall_active"] ?? 0,
            C_search_json_o200k: realTokens.o200k["C_search_json_active"] ?? 0,
            C_read_long_raw_returned_o200k: realTokens.o200k["C_read_long_raw"] ?? 0,
            C_read_long_raw_total_o200k: readLongRawBench.result?.totalTokens ?? 0,
            C_read_long_raw_outline_count: readLongRawBench.result?.outline.length ?? 0,
            C_read_long_wiki_returned_o200k: realTokens.o200k["C_read_long_wiki"] ?? 0,
            C_read_long_wiki_total_o200k: readLongWikiBench.result?.totalTokens ?? 0,
          },
          recall: {
            activeTaskHitB: preRecallActiveBench.result.hitIds.includes(anchors.activeTaskId),
            activeTaskRankC,
            longRunningTaskHitB: longTaskHitB,
            longRunningTaskRankC: longTaskRankC,
            historyHiddenDefault,
            historyFoundExplicit,
            rawHiddenDefault,
            rawFoundExplicit,
          },
          latencyMs: {
            startupMedian: startupBench.medianMs,
            prerecallActiveMedian: preRecallActiveBench.medianMs,
            searchActiveMedian: searchActiveBench.medianMs,
            searchHistoryMedian: searchHistoryIncludedBench.medianMs,
            searchRawMedian: searchRawIncludedBench.medianMs,
            readLongRawMedian: readLongRawBench.medianMs,
          },
          ...(lifecycleCheck ? { lifecycleCheck } : {}),
        };
        allReports.push(report);
      } finally {
        index.close();
      }
    }

    // Print reproducible structured metrics for inspection
    console.log("\n=== ZHI PROGRESSIVE LOADING REPORT (POST-UPGRADE) ===");
    console.log(JSON.stringify(allReports, null, 2));

    // Guardrail: real ~/.zhi MUST remain completely untouched
    const afterReal = await snapshotRealStoreGuard();
    expect(afterReal).toEqual(beforeReal);
  }, 60_000);
});
