import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import {
  type DocumentKind,
  type ScopeRef,
  ZhiStore,
  countTokens,
  isDocumentKind,
  isValidScope,
  parseMarkdownDocument,
  resolveSpaceFromCwd,
} from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import { runStdioMcpServer } from "@zhi/mcp";
import {
  type ConsolidationExtractionPayload,
  applyConsolidation,
  assembleFirstTurnPreRecall,
  assembleStartupContext,
  captureHookEvent,
  compactDocumentWithArchive,
  consolidate,
  createEmbeddingProvider,
  createHarnessLlmResolver,
  filterProfileSectionsForStartup,
  forgetItem,
  generateDashboard,
  getScheduleStatus,
  ingestSource,
  installSchedule,
  lintStore,
  loadProfileCandidates,
  prepareConsolidation,
  readAudit,
  recordAudit,
  rememberItem,
  restoreItem,
  setupStore,
  summarizeProfileDocument,
  uninstallSchedule,
} from "@zhi/pipeline";

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  readStdin?: () => Promise<string>;
}

async function defaultReadStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  readStdin: defaultReadStdin,
};

const HELP_TEXT = `zhi - Local-first personal memory & knowledge engine

Usage:
  zhi <command> [options]

Commands:
  init                      Initialize ~/.zhi (or --home / ZHI_HOME) store
  setup                     Configure models (host LLM + Ollama/BYOK embed) and build vectors
  status                    Show store counts, capture state, and model status
  doctor                    Validate store config, state, frontmatter, and conflicts
  pause [--reason <msg>]    Pause automatic capture
  resume                    Resume automatic capture
  space [dir]               Show resolved logical space scope for a directory
  context [dir]             Assemble budgeted startup context block
  prerecall <query>         Run B-tier high-confidence first-turn pre-recall
  reindex                   Rebuild derived SQLite index (BM25 + vectors + graph)
  search <query>            Hybrid search across memories and wiki
  read <id|uri|path>        Read full document details and graph links
  remember <content>        Persist an explicit memory/insight (--title, --kind, --scope, --section)
  profile [show|add|candidates] Inspect or update open-ended profile/preferences sections (--section, --on-demand)
  ingest <path|url>         Ingest raw text (--text), file, or URL into raw/
  forget <id|uri|path>      Retire (or --hard delete) a memory/wiki document
  consolidate               Process inbox by source harness (--daily|--weekly|--harness|--prepare|--apply)
  schedule <install|status|uninstall> Manage unattended macOS launchd consolidation jobs
  lint                      Check broken wikilinks, provenance, duplicates, TTL, and conflicts
  dashboard                 Refresh and print summary of wiki/_dashboard.md
  audit [--limit N]         Show recent recall and write audit log entries
  hook <event>              Host hook entrypoint (--harness <name> [--cwd <dir>])
  mcp                       Start stdio MCP server
  help                      Show this help

Global Options:
  --home <path>             Override store directory (default: $ZHI_HOME or ~/.zhi)
  --json                    Output machine-readable JSON
  -h, --help                Show help`;

interface ParsedArgs {
  command: string;
  positionals: string[];
  home: string | undefined;
  json: boolean;
  reason: string | undefined;
  scope: string | undefined;
  kind: string | undefined;
  title: string | undefined;
  text: string | undefined;
  harness: string | undefined;
  cwd: string | undefined;
  embedModel: string | undefined;
  ollamaUrl: string | undefined;
  skipReindex: boolean;
  daily: boolean;
  weekly: boolean;
  prepare: boolean;
  apply: boolean;
  dailyHour: number | undefined;
  weeklyDay: number | undefined;
  noLlm: boolean;
  supersedes: string[];
  entities: string[];
  topK: number | undefined;
  limit: number | undefined;
  maxTokens: number | undefined;
  offsetChars: number | undefined;
  section: string | undefined;
  full: boolean;
  includeHistory: boolean;
  includeRaw: boolean;
  hard: boolean;
  pinned: boolean;
  onDemand: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  let command = "";
  const positionals: string[] = [];
  let home: string | undefined;
  let json = false;
  let reason: string | undefined;
  let scope: string | undefined;
  let kind: string | undefined;
  let title: string | undefined;
  let text: string | undefined;
  let harness: string | undefined;
  let cwd: string | undefined;
  let embedModel: string | undefined;
  let ollamaUrl: string | undefined;
  let skipReindex = false;
  let daily = false;
  let weekly = false;
  let prepare = false;
  let apply = false;
  let dailyHour: number | undefined;
  let weeklyDay: number | undefined;
  let noLlm = false;
  const supersedes: string[] = [];
  const entities: string[] = [];
  let topK: number | undefined;
  let limit: number | undefined;
  let maxTokens: number | undefined;
  let offsetChars: number | undefined;
  let section: string | undefined;
  let full = false;
  let includeHistory = false;
  let includeRaw = false;
  let hard = false;
  let pinned = false;
  let onDemand = false;
  let help = false;

  const takeValue = (arg: string, flag: string, i: number): [string | undefined, number] => {
    if (arg === flag) return [argv[i + 1], i + 1];
    if (arg.startsWith(`${flag}=`)) return [arg.slice(flag.length + 1), i];
    return [undefined, i];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--history" || arg === "--include-history") {
      includeHistory = true;
    } else if (arg === "--raw" || arg === "--include-raw") {
      includeRaw = true;
    } else if (arg === "--hard") {
      hard = true;
    } else if (arg === "--pinned") {
      pinned = true;
    } else if (arg === "--on-demand") {
      onDemand = true;
    } else if (arg === "--skip-reindex") {
      skipReindex = true;
    } else if (arg === "--daily") {
      daily = true;
    } else if (arg === "--weekly") {
      weekly = true;
    } else if (arg === "--prepare") {
      prepare = true;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--no-llm") {
      noLlm = true;
    } else if (arg === "--daily-hour" || arg.startsWith("--daily-hour=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--daily-hour", i);
      const n = Number(val);
      if (Number.isInteger(n) && n >= 0 && n <= 23) dailyHour = n;
    } else if (arg === "--weekly-day" || arg.startsWith("--weekly-day=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--weekly-day", i);
      const n = Number(val);
      if (Number.isInteger(n) && n >= 0 && n <= 6) weeklyDay = n;
    } else if (arg === "--embed-model" || arg.startsWith("--embed-model=")) {
      [embedModel, i] = takeValue(arg, "--embed-model", i);
    } else if (arg === "--ollama-url" || arg.startsWith("--ollama-url=")) {
      [ollamaUrl, i] = takeValue(arg, "--ollama-url", i);
    } else if (arg === "--home" || arg.startsWith("--home=")) {
      [home, i] = takeValue(arg, "--home", i);
    } else if (arg === "--reason" || arg.startsWith("--reason=")) {
      [reason, i] = takeValue(arg, "--reason", i);
    } else if (arg === "--scope" || arg.startsWith("--scope=")) {
      [scope, i] = takeValue(arg, "--scope", i);
    } else if (arg === "--kind" || arg.startsWith("--kind=")) {
      [kind, i] = takeValue(arg, "--kind", i);
    } else if (arg === "--title" || arg.startsWith("--title=")) {
      [title, i] = takeValue(arg, "--title", i);
    } else if (arg === "--text" || arg.startsWith("--text=")) {
      [text, i] = takeValue(arg, "--text", i);
    } else if (arg === "--harness" || arg.startsWith("--harness=")) {
      [harness, i] = takeValue(arg, "--harness", i);
    } else if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      [cwd, i] = takeValue(arg, "--cwd", i);
    } else if (arg === "--supersedes" || arg.startsWith("--supersedes=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--supersedes", i);
      if (val) supersedes.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--entities" || arg.startsWith("--entities=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--entities", i);
      if (val) entities.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--top-k" || arg.startsWith("--top-k=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--top-k", i);
      const n = Number(val);
      if (Number.isInteger(n) && n > 0) topK = n;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--limit", i);
      const n = Number(val);
      if (Number.isInteger(n) && n > 0) limit = n;
    } else if (arg === "--max-tokens" || arg.startsWith("--max-tokens=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--max-tokens", i);
      const n = Number(val);
      if (Number.isInteger(n) && n > 0) maxTokens = n;
    } else if (arg === "--offset-chars" || arg.startsWith("--offset-chars=")) {
      let val: string | undefined;
      [val, i] = takeValue(arg, "--offset-chars", i);
      const n = Number(val);
      if (Number.isInteger(n) && n >= 0) offsetChars = n;
    } else if (arg === "--section" || arg.startsWith("--section=")) {
      [section, i] = takeValue(arg, "--section", i);
    } else if (arg === "--full") {
      full = true;
    } else if (!command && !arg.startsWith("-")) {
      command = arg;
    } else {
      positionals.push(arg);
    }
  }

  return {
    command,
    positionals,
    home,
    json,
    reason,
    scope,
    kind,
    title,
    text,
    harness,
    cwd,
    embedModel,
    ollamaUrl,
    skipReindex,
    daily,
    weekly,
    prepare,
    apply,
    dailyHour,
    weeklyDay,
    noLlm,
    supersedes,
    entities,
    topK,
    limit,
    maxTokens,
    offsetChars,
    section,
    full,
    includeHistory,
    includeRaw,
    hard,
    pinned,
    onDemand,
    help,
  };
}

function stripAntigravityUserWrappers(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  const inner = match?.[1] ?? raw;
  return inner
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .trim();
}

/**
 * Read the last completed user turn and final visible assistant response from an Antigravity
 * transcript JSONL file (prefers sibling transcript_full.jsonl if present, reads only the tail
 * 512 KB so hook execution stays under a few milliseconds even on multi-MB transcripts).
 */
async function readAntigravityTranscriptTurn(
  transcriptPath: string,
): Promise<{ userText?: string | undefined; assistantText?: string | undefined }> {
  try {
    const dir = path.dirname(transcriptPath);
    const fullCandidate = path.join(dir, "transcript_full.jsonl");
    const targetPath = existsSync(fullCandidate)
      ? fullCandidate
      : existsSync(transcriptPath)
        ? transcriptPath
        : null;
    if (!targetPath) return {};

    const info = await stat(targetPath);
    if (info.size === 0) return {};

    const maxBytes = 512 * 1024;
    const offset = Math.max(0, info.size - maxBytes);
    const readLen = info.size - offset;
    const fh = await open(targetPath, "r");
    let rawTail = "";
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, offset);
      rawTail = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }

    const lines = rawTail.split("\n");
    if (offset > 0 && lines.length > 0) {
      // Drop potentially truncated first partial line when reading from mid-file
      lines.shift();
    }

    const parsed: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        parsed.push(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // Ignore malformed/incomplete trailing line
      }
    }

    // Find the last USER_INPUT step in the tail
    let lastUserIdx = -1;
    let userText: string | undefined;
    for (let i = parsed.length - 1; i >= 0; i--) {
      const entry = parsed[i]!;
      const type = typeof entry.type === "string" ? entry.type.toUpperCase() : "";
      if (type === "USER_INPUT" && typeof entry.content === "string" && entry.content.trim()) {
        lastUserIdx = i;
        userText = stripAntigravityUserWrappers(entry.content);
        break;
      }
    }

    // Find the last PLANNER_RESPONSE with non-empty visible `content` after that user turn
    // (explicitly ignores `thinking` and intermediate tool-calling steps without `content`)
    let assistantText: string | undefined;
    const searchStart = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
    for (let i = parsed.length - 1; i >= searchStart; i--) {
      const entry = parsed[i]!;
      const type = typeof entry.type === "string" ? entry.type.toUpperCase() : "";
      if (
        type === "PLANNER_RESPONSE" &&
        typeof entry.content === "string" &&
        entry.content.trim()
      ) {
        assistantText = entry.content.trim();
        break;
      }
    }

    return { userText, assistantText };
  } catch {
    return {};
  }
}

function resolveHookSessionId(payload: Record<string, unknown>): string {
  return (
    (typeof payload.conversationId === "string" && payload.conversationId) ||
    (typeof payload.conversation_id === "string" && payload.conversation_id) ||
    (typeof payload.session_id === "string" && payload.session_id) ||
    (typeof payload.sessionId === "string" && payload.sessionId) ||
    "default"
  );
}

function extractHookText(payload: Record<string, unknown>): {
  text: string;
  role: "user" | "assistant" | "tool" | "system";
  toolName?: string | undefined;
  sessionId: string;
} {
  const sessionId = resolveHookSessionId(payload);

  if (typeof payload.prompt === "string" && payload.prompt.trim()) {
    return { text: payload.prompt, role: "user", sessionId };
  }
  if (typeof payload.lastUserInput === "string" && payload.lastUserInput.trim()) {
    return { text: stripAntigravityUserWrappers(payload.lastUserInput), role: "user", sessionId };
  }
  if (typeof payload.last_assistant_message === "string" && payload.last_assistant_message.trim()) {
    return { text: payload.last_assistant_message, role: "assistant", sessionId };
  }
  if (typeof payload.response === "string" && payload.response.trim()) {
    return { text: payload.response, role: "assistant", sessionId };
  }
  if (typeof payload.tool_name === "string") {
    const out =
      typeof payload.tool_response === "string"
        ? payload.tool_response
        : JSON.stringify(payload.tool_response ?? payload.tool_input ?? "");
    return {
      text: `[${payload.tool_name}] ${out}`,
      role: "tool",
      toolName: payload.tool_name,
      sessionId,
    };
  }
  if (typeof payload.text === "string" && payload.text.trim()) {
    return { text: payload.text, role: "system", sessionId };
  }
  return { text: "", role: "system", sessionId };
}

export async function runCli(
  argv: string[],
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  const args = parseArgs(argv);

  if (args.help || !args.command || args.command === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const store = ZhiStore.openLocal(args.home);

  try {
    switch (args.command) {
      case "init": {
        const result = await store.init();
        if (args.json) {
          io.stdout(JSON.stringify(result, null, 2));
        } else {
          io.stdout(`Initialized zhi store at ${result.location}`);
          if (result.created.length > 0) {
            io.stdout(`Created (${result.created.length}): ${result.created.join(", ")}`);
          }
          if (result.existing.length > 0) {
            io.stdout(`Preserved existing (${result.existing.length}): ${result.existing.join(", ")}`);
          }
        }
        return 0;
      }

      case "status": {
        const status = await store.getStatus();
        if (args.json) {
          io.stdout(JSON.stringify(status, null, 2));
        } else {
          io.stdout(`Store:      ${status.location} (${status.backend})`);
          io.stdout(`Status:     ${status.initialized ? "initialized" : "not initialized"}`);
          io.stdout(
            `Capture:    ${status.paused ? `paused${status.pausedReason ? ` (${status.pausedReason})` : ""}` : "active"}`,
          );
          io.stdout(
            `Counts:     raw=${status.counts.raw}, profile=${status.counts.profile}, daily=${status.counts.daily}, tasks=${status.counts.tasks}, wiki=${status.counts.wiki}`,
          );
          io.stdout(
            `Staging:    inbox=${status.counts.inbox}, conflicts=${status.counts.conflicts}`,
          );
          io.stdout(`Index:      ${status.indexPresent ? "present" : "absent"}`);
          io.stdout(
            `Models:     extract=${status.modelsConfigured.extract ? "set" : "unset"}, consolidate=${status.modelsConfigured.consolidate ? "set" : "unset"}, embed=${status.modelsConfigured.embed ? "set" : "unset"}`,
          );
        }
        return 0;
      }

      case "setup": {
        const idx = ZhiIndex.openForStore(store);
        try {
          const report = await setupStore(store, idx, {
            embedModel: args.embedModel,
            ollamaUrl: args.ollamaUrl,
            skipReindex: args.skipReindex,
          });
          if (args.json) {
            io.stdout(JSON.stringify(report, null, 2));
          } else {
            io.stdout(`Setup complete for ${report.location}`);
            io.stdout(
              `  extract:     ${report.config.models.extract?.provider ?? "unset"}${report.config.models.extract?.provider === "host" ? "" : `/${report.config.models.extract?.model ?? ""}`}`,
            );
            io.stdout(
              `  consolidate: ${report.config.models.consolidate?.provider ?? "unset"}${report.config.models.consolidate?.provider === "host" ? "" : `/${report.config.models.consolidate?.model ?? ""}`}`,
            );
            io.stdout(
              `  embed:       ${report.config.models.embed ? `${report.config.models.embed.provider}/${report.config.models.embed.model} (${report.embeddingDimensions ?? "?"}d)` : "unset (Ollama unreachable or no embed model pulled)"}`,
            );
            if (report.reindex) {
              io.stdout(
                `  reindex:     ${report.reindex.indexedDocuments} docs, ${report.reindex.indexedChunks} chunks, ${report.reindex.indexedEmbeddings} embeddings (${report.reindex.durationMs}ms)`,
              );
            }
          }
          return report.doctor.ok ? 0 : 1;
        } finally {
          idx.close();
        }
      }

      case "doctor": {
        const report = await store.doctor();
        if (await store.storage.exists("index/zhi.sqlite")) {
          const idx = ZhiIndex.openForStore(store);
          try {
            const st = idx.stats();
            const derivedCheck = report.checks.find(
              (c) => c.name === "derived_index",
            );
            if (derivedCheck) {
              derivedCheck.detail = `index/zhi.sqlite ready (docs=${st.documents}, chunks=${st.chunks}, embeddings=${st.embeddings}, relations=${st.relations})`;
              if (st.documents > 0 && st.embeddings === 0) {
                derivedCheck.status = "warn";
                derivedCheck.detail += '; run "zhi setup" or "zhi reindex" to build vectors';
              }
            }
          } finally {
            idx.close();
          }
        }
        if (args.json) {
          io.stdout(JSON.stringify(report, null, 2));
        } else {
          io.stdout(`Doctor report for ${report.location}:`);
          for (const check of report.checks) {
            const badge =
              check.status === "ok"
                ? "[OK]"
                : check.status === "warn"
                  ? "[WARN]"
                  : "[ERR]";
            io.stdout(`  ${badge} ${check.name}: ${check.detail}`);
          }
        }
        return report.ok ? 0 : 1;
      }

      case "pause": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const state = await store.pause(args.reason);
        if (args.json) {
          io.stdout(JSON.stringify(state, null, 2));
        } else {
          io.stdout(
            `Capture paused${state.paused_reason ? ` (${state.paused_reason})` : ""}.`,
          );
        }
        return 0;
      }

      case "resume": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const state = await store.resume();
        if (args.json) {
          io.stdout(JSON.stringify(state, null, 2));
        } else {
          io.stdout("Capture resumed.");
        }
        return 0;
      }

      case "space": {
        const targetDir = args.positionals[0] ?? args.cwd ?? process.cwd();
        const scope = resolveSpaceFromCwd(targetDir);
        if (args.json) {
          io.stdout(JSON.stringify({ cwd: targetDir, scope }, null, 2));
        } else {
          io.stdout(scope);
        }
        return 0;
      }

      case "context": {
        if (!(await store.isInitialized())) {
          if (args.json) {
            io.stdout(JSON.stringify({ text: "", estimatedTokens: 0, includedPaths: [] }));
          }
          return 0;
        }
        const targetDir = args.positionals[0] ?? args.cwd ?? process.cwd();
        const currentSpace =
          args.scope && isValidScope(args.scope)
            ? args.scope
            : resolveSpaceFromCwd(targetDir);
        const ctx = await assembleStartupContext(store, {
          currentSpace,
          harness: args.harness,
          maxTokens: args.maxTokens,
        });
        if (args.json) {
          io.stdout(JSON.stringify(ctx, null, 2));
        } else if (ctx.text) {
          io.stdout(ctx.text);
        }
        return 0;
      }

      case "prerecall": {
        if (!(await store.isInitialized())) return 0;
        const query = args.positionals.join(" ").trim();
        if (!query) return 0;
        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          if (idx.stats().documents === 0) return 0;
          const res = await assembleFirstTurnPreRecall(
            store,
            idx,
            {
              query,
              currentSpace: resolveSpaceFromCwd(args.cwd ?? process.cwd()),
              maxTokens: args.maxTokens,
              topK: args.topK,
            },
            embedder,
          );
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else if (res.text) {
            io.stdout(res.text);
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "reindex": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          const report = await idx.reindex(store, embedder);
          if (args.json) {
            io.stdout(JSON.stringify(report, null, 2));
          } else {
            io.stdout(
              `Reindexed ${report.indexedDocuments} docs (${report.indexedChunks} chunks, ${report.indexedEmbeddings} embeddings, ${report.indexedRelations} relations) in ${report.durationMs}ms.`,
            );
            if (report.skippedFiles.length > 0) {
              io.stdout(`Skipped (${report.skippedFiles.length}): ${report.skippedFiles.join(", ")}`);
            }
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "search": {
        const query = args.positionals.join(" ").trim();
        if (!query) {
          io.stderr('Usage: zhi search <query> [--scope ...] [--kind ...] [--top-k N] [--history]');
          return 1;
        }
        let scopeFilter: ScopeRef | undefined;
        if (args.scope) {
          if (!isValidScope(args.scope)) {
            io.stderr(`Invalid scope: ${args.scope}`);
            return 1;
          }
          scopeFilter = args.scope;
        }
        let kindFilter: DocumentKind | undefined;
        if (args.kind) {
          if (!isDocumentKind(args.kind)) {
            io.stderr(`Invalid kind: ${args.kind}`);
            return 1;
          }
          kindFilter = args.kind;
        }

        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          if (idx.stats().documents === 0 && (await store.isInitialized())) {
            await idx.reindex(store, embedder);
          }
          const result = await idx.search(
            {
              query,
              scope: scopeFilter,
              currentSpace: resolveSpaceFromCwd(args.cwd ?? process.cwd()),
              kind: kindFilter,
              topK: args.topK ?? cfg.budgets.search_default_top_k,
              maxCardRefs: cfg.budgets.search_card_max_refs,
              includeHistory: args.includeHistory,
              includeRaw: args.includeRaw,
              hotWindowDays: cfg.loop.hot_window_days,
            },
            embedder,
          );

          await recordAudit(store, {
            action: "search",
            harness: args.harness ?? "cli",
            summary: `query="${query.slice(0, 80)}" hits=${result.hits.length}`,
            refs: result.hits.map((h) => h.id),
          });

          if (args.json) {
            io.stdout(JSON.stringify(result));
          } else {
            io.stdout(result.notice);
            if (result.hits.length === 0) {
              io.stdout("No matching memories or knowledge found.");
            } else {
              for (let i = 0; i < result.hits.length; i++) {
                const h = result.hits[i]!;
                io.stdout(
                  `${i + 1}. [${h.kind}/${h.status}] ${h.title} (${h.uri}) via=${h.matchedVia.join("+")}`,
                );
                if (h.snippet) io.stdout(`   ${h.snippet}`);
                io.stdout(`   id=${h.id} scope=${h.scope} updated=${h.updatedAt}`);
              }
            }
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "read": {
        const target = args.positionals[0]?.trim();
        if (!target) {
          io.stderr("Usage: zhi read <id|uri|path> [--section <heading>] [--offset-chars N] [--max-tokens N] [--full]");
          return 1;
        }
        const cfg = await store.getConfig();
        const idx = ZhiIndex.openForStore(store);
        try {
          if (idx.stats().documents === 0 && (await store.isInitialized())) {
            await idx.reindex(store);
          }
          const doc = idx.readDocument(target, {
            maxTokens: args.full
              ? undefined
              : (args.maxTokens ?? cfg.budgets.read_default_max_tokens),
            indexMaxTokens:
              args.full || args.maxTokens !== undefined
                ? undefined
                : cfg.budgets.read_index_max_tokens,
            offsetChars: args.offsetChars,
            section: args.section,
            encoding: cfg.budgets.token_encoding,
          });
          if (!doc) {
            io.stderr(`Document not found: ${target}`);
            return 1;
          }
          await recordAudit(store, {
            action: "read",
            harness: args.harness ?? "cli",
            summary: `read ${doc.path}${doc.truncated ? ` (truncated ${doc.returnedTokens}/${doc.totalTokens}t)` : ""}`,
            refs: [doc.id],
          });
          if (args.json) {
            io.stdout(JSON.stringify(doc));
          } else {
            io.stdout(`# ${doc.title}`);
            io.stdout(`id=${doc.id} uri=${doc.uri} scope=${doc.scope} kind=${doc.kind} status=${doc.status}`);
            if (doc.sources.length > 0) io.stdout(`sources=${doc.sources.join(", ")}`);
            if (doc.outgoingLinks.length > 0) io.stdout(`links=${doc.outgoingLinks.join(", ")}`);
            io.stdout("");
            io.stdout(doc.body);
            if (doc.truncationNotice) {
              io.stdout("");
              io.stdout(`[zhi read] ${doc.truncationNotice}`);
              if (doc.outline.length > 0) {
                io.stdout("Outline:");
                for (const o of doc.outline) {
                  io.stdout(`  ${"#".repeat(o.level)} ${o.heading} (offset=${o.offsetChars}, ~${o.tokens}t)`);
                }
              }
            }
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "remember": {
        if (!(await store.isInitialized())) await store.init();
        const content = (args.text ?? args.positionals.join(" ")).trim();
        if (!content) {
          io.stderr("Usage: zhi remember [--title <t>] [--kind decision|playbook|concept|preference|active] <content>");
          return 1;
        }
        const kindRaw = args.kind ?? "concept";
        if (!isDocumentKind(kindRaw) || kindRaw === "raw" || kindRaw === "index") {
          io.stderr(`Invalid writable kind: ${kindRaw}`);
          return 1;
        }
        const scope: ScopeRef =
          args.scope && isValidScope(args.scope)
            ? args.scope
            : kindRaw === "profile" ||
                kindRaw === "preference" ||
                kindRaw === "interest" ||
                kindRaw === "principle"
              ? "personal"
              : resolveSpaceFromCwd(args.cwd ?? process.cwd());
        const title = args.title?.trim() || content.slice(0, 60);

        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          const res = await rememberItem(
            store,
            idx,
            {
              title,
              content,
              kind: kindRaw,
              scope,
              section: args.section,
              onDemand: args.onDemand,
              entities: args.entities,
              supersedes: args.supersedes,
              pinned: args.pinned,
              author: "human",
            },
            { embedder },
          );
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else {
            io.stdout(`Remembered (${res.outcome}): ${res.path} [id=${res.id}, raw=${res.rawId}]`);
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "profile": {
        if (!(await store.isInitialized())) await store.init();
        const sub = args.positionals[0] ?? "show";
        const cfg = await store.getConfig();
        const encoding = cfg.budgets.token_encoding ?? "o200k_base";

        if (sub === "add") {
          const content = (args.text ?? args.positionals.slice(1).join(" ")).trim();
          if (!content) {
            io.stderr(
              "Usage: zhi profile add [--kind profile|preference] [--section <H2>] [--on-demand] [--title <t>] <content>",
            );
            return 1;
          }
          const kindRaw = args.kind ?? "preference";
          if (
            kindRaw !== "profile" &&
            kindRaw !== "preference" &&
            kindRaw !== "interest" &&
            kindRaw !== "principle"
          ) {
            io.stderr(`Invalid profile kind: ${kindRaw} (use profile or preference)`);
            return 1;
          }
          const title = args.title?.trim() || content.slice(0, 60);
          const embedder = cfg.models.embed
            ? createEmbeddingProvider(cfg.models.embed)
            : undefined;
          const idx = ZhiIndex.openForStore(store);
          try {
            const res = await rememberItem(
              store,
              idx,
              {
                title,
                content,
                kind: kindRaw,
                scope: "personal",
                section: args.section,
                onDemand: args.onDemand,
                entities: args.entities,
                author: "human",
              },
              { embedder },
            );
            if (args.json) {
              io.stdout(JSON.stringify(res, null, 2));
            } else {
              io.stdout(
                `Updated ${res.path}${args.section ? ` [## ${args.section}${args.onDemand ? "（on-demand）" : ""}]` : ""} (raw:${res.rawId})`,
              );
            }
            return 0;
          } finally {
            idx.close();
          }
        }

        if (sub === "candidates") {
          const candidates = await loadProfileCandidates(store);
          if (args.json) {
            io.stdout(JSON.stringify({ candidates }, null, 2));
          } else if (candidates.length === 0) {
            io.stdout("No pending profile/preference candidates.");
          } else {
            io.stdout(`Pending profile/preference candidates (${candidates.length}):`);
            for (const c of candidates) {
              io.stdout(
                `  - [${c.kind}] ${c.title} (count=${c.evidence_count}): ${c.statement}`,
              );
            }
          }
          return 0;
        }

        const [profileSnap, prefSnap, candidates] = await Promise.all([
          store.storage.read("profile/profile.md"),
          store.storage.read("profile/preferences.md"),
          loadProfileCandidates(store),
        ]);

        const describe = (logicalPath: string, content: string | undefined) => {
          if (!content) {
            return {
              path: logicalPath,
              totalTokens: 0,
              startupTokens: 0,
              sections: [] as ReturnType<typeof summarizeProfileDocument>,
            };
          }
          const body = parseMarkdownDocument(content).body;
          const startupBody = filterProfileSectionsForStartup(body);
          return {
            path: logicalPath,
            totalTokens: countTokens(body, encoding),
            startupTokens: countTokens(startupBody, encoding),
            sections: summarizeProfileDocument(body),
          };
        };

        const profileInfo = describe("profile/profile.md", profileSnap?.content);
        const prefInfo = describe("profile/preferences.md", prefSnap?.content);

        if (args.json) {
          io.stdout(
            JSON.stringify(
              {
                encoding,
                startupBudgetTokens: cfg.budgets.startup_sections.profile_tokens,
                files: [profileInfo, prefInfo],
                pendingCandidates: candidates.length,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(
            `Profile & Preferences (open-ended H2 sections; budget=${cfg.budgets.startup_sections.profile_tokens} ${encoding} tokens)`,
          );
          for (const info of [profileInfo, prefInfo]) {
            io.stdout(
              `\n${info.path} (startup=${info.startupTokens}t / total=${info.totalTokens}t):`,
            );
            if (info.sections.length === 0) {
              io.stdout("  (no H2 sections yet — add any sections freely)");
            }
            for (const sec of info.sections) {
              const badge =
                sec.visibility === "startup"
                  ? "[startup]"
                  : sec.visibility === "on-demand"
                    ? "[on-demand]"
                    : "[empty, 0t]";
              io.stdout(`  ## ${sec.heading} ${badge} (${sec.entryCount} entries)`);
              if (args.full && sec.entries.length > 0) {
                for (const e of sec.entries) {
                  io.stdout(`    ${e}`);
                }
              }
            }
          }
          io.stdout(
            `\nPending candidates: ${candidates.length} (run "zhi profile candidates" to inspect; "zhi profile --full" to show all entries)`,
          );
        }
        return 0;
      }

      case "ingest": {
        if (!(await store.isInitialized())) await store.init();
        const scope: ScopeRef =
          args.scope && isValidScope(args.scope)
            ? args.scope
            : resolveSpaceFromCwd(args.cwd ?? process.cwd());
        const target = args.positionals[0]?.trim();
        const isUrl = Boolean(target && /^https?:\/\//i.test(target));
        const input = args.text
          ? { kind: "text" as const, content: args.text, title: args.title, scope }
          : isUrl
            ? { kind: "url" as const, url: target, title: args.title, scope }
            : target
              ? { kind: "file" as const, filePath: target, title: args.title, scope }
              : null;

        if (!input) {
          io.stderr("Usage: zhi ingest <file-path|url> OR zhi ingest --text <content>");
          return 1;
        }

        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          const res = await ingestSource(store, idx, input, { embedder });
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else {
            io.stdout(
              `${res.deduplicated ? "Already ingested" : "Ingested"}: ${res.rawPath} (raw:${res.rawId})`,
            );
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "forget": {
        const target = args.positionals[0]?.trim();
        if (!target) {
          io.stderr("Usage: zhi forget <id|uri|path> [--hard]");
          return 1;
        }
        const idx = ZhiIndex.openForStore(store);
        try {
          const res = await forgetItem(store, idx, target, { hard: args.hard });
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else if (res.found) {
            io.stdout(`${res.mode === "deleted" ? "Deleted" : "Retired"}: ${res.path}`);
          } else {
            io.stderr(`Not found: ${target}`);
          }
          return res.found ? 0 : 1;
        } finally {
          idx.close();
        }
      }

      case "restore": {
        const target = args.positionals[0]?.trim();
        if (!target) {
          io.stderr("Usage: zhi restore <id|uri|path>");
          return 1;
        }
        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          const res = await restoreItem(store, idx, target, { embedder });
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else if (res.found) {
            io.stdout(
              res.restored
                ? `Restored: ${res.path} (${res.previousStatus} -> active)`
                : `Already active: ${res.path}`,
            );
          } else {
            io.stderr(`Not found: ${target}`);
          }
          return res.found ? 0 : 1;
        } finally {
          idx.close();
        }
      }

      case "compact": {
        const target = args.positionals[0]?.trim();
        const compactedBody =
          args.text?.trim() || (io.readStdin ? (await io.readStdin()).trim() : "");
        if (!target || !compactedBody) {
          io.stderr("Usage: zhi compact <id|uri|path> --text <compacted-markdown>");
          return 1;
        }
        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          const res = await compactDocumentWithArchive(
            store,
            idx,
            target,
            compactedBody,
            { author: "human", embedder },
          );
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else if (res.found) {
            io.stdout(
              `Compacted ${res.path}: ${res.previousTokens} -> ${res.compactedTokens} tokens (original archived at raw:${res.archiveRawId})`,
            );
          } else {
            io.stderr(`Not found: ${target}`);
          }
          return res.found ? 0 : 1;
        } finally {
          idx.close();
        }
      }

      case "consolidate": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const cfg = await store.getConfig();
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          if (args.prepare) {
            const targetHarness = args.harness ?? "antigravity";
            const bundle = await prepareConsolidation(store, idx, {
              harness: targetHarness,
              embedder,
            });
            if (args.json) {
              io.stdout(JSON.stringify(bundle, null, 2));
            } else if (bundle.inboxFiles.length === 0) {
              io.stdout(`No pending inbox files for harness "${targetHarness}".`);
            } else {
              io.stdout(
                `Prepared ${bundle.inboxFiles.length} inbox file(s) (${bundle.rawIds.length} raw source(s)) for harness "${targetHarness}".`,
              );
            }
            return 0;
          }

          if (args.apply) {
            const targetHarness = args.harness ?? "antigravity";
            const rawInput =
              args.text?.trim() ||
              (io.readStdin ? (await io.readStdin()).trim() : "");
            if (!rawInput) {
              io.stderr(
                'Usage: echo \'{"daily_summary":"...","items":[...]}\' | zhi consolidate --apply --harness <name>',
              );
              return 1;
            }
            const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(rawInput);
            const jsonText = fenced?.[1]?.trim() ?? rawInput;
            const payload = JSON.parse(jsonText) as ConsolidationExtractionPayload;
            const report = await applyConsolidation(store, idx, payload, {
              harness: targetHarness,
              embedder,
            });
            if (args.json) {
              io.stdout(JSON.stringify(report, null, 2));
            } else {
              io.stdout(
                `Applied (${targetHarness}) ${report.processedInboxFiles} inbox file(s): written=${report.writtenPaths.length}, promoted=${report.autoPromotedPreferences.length}, conflicts=${report.conflictPaths.length}, rejected=${report.rejectedUnprovenanced}.`,
              );
            }
            return 0;
          }

          const llmCfg = cfg.models.consolidate ?? cfg.models.extract;
          const llmResolver = args.noLlm
            ? undefined
            : createHarnessLlmResolver(llmCfg);
          const mode = args.weekly ? "weekly" : args.daily ? "daily" : "default";
          const report = await consolidate(store, idx, {
            mode,
            harness: args.harness,
            llmResolver,
            embedder,
          });
          if (args.json) {
            io.stdout(JSON.stringify(report, null, 2));
          } else {
            const deferredStr = Object.entries(report.deferredHarnesses)
              .map(([h, n]) => `${h}:${n}`)
              .join(", ");
            const failedStr = Object.entries(report.failedHarnesses)
              .map(([h, msg]) => `${h}(${msg.slice(0, 80)})`)
              .join("; ");
            const suffix = [
              deferredStr ? `deferred=[${deferredStr}]` : "",
              failedStr ? `failed=[${failedStr}]` : "",
            ]
              .filter(Boolean)
              .join(" ");
            io.stdout(
              `Consolidated (${report.mode}) ${report.processedInboxFiles} inbox file(s): archived=${report.archivedRawIds.length}, written=${report.writtenPaths.length}, promoted=${report.autoPromotedPreferences.length}, conflicts=${report.conflictPaths.length}, retired=${report.retiredExpired.length}.${suffix ? ` ${suffix}` : ""}`,
            );
          }
          // Return non-zero only if every requested bucket failed with zero progress
          const failedCount = Object.keys(report.failedHarnesses).length;
          return failedCount > 0 && report.processedInboxFiles === 0 && Object.keys(report.deferredHarnesses).length === 0
            ? 1
            : 0;
        } finally {
          idx.close();
        }
      }

      case "schedule": {
        const sub = args.positionals[0] ?? "status";
        const cfg = await store.getConfig();
        const repoRoot =
          process.env.ZHI_REPO_ROOT ??
          path.resolve(import.meta.dir, "../../..");

        if (sub === "install") {
          const res = await installSchedule({
            homeDir: store.storage.location,
            repoRoot,
            dailyHour: args.dailyHour ?? cfg.loop.daily_hour,
            weeklyDay: args.weeklyDay ?? cfg.loop.weekly_day,
          });
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else {
            io.stdout(`Installed launchd schedules (${res.loaded ? "loaded" : "written"}):`);
            io.stdout(`  daily:  ${res.dailySchedule} -> ${res.dailyPlist}`);
            io.stdout(`  weekly: ${res.weeklySchedule} -> ${res.weeklyPlist}`);
          }
          return 0;
        }

        if (sub === "uninstall") {
          const res = await uninstallSchedule();
          if (args.json) {
            io.stdout(JSON.stringify(res, null, 2));
          } else {
            io.stdout(
              res.removed.length > 0
                ? `Uninstalled schedules: ${res.removed.join(", ")}`
                : "No zhi launchd schedules were installed.",
            );
          }
          return 0;
        }

        const st = await getScheduleStatus();
        if (args.json) {
          io.stdout(JSON.stringify(st, null, 2));
        } else {
          io.stdout(`Daily schedule:  ${st.dailyInstalled ? "installed" : "not installed"} (${st.dailyPlist})`);
          io.stdout(`Weekly schedule: ${st.weeklyInstalled ? "installed" : "not installed"} (${st.weeklyPlist})`);
          if (st.launchdJobs.length > 0) {
            io.stdout(`Active launchd jobs:\n  ${st.launchdJobs.join("\n  ")}`);
          }
        }
        return 0;
      }

      case "lint": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const idx = ZhiIndex.openForStore(store);
        try {
          const report = await lintStore(store, new Date(), idx);
          await generateDashboard(store, idx);
          if (args.json) {
            io.stdout(JSON.stringify(report, null, 2));
          } else if (report.issues.length === 0) {
            io.stdout("Lint passed: 0 issues.");
          } else {
            for (const issue of report.issues) {
              io.stdout(`[${issue.severity.toUpperCase()}] ${issue.code} (${issue.path}): ${issue.detail}`);
            }
          }
          return report.ok ? 0 : 1;
        } finally {
          idx.close();
        }
      }

      case "dashboard": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const idx = ZhiIndex.openForStore(store);
        try {
          const report = await generateDashboard(store, idx);
          if (args.json) {
            const snap = await store.storage.read(report.path);
            io.stdout(JSON.stringify({ report, markdown: snap?.content ?? "" }, null, 2));
          } else {
            io.stdout(
              `Dashboard refreshed: ${report.path} (conflicts=${report.conflictsCount}, duplicates=${report.duplicatePairsCount}, recent7d=${report.recentCount}, topRecalled=${report.topRecalledCount}, upcomingRetire=${report.upcomingRetireCount})`,
            );
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "audit": {
        const entries = await readAudit(store, args.limit ?? 20);
        if (args.json) {
          io.stdout(JSON.stringify(entries, null, 2));
        } else if (entries.length === 0) {
          io.stdout("No audit entries recorded yet.");
        } else {
          for (const e of entries) {
            io.stdout(`${e.timestamp} [${e.action}${e.harness ? `/${e.harness}` : ""}] ${e.summary}`);
          }
        }
        return 0;
      }

      case "hook": {
        // Constitution Rule 8: always fail-open (exit 0) so hooks never crash or block host agents
        try {
          const eventName = args.positionals[0] ?? "unknown";
          const harness = args.harness ?? "generic";
          const stdinText = io.readStdin ? await io.readStdin() : "";
          let payload: Record<string, unknown> = {};
          if (stdinText.trim()) {
            try {
              payload = JSON.parse(stdinText) as Record<string, unknown>;
            } catch {
              payload = { text: stdinText };
            }
          }

          const firstWorkspacePath =
            Array.isArray(payload.workspacePaths) &&
            typeof payload.workspacePaths[0] === "string"
              ? payload.workspacePaths[0]
              : undefined;
          const effectiveCwd =
            args.cwd ??
            (typeof payload.cwd === "string" ? payload.cwd : undefined) ??
            firstWorkspacePath ??
            process.cwd();
          const scope = resolveSpaceFromCwd(effectiveCwd);

          const lower = eventName.toLowerCase();
          const isAntigravity = harness.trim().toLowerCase() === "antigravity";

          const claimSessionMarker = async (
            markerPath: string,
            sessionKey: string,
            ttlMs: number = 24 * 60 * 60 * 1000,
          ): Promise<boolean> => {
            const nowMs = Date.now();
            const cutoffMs = nowMs - ttlMs;
            let records: Record<string, number> = {};
            try {
              const snap = await store.storage.read(markerPath);
              if (snap) {
                const parsed = JSON.parse(snap.content) as Record<string, number>;
                for (const [k, ts] of Object.entries(parsed)) {
                  if (typeof ts === "number" && ts >= cutoffMs) {
                    records[k] = ts;
                  }
                }
              }
            } catch {
              records = {};
            }
            if (records[sessionKey]) return false;
            records[sessionKey] = nowMs;
            try {
              await store.storage.write(markerPath, `${JSON.stringify(records)}\n`);
            } catch {
              // Fail-open
            }
            return true;
          };

          const runOptionalPreRecall = async (
            promptText: string,
            sessionId: string,
          ): Promise<string> => {
            const trimmed = promptText.trim();
            if (!trimmed || trimmed.startsWith("/zhi") || trimmed.startsWith("$zhi:")) {
              return "";
            }
            const cfg = await store.getConfig();
            if (!cfg.loop.first_turn_prerecall) return "";
            const claimed = await claimSessionMarker(
              "staging/prerecall-sessions.json",
              `${harness}:${sessionId}`,
            );
            if (!claimed) return "";
            const embedder = cfg.models.embed
              ? createEmbeddingProvider(cfg.models.embed)
              : undefined;
            const idx = ZhiIndex.openForStore(store);
            try {
              if (idx.stats().documents === 0) return "";
              const res = await assembleFirstTurnPreRecall(
                store,
                idx,
                {
                  query: trimmed.slice(0, 400),
                  currentSpace: scope,
                },
                embedder,
              );
              return res.text;
            } finally {
              idx.close();
            }
          };

          const emitInjectedContext = (combined: string) => {
            if (!combined) {
              if (args.json && isAntigravity) io.stdout("{}");
              return;
            }
            if (!args.json) {
              io.stdout(combined);
              return;
            }
            if (isAntigravity) {
              // Antigravity strict protojson schema: SessionStart / PreInvocation require injectSteps
              io.stdout(
                JSON.stringify({
                  injectSteps: [
                    {
                      systemMessage: {
                        systemMessage: combined,
                      },
                    },
                  ],
                }),
              );
            } else {
              io.stdout(
                JSON.stringify({
                  hookSpecificOutput: {
                    hookEventName: eventName,
                    additionalContext: combined,
                  },
                }),
              );
            }
          };

          if (lower === "session-start" || lower === "preinvocation" || lower === "sessionstart") {
            // Antigravity PreInvocation fires before EVERY model call in a tool-use loop;
            // gate strictly on invocationNum === 0 (or omitted) to avoid repeated injection/latency.
            if (
              isAntigravity &&
              lower === "preinvocation" &&
              typeof payload.invocationNum === "number" &&
              payload.invocationNum > 0
            ) {
              if (args.json) io.stdout("{}");
              return 0;
            }

            if (await store.isInitialized()) {
              const state = await store.getState();
              if (!state.paused) {
                const sid = resolveHookSessionId(payload);
                const chunks: string[] = [];

                // Avoid injecting A-tier startup context twice when both SessionStart and PreInvocation(0) run
                const shouldInjectStartup =
                  !isAntigravity ||
                  sid === "default" ||
                  (await claimSessionMarker(
                    "staging/startup-sessions.json",
                    `${harness}:${sid}`,
                    12 * 60 * 60 * 1000,
                  ));

                if (shouldInjectStartup) {
                  const ctx = await assembleStartupContext(store, {
                    currentSpace: scope,
                    harness,
                    maxTokens: args.maxTokens,
                  });
                  if (ctx.text) chunks.push(ctx.text);
                }

                // If host provides the opening prompt (Antigravity lastUserInput / prompt), attach B-tier pre-recall once
                const rawOpeningPrompt =
                  typeof payload.lastUserInput === "string"
                    ? stripAntigravityUserWrappers(payload.lastUserInput)
                    : typeof payload.prompt === "string"
                      ? payload.prompt
                      : typeof payload.userPrompt === "string"
                        ? payload.userPrompt
                        : "";
                if (rawOpeningPrompt.trim()) {
                  const preText = await runOptionalPreRecall(rawOpeningPrompt, sid).catch(() => "");
                  if (preText) chunks.push(preText);
                }

                emitInjectedContext(chunks.join("\n\n").trim());
                return 0;
              }
            }
            if (args.json && isAntigravity) io.stdout("{}");
            return 0;
          }

          if (isAntigravity && lower === "stop") {
            const sessionId = resolveHookSessionId(payload);
            const transcriptPath =
              typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
            const transcriptTurn = transcriptPath
              ? await readAntigravityTranscriptTurn(transcriptPath)
              : {};

            const userText =
              (typeof payload.lastUserInput === "string" && payload.lastUserInput.trim()
                ? stripAntigravityUserWrappers(payload.lastUserInput)
                : undefined) ??
              (typeof payload.prompt === "string" && payload.prompt.trim()
                ? payload.prompt.trim()
                : undefined) ??
              transcriptTurn.userText;

            const assistantText =
              (typeof payload.last_assistant_message === "string" &&
              payload.last_assistant_message.trim()
                ? payload.last_assistant_message.trim()
                : undefined) ??
              (typeof payload.response === "string" && payload.response.trim()
                ? payload.response.trim()
                : undefined) ??
              transcriptTurn.assistantText;

            if (userText) {
              await captureHookEvent(store, {
                harness,
                event: eventName,
                sessionId,
                scope,
                role: "user",
                text: userText,
              });
            }
            if (assistantText) {
              await captureHookEvent(store, {
                harness,
                event: eventName,
                sessionId,
                scope,
                role: "assistant",
                text: assistantText,
              });
            }
            // Antigravity Stop strict protojson schema requires `decision` (anything other than "continue" allows stop)
            if (args.json) {
              io.stdout(JSON.stringify({ decision: "allow" }));
            }
            return 0;
          }

          const extracted = extractHookText(payload);
          if (extracted.text) {
            await captureHookEvent(store, {
              harness,
              event: eventName,
              sessionId: extracted.sessionId,
              scope,
              role: extracted.role,
              toolName: extracted.toolName,
              text: extracted.text,
            });
          }

          // B-tier silent first-turn pre-recall on UserPromptSubmit (Codex & compatible hosts)
          if (
            (lower === "userpromptsubmit" || lower === "user-prompt-submit") &&
            extracted.text &&
            (await store.isInitialized())
          ) {
            const state = await store.getState();
            if (!state.paused) {
              const preText = await runOptionalPreRecall(
                extracted.text,
                extracted.sessionId,
              ).catch(() => "");
              if (preText) {
                emitInjectedContext(preText);
              }
            }
          }
          return 0;
        } catch {
          return 0;
        }
      }

      case "mcp": {
        await runStdioMcpServer({
          home: args.home,
          cwd: args.cwd,
          harness: args.harness,
        });
        return 0;
      }

      default:
        io.stderr(`Unknown command: ${args.command}`);
        io.stderr('Run "zhi help" to see available commands.');
        return 1;
    }
  } catch (err) {
    io.stderr(`Error: ${(err as Error).message}`);
    return 1;
  }
}
