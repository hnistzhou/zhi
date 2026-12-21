export const DOCUMENT_KINDS = [
  "profile",
  "preference",
  "interest",
  "principle",
  "active",
  "daily",
  "task",
  "concept",
  "decision",
  "playbook",
  "index",
  "raw",
] as const;

export const WRITABLE_DOCUMENT_KINDS = [
  "profile",
  "preference",
  "active",
  "daily",
  "task",
  "concept",
  "decision",
  "playbook",
] as const;

export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const DOCUMENT_STATUSES = [
  "candidate",
  "active",
  "superseded",
  "retired",
] as const;

export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export type TokenEncoding = "o200k_base" | "cl100k_base";

export type TaskState = "ongoing" | "completed";

export type ScopeRef = "personal" | `space:${string}` | `session:${string}`;

export interface DocumentFrontmatter {
  id: string;
  uri: string;
  scope: ScopeRef;
  kind: DocumentKind;
  status: DocumentStatus;
  pinned: boolean;
  ttl_days: number | null;
  task_state?: TaskState | null | undefined;
  supersedes: string[];
  superseded_by: string | null;
  sources: string[];
  entities: string[];
  created_at: string;
  updated_at: string;
  last_ai_hash: string | null;
}

export interface ZhiDocument {
  frontmatter: DocumentFrontmatter;
  body: string;
}

export interface RawDocumentFrontmatter {
  id: string;
  uri: string;
  scope: ScopeRef;
  kind: "raw";
  source_channel: string;
  source_ref: string;
  title: string | null;
  content_hash: string;
  attachment: string | null;
  ingested_at: string;
}

export interface RawDocument {
  frontmatter: RawDocumentFrontmatter;
  body: string;
}

export interface ModelEndpointConfig {
  provider: "host" | "openai-compatible" | "anthropic" | "ollama";
  base_url: string;
  model: string;
  api_key_env: string;
  runners?: string[] | undefined;
  harness_runners?: Record<string, string> | undefined;
  allow_cross_provider_fallback?: boolean | undefined;
}

export interface LoopConfig {
  first_turn_prerecall: boolean;
  prerecall_min_score: number;
  prerecall_max_tokens: number;
  preference_auto_promote_count: number;
  candidate_ttl_days: number;
  daily_hour: number;
  weekly_day: number;
  hot_window_days: number;
  cold_retire_days: number;
  index_hot_limit: number;
}

export interface StartupSectionBudgets {
  profile_tokens: number;
  active_tokens: number;
  daily_tokens: number;
  space_index_tokens: number;
  notice_tokens: number;
}

export interface CompactionTriggersConfig {
  profile_warn_tokens?: number | undefined;
  preferences_warn_tokens: number;
  wiki_page_warn_tokens: number;
  wiki_page_warn_updates: number;
}

export interface LifecycleConfig {
  active_auto_retire: boolean;
  active_stale_archive_days: number;
  completed_task_archive_days: number;
  daily_archive_days: number;
  wiki_orphan_archive_days: number;
  compaction_triggers: CompactionTriggersConfig;
}

export interface ZhiConfig {
  schema_version: number;
  models: {
    extract: ModelEndpointConfig | null;
    consolidate: ModelEndpointConfig | null;
    embed: ModelEndpointConfig | null;
  };
  budgets: {
    token_encoding: TokenEncoding;
    startup_inject_tokens: number;
    startup_sections: StartupSectionBudgets;
    search_default_top_k: number;
    search_card_max_refs: number;
    read_default_max_tokens: number;
    read_index_max_tokens: number;
    active_default_ttl_days: number;
  };
  capture: {
    enabled: boolean;
  };
  loop: LoopConfig;
  lifecycle: LifecycleConfig;
  spaces?: string[] | undefined;
}

export interface ZhiState {
  schema_version: number;
  paused: boolean;
  paused_at: string | null;
  paused_reason: string | null;
  last_consolidate_at: string | null;
  last_reindex_at: string | null;
}

export const SCOPE_PATTERN =
  /^(personal|space:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*|session:[A-Za-z0-9._-]+)$/;

export const URI_PATTERN = /^zhi:\/\/[\p{L}\p{N}._/-]+$/u;

export function isValidScope(value: string): value is ScopeRef {
  return SCOPE_PATTERN.test(value);
}

export function isValidUri(value: string): boolean {
  return URI_PATTERN.test(value);
}

export function isDocumentKind(value: string): value is DocumentKind {
  return (DOCUMENT_KINDS as readonly string[]).includes(value);
}

export function isDocumentStatus(value: string): value is DocumentStatus {
  return (DOCUMENT_STATUSES as readonly string[]).includes(value);
}
