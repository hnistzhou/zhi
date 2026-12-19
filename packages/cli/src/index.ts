import {
  type DocumentKind,
  type ScopeRef,
  ZhiStore,
  isDocumentKind,
  isValidScope,
  resolveSpaceFromCwd,
} from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";
import { runStdioMcpServer } from "@zhi/mcp";
import {
  assembleStartupContext,
  captureHookEvent,
  consolidate,
  createEmbeddingProvider,
  createLlmClient,
  forgetItem,
  ingestSource,
  lintStore,
  readAudit,
  recordAudit,
  rememberItem,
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
  status                    Show store counts, capture state, and model status
  doctor                    Validate store config, state, frontmatter, and conflicts
  pause [--reason <msg>]    Pause automatic capture
  resume                    Resume automatic capture
  space [dir]               Show resolved logical space scope for a directory
  context [dir]             Assemble budgeted startup context block
  reindex                   Rebuild derived SQLite index (BM25 + vectors + graph)
  search <query>            Hybrid search across memories and wiki
  read <id|uri|path>        Read full document details and graph links
  remember <content>        Persist an explicit memory/insight (--title, --kind, --scope)
  ingest <path|url>         Ingest raw text (--text), file, or URL into raw/
  forget <id|uri|path>      Retire (or --hard delete) a memory/wiki document
  consolidate               Process staging inbox, extract knowledge, and run TTL decay
  lint                      Check broken wikilinks, provenance, expired TTL, and conflicts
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
  supersedes: string[];
  entities: string[];
  topK: number | undefined;
  limit: number | undefined;
  maxTokens: number | undefined;
  includeHistory: boolean;
  includeRaw: boolean;
  hard: boolean;
  pinned: boolean;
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
  const supersedes: string[] = [];
  const entities: string[] = [];
  let topK: number | undefined;
  let limit: number | undefined;
  let maxTokens: number | undefined;
  let includeHistory = false;
  let includeRaw = false;
  let hard = false;
  let pinned = false;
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
    supersedes,
    entities,
    topK,
    limit,
    maxTokens,
    includeHistory,
    includeRaw,
    hard,
    pinned,
    help,
  };
}

function extractHookText(payload: Record<string, unknown>): {
  text: string;
  role: "user" | "assistant" | "tool" | "system";
  toolName?: string | undefined;
  sessionId: string;
} {
  const sessionId =
    (typeof payload.session_id === "string" && payload.session_id) ||
    (typeof payload.sessionId === "string" && payload.sessionId) ||
    (typeof payload.conversation_id === "string" && payload.conversation_id) ||
    "default";

  if (typeof payload.prompt === "string" && payload.prompt.trim()) {
    return { text: payload.prompt, role: "user", sessionId };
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

      case "doctor": {
        const report = await store.doctor();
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
          maxTokens: args.maxTokens,
        });
        if (args.json) {
          io.stdout(JSON.stringify(ctx, null, 2));
        } else if (ctx.text) {
          io.stdout(ctx.text);
        }
        return 0;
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
              topK: args.topK,
              includeHistory: args.includeHistory,
              includeRaw: args.includeRaw,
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
            io.stdout(JSON.stringify(result, null, 2));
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
          io.stderr("Usage: zhi read <id|uri|path>");
          return 1;
        }
        const idx = ZhiIndex.openForStore(store);
        try {
          if (idx.stats().documents === 0 && (await store.isInitialized())) {
            await idx.reindex(store);
          }
          const doc = idx.readDocument(target);
          if (!doc) {
            io.stderr(`Document not found: ${target}`);
            return 1;
          }
          if (args.json) {
            io.stdout(JSON.stringify(doc, null, 2));
          } else {
            io.stdout(`# ${doc.title}`);
            io.stdout(`id=${doc.id} uri=${doc.uri} scope=${doc.scope} kind=${doc.kind} status=${doc.status}`);
            if (doc.sources.length > 0) io.stdout(`sources=${doc.sources.join(", ")}`);
            if (doc.outgoingLinks.length > 0) io.stdout(`links=${doc.outgoingLinks.join(", ")}`);
            io.stdout("");
            io.stdout(doc.body);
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
            : kindRaw === "preference" || kindRaw === "interest" || kindRaw === "principle"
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

      case "consolidate": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const cfg = await store.getConfig();
        const llmCfg = cfg.models.consolidate ?? cfg.models.extract;
        const llm = llmCfg ? createLlmClient(llmCfg) : undefined;
        const embedder = cfg.models.embed
          ? createEmbeddingProvider(cfg.models.embed)
          : undefined;
        const idx = ZhiIndex.openForStore(store);
        try {
          const report = await consolidate(store, idx, { llm, embedder });
          if (args.json) {
            io.stdout(JSON.stringify(report, null, 2));
          } else {
            io.stdout(
              `Consolidated ${report.processedInboxFiles} inbox file(s): archived=${report.archivedRawIds.length}, written=${report.writtenPaths.length}, conflicts=${report.conflictPaths.length}, retired=${report.retiredExpired.length}.`,
            );
          }
          return 0;
        } finally {
          idx.close();
        }
      }

      case "lint": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const report = await lintStore(store);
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

          const effectiveCwd =
            args.cwd ??
            (typeof payload.cwd === "string" ? payload.cwd : undefined) ??
            process.cwd();
          const scope = resolveSpaceFromCwd(effectiveCwd);

          const lower = eventName.toLowerCase();
          if (lower === "session-start" || lower === "preinvocation" || lower === "sessionstart") {
            if (await store.isInitialized()) {
              const state = await store.getState();
              if (!state.paused) {
                const ctx = await assembleStartupContext(store, {
                  currentSpace: scope,
                  maxTokens: args.maxTokens,
                });
                if (ctx.text) {
                  if (args.json) {
                    io.stdout(
                      JSON.stringify({
                        hookSpecificOutput: {
                          hookEventName: eventName,
                          additionalContext: ctx.text,
                        },
                      }),
                    );
                  } else {
                    io.stdout(ctx.text);
                  }
                }
              }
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
