import { ZhiStore, resolveSpaceFromCwd } from "@zhi/core";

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
  help: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  let command = "";
  const positionals: string[] = [];
  let home: string | undefined;
  let json = false;
  let reason: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--home") {
      home = argv[++i];
    } else if (arg.startsWith("--home=")) {
      home = arg.slice("--home=".length);
    } else if (arg === "--reason") {
      reason = argv[++i];
    } else if (arg.startsWith("--reason=")) {
      reason = arg.slice("--reason=".length);
    } else if (!command && !arg.startsWith("-")) {
      command = arg;
    } else {
      positionals.push(arg);
    }
  }

  return { command, positionals, home, json, reason, help };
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
