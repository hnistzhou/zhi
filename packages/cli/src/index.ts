import {
  type DocumentKind,
  type ScopeRef,
  ZhiStore,
  isDocumentKind,
  isValidScope,
  resolveSpaceFromCwd,
} from "@zhi/core";
import { ZhiIndex } from "@zhi/index-sqlite";

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const HELP_TEXT = `zhi - Local-first personal memory & knowledge engine

Usage:
  zhi <command> [options]

Commands:
  init                    Initialize ~/.zhi (or --home / ZHI_HOME) store
  status                  Show store counts, capture state, and model status
  doctor                  Validate store config, state, frontmatter, and conflicts
  pause [--reason <msg>]  Pause automatic capture
  resume                  Resume automatic capture
  space [dir]             Show resolved logical space scope for a directory
  reindex                 Rebuild derived SQLite index (BM25 + vectors + graph)
  search <query>          Hybrid search across memories and wiki
  read <id|uri|path>      Read full document details and graph links
  help                    Show this help

Global Options:
  --home <path>           Override store directory (default: $ZHI_HOME or ~/.zhi)
  --json                  Output machine-readable JSON
  -h, --help              Show help`;

interface ParsedArgs {
  command: string;
  positionals: string[];
  home: string | undefined;
  json: boolean;
  reason: string | undefined;
  scope: string | undefined;
  kind: string | undefined;
  topK: number | undefined;
  includeHistory: boolean;
  includeRaw: boolean;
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
  let topK: number | undefined;
  let includeHistory = false;
  let includeRaw = false;
  let help = false;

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
    } else if (arg === "--home") {
      home = argv[++i];
    } else if (arg.startsWith("--home=")) {
      home = arg.slice("--home=".length);
    } else if (arg === "--reason") {
      reason = argv[++i];
    } else if (arg.startsWith("--reason=")) {
      reason = arg.slice("--reason=".length);
    } else if (arg === "--scope") {
      scope = argv[++i];
    } else if (arg.startsWith("--scope=")) {
      scope = arg.slice("--scope=".length);
    } else if (arg === "--kind") {
      kind = argv[++i];
    } else if (arg.startsWith("--kind=")) {
      kind = arg.slice("--kind=".length);
    } else if (arg === "--top-k") {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0) topK = n;
    } else if (arg.startsWith("--top-k=")) {
      const n = Number(arg.slice("--top-k=".length));
      if (Number.isInteger(n) && n > 0) topK = n;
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
    topK,
    includeHistory,
    includeRaw,
    help,
  };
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
        const targetDir = args.positionals[0] ?? process.cwd();
        const scope = resolveSpaceFromCwd(targetDir);
        if (args.json) {
          io.stdout(JSON.stringify({ cwd: targetDir, scope }, null, 2));
        } else {
          io.stdout(scope);
        }
        return 0;
      }

      case "reindex": {
        if (!(await store.isInitialized())) {
          io.stderr(`Store not initialized at ${store.storage.location}; run "zhi init" first.`);
          return 1;
        }
        const idx = ZhiIndex.openForStore(store);
        try {
          const report = await idx.reindex(store);
          if (args.json) {
            io.stdout(JSON.stringify(report, null, 2));
          } else {
            io.stdout(
              `Reindexed ${report.indexedDocuments} docs (${report.indexedChunks} chunks, ${report.indexedRelations} relations) in ${report.durationMs}ms.`,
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

        const idx = ZhiIndex.openForStore(store);
        try {
          if (idx.stats().documents === 0 && (await store.isInitialized())) {
            await idx.reindex(store);
          }
          const result = await idx.search({
            query,
            scope: scopeFilter,
            currentSpace: resolveSpaceFromCwd(process.cwd()),
            kind: kindFilter,
            topK: args.topK,
            includeHistory: args.includeHistory,
            includeRaw: args.includeRaw,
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
