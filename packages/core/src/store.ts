import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { isHumanModified } from "./conflict.ts";
import { hashBody } from "./hash.ts";
import {
  FrontmatterValidationError,
  parseMarkdownDocument,
  serializeMarkdownDocument,
} from "./markdown.ts";
import { LocalFsStorage, type StorageBackend } from "./storage.ts";
import type {
  DocumentKind,
  ScopeRef,
  ZhiConfig,
  ZhiDocument,
  ZhiState,
} from "./types.ts";
import { generateUlid } from "./ulid.ts";

export const DEFAULT_CONFIG: ZhiConfig = {
  schema_version: 1,
  models: {
    extract: null,
    consolidate: null,
    embed: null,
  },
  budgets: {
    token_encoding: "o200k_base",
    startup_inject_tokens: 2500,
    startup_sections: {
      profile_tokens: 800,
      active_tokens: 350,
      daily_tokens: 350,
      space_index_tokens: 800,
      notice_tokens: 120,
    },
    search_default_top_k: 6,
    search_card_max_refs: 5,
    read_default_max_tokens: 2500,
    read_index_max_tokens: 10000,
    active_default_ttl_days: 14,
  },
  capture: {
    enabled: true,
  },
  loop: {
    first_turn_prerecall: true,
    prerecall_min_score: 0.018,
    prerecall_max_tokens: 600,
    preference_auto_promote_count: 2,
    candidate_ttl_days: 30,
    daily_hour: 23,
    weekly_day: 0,
    hot_window_days: 90,
    cold_retire_days: 365,
    index_hot_limit: 15,
  },
  lifecycle: {
    active_auto_retire: false,
    active_stale_archive_days: 30,
    completed_task_archive_days: 90,
    daily_archive_days: 30,
    wiki_orphan_archive_days: 365,
    compaction_triggers: {
      profile_warn_tokens: 400,
      preferences_warn_tokens: 800,
      wiki_page_warn_tokens: 3500,
      wiki_page_warn_updates: 5,
    },
  },
};

export const DEFAULT_STATE: ZhiState = {
  schema_version: 1,
  paused: false,
  paused_at: null,
  paused_reason: null,
  last_consolidate_at: null,
  last_reindex_at: null,
};

export const STORE_DIRECTORIES = [
  "raw",
  "profile",
  "working",
  "working/daily",
  "working/tasks",
  "wiki",
  "wiki/spaces",
  "staging",
  "staging/inbox",
  "staging/conflicts",
  "staging/audit",
  "index",
] as const;

export function resolveZhiHome(override?: string): string {
  const raw = override ?? process.env.ZHI_HOME ?? path.join(os.homedir(), ".zhi");
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function slugifySegment(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "default";
}

const GENERIC_CONTAINER_DIRS = new Set([
  "desktop",
  "documents",
  "downloads",
  "workspace",
  "workspaces",
  "projects",
  "project",
  "repos",
  "code",
  "dev",
  "src",
  "home",
  "users",
  "tmp",
  "temp",
]);

/**
 * Derive a machine-independent space scope from a working directory.
 * 1. Git repository with origin remote -> `space:<repo-slug>`
 * 2. Local git repository without origin -> `space:<toplevel-dir-slug>`
 * 3. Non-git generic container / home / root directory -> `personal`
 * 4. Standalone non-git project directory -> `space:<basename-slug>`
 */
export function resolveSpaceFromCwd(cwd: string): ScopeRef {
  try {
    const remote = execFileSync(
      "git",
      ["-C", cwd, "config", "--get", "remote.origin.url"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (remote) {
      const cleaned = remote.replace(/\/+$/, "");
      const lastSegment = cleaned.split(/[/:]/).pop() ?? "";
      if (lastSegment) {
        return `space:${slugifySegment(lastSegment)}`;
      }
    }
  } catch {
    // Not a git repo or no origin remote
  }

  try {
    const topLevel = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (topLevel) {
      const repoName = path.basename(topLevel);
      if (repoName) {
        return `space:${slugifySegment(repoName)}`;
      }
    }
  } catch {
    // Not inside a git working tree
  }

  const resolved = path.resolve(cwd);
  const homeDir = path.resolve(os.homedir());
  const tmpDir = path.resolve(os.tmpdir());
  if (
    resolved === path.parse(resolved).root ||
    resolved === homeDir ||
    resolved === tmpDir ||
    resolved === "/tmp" ||
    resolved === "/private/tmp"
  ) {
    return "personal";
  }

  const base = path.basename(resolved);
  if (!base || GENERIC_CONTAINER_DIRS.has(base.toLowerCase())) {
    return "personal";
  }
  return `space:${slugifySegment(base)}`;
}

export interface InitResult {
  location: string;
  created: string[];
  existing: string[];
}

export interface StoreStatus {
  location: string;
  backend: string;
  initialized: boolean;
  paused: boolean;
  pausedAt: string | null;
  pausedReason: string | null;
  lastConsolidateAt: string | null;
  lastReindexAt: string | null;
  counts: {
    raw: number;
    profile: number;
    daily: number;
    tasks: number;
    wiki: number;
    inbox: number;
    conflicts: number;
  };
  indexPresent: boolean;
  modelsConfigured: {
    extract: boolean;
    consolidate: boolean;
    embed: boolean;
  };
}

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
}

export interface DoctorReport {
  location: string;
  ok: boolean;
  checks: DoctorCheck[];
}

function makeSeedDocument(params: {
  uri: string;
  scope: ScopeRef;
  kind: DocumentKind;
  body: string;
  pinned?: boolean;
  ttlDays?: number | null;
  nowIso: string;
}): ZhiDocument {
  return {
    frontmatter: {
      id: generateUlid(),
      uri: params.uri,
      scope: params.scope,
      kind: params.kind,
      status: "active",
      pinned: params.pinned ?? false,
      ttl_days: params.ttlDays ?? null,
      supersedes: [],
      superseded_by: null,
      sources: [],
      entities: [],
      created_at: params.nowIso,
      updated_at: params.nowIso,
      last_ai_hash: hashBody(params.body),
    },
    body: params.body,
  };
}

export class ZhiStore {
  readonly storage: StorageBackend;

  constructor(storage: StorageBackend) {
    this.storage = storage;
  }

  static openLocal(homeOverride?: string): ZhiStore {
    return new ZhiStore(new LocalFsStorage(resolveZhiHome(homeOverride)));
  }

  async init(now: Date = new Date()): Promise<InitResult> {
    const created: string[] = [];
    const existing: string[] = [];
    const nowIso = now.toISOString();

    for (const dir of STORE_DIRECTORIES) {
      await this.storage.ensureDir(dir);
    }

    const ensureFile = async (logicalPath: string, content: string) => {
      if (await this.storage.exists(logicalPath)) {
        existing.push(logicalPath);
        return;
      }
      await this.storage.write(logicalPath, content, null);
      created.push(logicalPath);
    };

    await ensureFile("config.yaml", YAML.stringify(DEFAULT_CONFIG));
    await ensureFile(
      "state.json",
      `${JSON.stringify(DEFAULT_STATE, null, 2)}\n`,
    );

    const seedDocs: Array<{ path: string; doc: ZhiDocument }> = [
      {
        path: "profile/profile.md",
        doc: makeSeedDocument({
          uri: "zhi://personal/profile",
          scope: "personal",
          kind: "profile",
          pinned: true,
          nowIso,
          body: [
            "# User Profile",
            "",
            "<!-- Open-ended structure: add, rename, or remove H2 sections freely. Empty sections cost 0 tokens at startup; sections titled with （on-demand） or (on-demand) are omitted from A-tier startup context and read only via zhi_read. -->",
            "",
            "## 身份与角色",
            "<!-- 称呼、所在领域或角色 -->",
            "",
            "## 长期关注与目标",
            "<!-- 持续投入的主题、专业领域或阶段性目标 -->",
            "",
            "## 常用工具与环境",
            "<!-- 跨场景稳定使用的软件、平台、语言、设备或工作方法（不限于编程） -->",
            "",
            "## 个人背景（on-demand）",
            "<!-- 较私密或低频的背景信息；默认不注入每轮 A 档上下文 -->",
          ].join("\n"),
        }),
      },
      {
        path: "profile/preferences.md",
        doc: makeSeedDocument({
          uri: "zhi://personal/preferences",
          scope: "personal",
          kind: "preference",
          pinned: true,
          nowIso,
          body: [
            "# Preferences",
            "",
            "<!-- Open-ended structure: add, rename, or remove H2 sections freely. Prefer crisp single-line rules (触发条件 → 执行规则). Empty sections cost 0 tokens at startup; sections titled with （on-demand） or (on-demand) are read only on demand. -->",
            "",
            "## 思考与判断",
            "<!-- 如何分析问题、给建议、处理不确定性与反方证据 -->",
            "",
            "## 表达与格式",
            "<!-- 语气、结构、详略与固定输出格式 -->",
            "",
            "## 协作与边界",
            "<!-- 何时直接执行、何时先确认、授权与隐私红线 -->",
          ].join("\n"),
        }),
      },
      {
        path: "working/active.md",
        doc: makeSeedDocument({
          uri: "zhi://personal/active",
          scope: "personal",
          kind: "active",
          ttlDays: null,
          nowIso,
          body: "# Active Focus\n\n<!-- Current priorities and ongoing multi-session workstreams. -->",
        }),
      },
      {
        path: "wiki/index.md",
        doc: makeSeedDocument({
          uri: "zhi://wiki/index",
          scope: "personal",
          kind: "index",
          pinned: true,
          nowIso,
          body: "# Zhi Wiki Index",
        }),
      },
    ];

    for (const item of seedDocs) {
      await ensureFile(item.path, serializeMarkdownDocument(item.doc));
    }

    await ensureFile(
      "wiki/log.md",
      `# Zhi Wiki Change Log\n\n## [${nowIso.slice(0, 10)}] init\n- Initialized zhi store.\n`,
    );

    return {
      location: this.storage.location,
      created,
      existing,
    };
  }

  async isInitialized(): Promise<boolean> {
    const [hasConfig, hasState] = await Promise.all([
      this.storage.exists("config.yaml"),
      this.storage.exists("state.json"),
    ]);
    return hasConfig && hasState;
  }

  async getConfig(): Promise<ZhiConfig> {
    const snap = await this.storage.read("config.yaml");
    if (!snap) return structuredClone(DEFAULT_CONFIG);
    const parsed = (YAML.parse(snap.content) ?? {}) as Partial<ZhiConfig>;
    return {
      schema_version: parsed.schema_version ?? DEFAULT_CONFIG.schema_version,
      models: {
        extract: parsed.models?.extract ?? null,
        consolidate: parsed.models?.consolidate ?? null,
        embed: parsed.models?.embed ?? null,
      },
      budgets: {
        token_encoding:
          parsed.budgets?.token_encoding === "cl100k_base"
            ? "cl100k_base"
            : DEFAULT_CONFIG.budgets.token_encoding,
        startup_inject_tokens:
          parsed.budgets?.startup_inject_tokens ??
          DEFAULT_CONFIG.budgets.startup_inject_tokens,
        startup_sections: {
          profile_tokens:
            parsed.budgets?.startup_sections?.profile_tokens ??
            DEFAULT_CONFIG.budgets.startup_sections.profile_tokens,
          active_tokens:
            parsed.budgets?.startup_sections?.active_tokens ??
            DEFAULT_CONFIG.budgets.startup_sections.active_tokens,
          daily_tokens:
            parsed.budgets?.startup_sections?.daily_tokens ??
            DEFAULT_CONFIG.budgets.startup_sections.daily_tokens,
          space_index_tokens:
            parsed.budgets?.startup_sections?.space_index_tokens ??
            DEFAULT_CONFIG.budgets.startup_sections.space_index_tokens,
          notice_tokens:
            parsed.budgets?.startup_sections?.notice_tokens ??
            DEFAULT_CONFIG.budgets.startup_sections.notice_tokens,
        },
        search_default_top_k:
          parsed.budgets?.search_default_top_k ??
          DEFAULT_CONFIG.budgets.search_default_top_k,
        search_card_max_refs:
          parsed.budgets?.search_card_max_refs ??
          DEFAULT_CONFIG.budgets.search_card_max_refs,
        read_default_max_tokens:
          parsed.budgets?.read_default_max_tokens ??
          DEFAULT_CONFIG.budgets.read_default_max_tokens,
        read_index_max_tokens:
          parsed.budgets?.read_index_max_tokens ??
          DEFAULT_CONFIG.budgets.read_index_max_tokens,
        active_default_ttl_days:
          parsed.budgets?.active_default_ttl_days ??
          DEFAULT_CONFIG.budgets.active_default_ttl_days,
      },
      capture: {
        enabled: parsed.capture?.enabled ?? DEFAULT_CONFIG.capture.enabled,
      },
      loop: {
        first_turn_prerecall:
          parsed.loop?.first_turn_prerecall ??
          DEFAULT_CONFIG.loop.first_turn_prerecall,
        prerecall_min_score:
          parsed.loop?.prerecall_min_score ??
          DEFAULT_CONFIG.loop.prerecall_min_score,
        prerecall_max_tokens:
          parsed.loop?.prerecall_max_tokens ??
          DEFAULT_CONFIG.loop.prerecall_max_tokens,
        preference_auto_promote_count:
          parsed.loop?.preference_auto_promote_count ??
          DEFAULT_CONFIG.loop.preference_auto_promote_count,
        candidate_ttl_days:
          parsed.loop?.candidate_ttl_days ??
          DEFAULT_CONFIG.loop.candidate_ttl_days,
        daily_hour: parsed.loop?.daily_hour ?? DEFAULT_CONFIG.loop.daily_hour,
        weekly_day: parsed.loop?.weekly_day ?? DEFAULT_CONFIG.loop.weekly_day,
        hot_window_days:
          parsed.loop?.hot_window_days ?? DEFAULT_CONFIG.loop.hot_window_days,
        cold_retire_days:
          parsed.loop?.cold_retire_days ?? DEFAULT_CONFIG.loop.cold_retire_days,
        index_hot_limit:
          parsed.loop?.index_hot_limit ?? DEFAULT_CONFIG.loop.index_hot_limit,
      },
      lifecycle: {
        active_auto_retire:
          parsed.lifecycle?.active_auto_retire ??
          DEFAULT_CONFIG.lifecycle.active_auto_retire,
        active_stale_archive_days:
          parsed.lifecycle?.active_stale_archive_days ??
          DEFAULT_CONFIG.lifecycle.active_stale_archive_days,
        completed_task_archive_days:
          parsed.lifecycle?.completed_task_archive_days ??
          DEFAULT_CONFIG.lifecycle.completed_task_archive_days,
        daily_archive_days:
          parsed.lifecycle?.daily_archive_days ??
          DEFAULT_CONFIG.lifecycle.daily_archive_days,
        wiki_orphan_archive_days:
          parsed.lifecycle?.wiki_orphan_archive_days ??
          parsed.loop?.cold_retire_days ??
          DEFAULT_CONFIG.lifecycle.wiki_orphan_archive_days,
        compaction_triggers: {
          profile_warn_tokens:
            parsed.lifecycle?.compaction_triggers?.profile_warn_tokens ??
            DEFAULT_CONFIG.lifecycle.compaction_triggers.profile_warn_tokens,
          preferences_warn_tokens:
            parsed.lifecycle?.compaction_triggers?.preferences_warn_tokens ??
            DEFAULT_CONFIG.lifecycle.compaction_triggers.preferences_warn_tokens,
          wiki_page_warn_tokens:
            parsed.lifecycle?.compaction_triggers?.wiki_page_warn_tokens ??
            DEFAULT_CONFIG.lifecycle.compaction_triggers.wiki_page_warn_tokens,
          wiki_page_warn_updates:
            parsed.lifecycle?.compaction_triggers?.wiki_page_warn_updates ??
            DEFAULT_CONFIG.lifecycle.compaction_triggers.wiki_page_warn_updates,
        },
      },
      ...(Array.isArray(parsed.spaces) ? { spaces: parsed.spaces.map(String) } : {}),
    };
  }

  async saveConfig(config: ZhiConfig): Promise<void> {
    await this.storage.write("config.yaml", YAML.stringify(config));
  }

  async getState(): Promise<ZhiState> {
    const snap = await this.storage.read("state.json");
    if (!snap) return structuredClone(DEFAULT_STATE);
    const parsed = JSON.parse(snap.content) as Partial<ZhiState>;
    return {
      schema_version: parsed.schema_version ?? DEFAULT_STATE.schema_version,
      paused: parsed.paused ?? false,
      paused_at: parsed.paused_at ?? null,
      paused_reason: parsed.paused_reason ?? null,
      last_consolidate_at: parsed.last_consolidate_at ?? null,
      last_reindex_at: parsed.last_reindex_at ?? null,
    };
  }

  async updateState(
    mutator: (current: ZhiState) => ZhiState,
  ): Promise<ZhiState> {
    const snap = await this.storage.read("state.json");
    const current = snap
      ? ({ ...DEFAULT_STATE, ...(JSON.parse(snap.content) as Partial<ZhiState>) })
      : structuredClone(DEFAULT_STATE);
    const next = mutator(current);
    await this.storage.write(
      "state.json",
      `${JSON.stringify(next, null, 2)}\n`,
      snap?.etag ?? null,
    );
    return next;
  }

  async pause(reason?: string, now: Date = new Date()): Promise<ZhiState> {
    return this.updateState((s) => ({
      ...s,
      paused: true,
      paused_at: now.toISOString(),
      paused_reason: reason?.trim() || null,
    }));
  }

  async resume(): Promise<ZhiState> {
    return this.updateState((s) => ({
      ...s,
      paused: false,
      paused_at: null,
      paused_reason: null,
    }));
  }

  async getStatus(): Promise<StoreStatus> {
    const initialized = await this.isInitialized();
    const [
      config,
      state,
      rawFiles,
      profileFiles,
      dailyFiles,
      taskFiles,
      wikiFiles,
      inboxFiles,
      conflictFiles,
      indexPresent,
    ] = await Promise.all([
      this.getConfig().catch(() => structuredClone(DEFAULT_CONFIG)),
      this.getState().catch(() => structuredClone(DEFAULT_STATE)),
      this.storage.list("raw"),
      this.storage.list("profile"),
      this.storage.list("working/daily"),
      this.storage.list("working/tasks"),
      this.storage.list("wiki"),
      this.storage.list("staging/inbox"),
      this.storage.list("staging/conflicts"),
      this.storage.exists("index/zhi.sqlite"),
    ]);

    return {
      location: this.storage.location,
      backend: this.storage.kind,
      initialized,
      paused: state.paused,
      pausedAt: state.paused_at,
      pausedReason: state.paused_reason,
      lastConsolidateAt: state.last_consolidate_at,
      lastReindexAt: state.last_reindex_at,
      counts: {
        raw: rawFiles.filter((f) => f.path.endsWith(".raw.md")).length,
        profile: profileFiles.filter((f) => f.path.endsWith(".md")).length,
        daily: dailyFiles.filter((f) => f.path.endsWith(".md")).length,
        tasks: taskFiles.filter((f) => f.path.endsWith(".md")).length,
        wiki: wikiFiles.filter(
          (f) => f.path.endsWith(".md") && f.path !== "wiki/log.md",
        ).length,
        inbox: inboxFiles.length,
        conflicts: conflictFiles.length,
      },
      indexPresent,
      modelsConfigured: {
        extract: config.models.extract !== null,
        consolidate: config.models.consolidate !== null,
        embed: config.models.embed !== null,
      },
    };
  }

  async doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];

    const initialized = await this.isInitialized();
    checks.push({
      name: "store_initialized",
      status: initialized ? "ok" : "error",
      detail: initialized
        ? `Store initialized at ${this.storage.location}`
        : `Store not initialized at ${this.storage.location}; run "zhi init"`,
    });

    if (!initialized) {
      return { location: this.storage.location, ok: false, checks };
    }

    // Check config.yaml
    let config: ZhiConfig | null = null;
    try {
      config = await this.getConfig();
      checks.push({
        name: "config_yaml",
        status: "ok",
        detail: `schema_version=${config.schema_version}, startup_budget=${config.budgets.startup_inject_tokens}`,
      });
    } catch (err) {
      checks.push({
        name: "config_yaml",
        status: "error",
        detail: `Failed to parse config.yaml: ${(err as Error).message}`,
      });
    }

    // Check state.json
    try {
      const state = await this.getState();
      checks.push({
        name: "state_json",
        status: "ok",
        detail: state.paused
          ? `Capture paused (${state.paused_reason ?? "no reason"})`
          : "Capture active",
      });
    } catch (err) {
      checks.push({
        name: "state_json",
        status: "error",
        detail: `Failed to parse state.json: ${(err as Error).message}`,
      });
    }

    // Check model config readiness
    if (config) {
      const describeRole = (
        role: string,
        cfg: ZhiConfig["models"]["extract"],
      ): string | null => {
        if (!cfg) return null;
        return cfg.provider === "host"
          ? `${role}=host`
          : `${role}=${cfg.provider}/${cfg.model}`;
      };
      const configured = [
        describeRole("extract", config.models.extract),
        describeRole("consolidate", config.models.consolidate),
        describeRole("embed", config.models.embed),
      ].filter((v): v is string => v !== null);
      checks.push({
        name: "models_configured",
        status: configured.length === 3 ? "ok" : "warn",
        detail:
          configured.length === 3
            ? configured.join(", ")
            : `Configured: [${configured.join(", ") || "none"}]; run "zhi setup" to configure models and build vectors`,
      });
    }

    // Validate all structured markdown documents
    const mdPrefixes = ["profile", "working", "wiki"] as const;
    let validCount = 0;
    let humanEditedCount = 0;
    const invalidFiles: string[] = [];

    for (const prefix of mdPrefixes) {
      const files = await this.storage.list(prefix);
      for (const file of files) {
        if (
          !file.path.endsWith(".md") ||
          file.path === "wiki/log.md" ||
          file.path === "wiki/_dashboard.md"
        ) {
          continue;
        }
        const snap = await this.storage.read(file.path);
        if (!snap) continue;
        try {
          const doc = parseMarkdownDocument(snap.content);
          validCount++;
          if (isHumanModified(doc)) {
            humanEditedCount++;
          }
        } catch (err) {
          const msg =
            err instanceof FrontmatterValidationError
              ? err.issues.join(", ")
              : (err as Error).message;
          invalidFiles.push(`${file.path} (${msg})`);
        }
      }
    }

    checks.push({
      name: "markdown_frontmatter",
      status: invalidFiles.length === 0 ? "ok" : "error",
      detail:
        invalidFiles.length === 0
          ? `${validCount} documents valid (${humanEditedCount} human-edited/protected)`
          : `${invalidFiles.length} invalid: ${invalidFiles.join("; ")}`,
    });

    // Check pending conflicts
    const conflicts = await this.storage.list("staging/conflicts");
    checks.push({
      name: "staging_conflicts",
      status: conflicts.length === 0 ? "ok" : "warn",
      detail:
        conflicts.length === 0
          ? "No unresolved conflicts"
          : `${conflicts.length} conflict proposal(s) awaiting review in staging/conflicts/`,
    });

    // Check derived index presence
    const hasIndex = await this.storage.exists("index/zhi.sqlite");
    checks.push({
      name: "derived_index",
      status: hasIndex ? "ok" : "warn",
      detail: hasIndex
        ? "index/zhi.sqlite present"
        : "index/zhi.sqlite not built yet (available in Slice 2 via zhi reindex)",
    });

    const ok = checks.every((c) => c.status !== "error");
    return {
      location: this.storage.location,
      ok,
      checks,
    };
  }
}
