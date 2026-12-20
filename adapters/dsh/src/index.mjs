import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const name = "zhi";
export const inject = ["tools", "systemPrompt"];

const DSH_SKILL_RANK = 550;
const DSH_SKILL_SOURCE = "custom";

function parseSkillFrontmatter(text) {
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return null;
  const block = text.slice(3, end);
  const body = text.slice(end + 4).replace(/^\n+/, "");
  const metadata = {};
  for (const line of block.split("\n")) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    metadata[match[1]] = value;
  }
  return { metadata, body };
}

async function parseDshSkillFile(skillFile, signal) {
  let text;
  try {
    text = await readFile(skillFile, "utf8");
  } catch {
    return undefined;
  }
  if (signal?.aborted) return undefined;
  const parsed = parseSkillFrontmatter(text);
  if (!parsed || !parsed.metadata.name) return undefined;
  return {
    name: parsed.metadata.name,
    description: parsed.metadata.description ?? "",
    whenToUse: parsed.metadata.whenToUse,
    metadata: parsed.metadata,
    content: parsed.body,
  };
}

async function discoverDshSkills(skillsRoot, signal) {
  let entries;
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = [];
  for (const entry of entries) {
    if (signal?.aborted) break;
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    const skillFile = path.join(skillDir, "SKILL.md");
    const parsed = await parseDshSkillFile(skillFile, signal);
    if (!parsed) continue;
    candidates.push({
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      invocation: { modelInvocable: true, userInvocable: true },
      source: DSH_SKILL_SOURCE,
      provider: name,
      rank: DSH_SKILL_RANK,
      locator: skillDir,
      path: skillFile,
      ...(Object.keys(parsed.metadata).length > 0 ? { metadata: parsed.metadata } : {}),
    });
  }
  return candidates;
}

function registerZhiSkillsProvider(skillCtx, skillsRoot) {
  if (!skillCtx?.skills || typeof skillCtx.skills.registerProvider !== "function") {
    return;
  }
  skillCtx.skills.registerProvider(() => ({
    name,
    async list(options = {}) {
      return discoverDshSkills(skillsRoot, options.signal);
    },
    async get(candidate, options = {}) {
      const parsed = await parseDshSkillFile(candidate.path, options.signal);
      if (!parsed) return undefined;
      return {
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
        invocation: { modelInvocable: true, userInvocable: true },
        source: DSH_SKILL_SOURCE,
        provider: name,
        resourceBase: { kind: "directory", path: candidate.locator },
        path: candidate.path,
        ...(Object.keys(parsed.metadata).length > 0 ? { metadata: parsed.metadata } : {}),
        content: parsed.content,
      };
    },
  }));
}

async function loadDefineTool() {
  try {
    const mod = await import("@deepseek-ai/dsh-tools");
    if (typeof mod.defineTool === "function") return mod.defineTool;
  } catch {
    // Fallback for pnpm-linked local plugin where realpath is outside $DSH_HOME/profiles
  }

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const probeAnchors = [
    path.join(dshHome, "profiles", "desktop", "package.json"),
    path.join(dshHome, "profiles", "web", "package.json"),
    path.join(dshHome, "profiles", "package.json"),
    path.join(process.cwd(), "package.json"),
  ];

  for (const anchor of probeAnchors) {
    try {
      const req = createRequire(anchor);
      const resolved = req.resolve("@deepseek-ai/dsh-tools");
      const mod = await import(pathToFileURL(resolved).href);
      if (typeof mod.defineTool === "function") return mod.defineTool;
    } catch {
      // Try next anchor
    }
  }
  return null;
}

const defineTool = await loadDefineTool();

const __filename = realpathSync(fileURLToPath(import.meta.url));
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../../..");

function resolveBunBinary(config = {}) {
  const candidates = [
    config.bunBin,
    process.env.BUN_BIN,
    path.join(os.homedir(), ".bun/bin/bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "bun";
}

function resolveCliCommand(config = {}) {
  if (config.zhiBin) {
    return { bin: config.zhiBin, prefixArgs: [] };
  }
  const repoRoot = config.repoRoot || process.env.ZHI_REPO_ROOT || DEFAULT_REPO_ROOT;
  const cliEntry = path.join(repoRoot, "packages/cli/src/bin.ts");
  if (existsSync(cliEntry)) {
    return {
      bin: resolveBunBinary(config),
      prefixArgs: ["run", cliEntry],
    };
  }
  return { bin: "zhi", prefixArgs: [] };
}

export function runZhiCli(args, config = {}, options = {}) {
  const { bin, prefixArgs } = resolveCliCommand(config);
  const fullArgs = [...prefixArgs, ...args];
  if (config.home) {
    fullArgs.push("--home", config.home);
  }
  const timeoutMs = options.timeoutMs ?? 8000;

  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      fullArgs,
      {
        cwd: options.cwd && existsSync(options.cwd) ? options.cwd : process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, ...(options.env ?? {}) },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve(stdout.trim());
      },
    );
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    }
  });
}

function wrapTool(spec) {
  return defineTool ? defineTool(spec) : spec;
}

const textOutput = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: String(value ?? "") }],
};

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content.trim();
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        part && part.type === "text" && typeof part.text === "string"
          ? part.text
          : "",
      )
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

export function apply(ctx, config = {}) {
  const autoContext = config.autoContext !== false;
  const autoCapture = config.autoCapture !== false;

  ctx.tools.register(
    wrapTool({
      name: "zhi_search",
      description:
        "Search zhi memories and wiki knowledge (BM25 + RAG + graph). ONLY call when the user references prior decisions/bugs/saved articles, when a relevant page appears in the injected _index.md map, before major architecture decisions/complex debugging, or when explicitly asked. Do NOT call routinely during normal coding.",
      parameters: {
        query: { type: "string", description: "Search query", required: true },
        scope: {
          type: "string",
          description: "Optional scope filter (personal or space:<slug>)",
        },
        kind: { type: "string", description: "Optional kind filter" },
        top_k: { type: "integer", description: "Max results to return" },
        include_history: {
          type: "boolean",
          description: "Include superseded or retired historical items",
        },
        include_raw: {
          type: "boolean",
          description: "Include raw ingested source chunks",
        },
      },
      output: textOutput,
      async execute({ query, scope, kind, top_k, include_history, include_raw }) {
        const args = ["search", query, "--harness", "dsh", "--json"];
        if (scope) args.push("--scope", scope);
        if (kind) args.push("--kind", kind);
        if (top_k) args.push("--top-k", String(top_k));
        if (include_history) args.push("--history");
        if (include_raw) args.push("--raw");
        return runZhiCli(args, config);
      },
    }),
  );

  ctx.tools.register(
    wrapTool({
      name: "zhi_read",
      description:
        "Read a zhi memory, wiki page, or raw source progressively. Long documents return a bounded slice plus a heading outline; pass section or offset_chars to read specific parts.",
      parameters: {
        target: {
          type: "string",
          description: "ULID, zhi:// URI, raw:<id>, or logical path",
          required: true,
        },
        section: {
          type: "string",
          description: "Optional heading name from outline to read a specific section",
        },
        offset_chars: {
          type: "integer",
          description: "Optional character offset for paginated continuation",
        },
        max_tokens: {
          type: "integer",
          description: "Optional token limit override",
        },
      },
      output: textOutput,
      async execute({ target, section, offset_chars, max_tokens }) {
        const args = ["read", target, "--json"];
        if (section) args.push("--section", String(section));
        if (typeof offset_chars === "number") args.push("--offset-chars", String(offset_chars));
        if (typeof max_tokens === "number") args.push("--max-tokens", String(max_tokens));
        return runZhiCli(args, config);
      },
    }),
  );

  ctx.tools.register(
    wrapTool({
      name: "zhi_remember",
      description:
        "Explicitly save a confirmed preference, decision, playbook, or dialogue insight into zhi. ONLY call when the user asks to remember/save something or finalizes a major decision; routine capture runs automatically in the background.",
      parameters: {
        title: { type: "string", description: "Short descriptive title", required: true },
        content: { type: "string", description: "Concrete content to remember", required: true },
        kind: {
          type: "string",
          description:
            "One of: preference, interest, principle, active, daily, task, concept, decision, playbook",
          required: true,
        },
        scope: { type: "string", description: "Optional scope (personal or space:<slug>)" },
        supersedes: {
          type: "string",
          description: "Optional comma-separated older IDs superseded by this entry",
        },
      },
      output: textOutput,
      async execute({ title, content, kind, scope, supersedes }) {
        const args = ["remember", "--title", title, "--kind", kind, "--text", content, "--json"];
        if (scope) args.push("--scope", scope);
        if (supersedes) args.push("--supersedes", supersedes);
        return runZhiCli(args, config);
      },
    }),
  );

  ctx.tools.register(
    wrapTool({
      name: "zhi_ingest",
      description:
        "Ingest raw text, a local document (md/txt/html/docx/pdf), or a web URL into zhi raw archive and index it.",
      parameters: {
        target: { type: "string", description: "Local file path or web URL" },
        text: { type: "string", description: "Raw text content" },
        title: { type: "string", description: "Optional title" },
        scope: { type: "string", description: "Optional scope (personal or space:<slug>)" },
      },
      output: textOutput,
      async execute({ target, text, title, scope }) {
        const args = ["ingest", "--json"];
        if (text) args.push("--text", text);
        else if (target) args.push(target);
        if (title) args.push("--title", title);
        if (scope) args.push("--scope", scope);
        return runZhiCli(args, config);
      },
    }),
  );

  ctx.tools.register(
    wrapTool({
      name: "zhi_forget",
      description: "Retire (default) or hard-delete a zhi memory or wiki entry.",
      parameters: {
        target: { type: "string", description: "ULID, zhi:// URI, or logical path", required: true },
        hard: { type: "boolean", description: "Physically delete instead of retiring" },
      },
      output: textOutput,
      async execute({ target, hard }) {
        const args = ["forget", target, "--json"];
        if (hard) args.push("--hard");
        return runZhiCli(args, config);
      },
    }),
  );

  let turnHadMaintenanceCall = false;
  const MAINTENANCE_STATUS_ACTIONS = new Set([
    "status",
    "doctor",
    "audit",
    "dashboard",
    "pause",
    "resume",
    "consolidate_prepare",
    "consolidate_apply",
  ]);

  ctx.tools.register(
    wrapTool({
      name: "zhi_status",
      description:
        "Inspect zhi store counts, doctor health, recall audit log, pause/resume capture, or run in-host consolidation (consolidate_prepare / consolidate_apply).",
      parameters: {
        action: {
          type: "string",
          description:
            "One of: status, doctor, audit, dashboard, pause, resume, restore, compact, consolidate_prepare, consolidate_apply (default: status)",
        },
        target: { type: "string", description: "Target id/uri/path for restore or compact" },
        content: { type: "string", description: "Compacted Markdown body for action=compact" },
        reason: { type: "string", description: "Optional reason when pausing" },
        harness: {
          type: "string",
          description: "Harness name for consolidate_prepare / consolidate_apply (default: dsh)",
        },
        payload_json: {
          type: "string",
          description: "Extracted JSON payload string for consolidate_apply",
        },
      },
      output: textOutput,
      async execute({ action = "status", target, content, reason, harness = "dsh", payload_json }) {
        if (MAINTENANCE_STATUS_ACTIONS.has(action)) {
          turnHadMaintenanceCall = true;
        }
        if (action === "dashboard") {
          return runZhiCli(["dashboard", "--json"], config, { timeoutMs: 15000 });
        }
        if (action === "restore") {
          if (!target) throw new Error("target is required for action=restore");
          return runZhiCli(["restore", String(target), "--json"], config);
        }
        if (action === "compact") {
          if (!target || !content) {
            throw new Error("target and content are required for action=compact");
          }
          return runZhiCli(["compact", String(target), "--json"], config, {
            stdin: String(content),
          });
        }
        if (action === "consolidate_prepare") {
          return runZhiCli(
            ["consolidate", "--prepare", "--harness", harness, "--json"],
            config,
            { timeoutMs: 30000, env: { ZHI_CAPTURE_DISABLED: "1" } },
          );
        }
        if (action === "consolidate_apply") {
          if (!payload_json) {
            throw new Error("payload_json is required for action=consolidate_apply");
          }
          return runZhiCli(
            ["consolidate", "--apply", "--harness", harness, "--json"],
            config,
            {
              stdin: String(payload_json),
              timeoutMs: 30000,
              env: { ZHI_CAPTURE_DISABLED: "1" },
            },
          );
        }
        const args = [action, "--json"];
        if (action === "pause" && reason) args.push("--reason", reason);
        return runZhiCli(args, config);
      },
    }),
  );

  if (autoContext && typeof ctx.on === "function") {
    const preRecalledSessions = new WeakSet();
    ctx.on("system-prompt/assemble", async (_input, context, next) => {
      const assembly = await next();
      if (context?.signal?.aborted) return assembly;
      if (process.env.ZHI_CAPTURE_DISABLED === "1") return assembly;

      const sessionCwd =
        context?.agent?.session?.header?.cwd ||
        assembly?.variables?.cwd ||
        undefined;

      const added = [];
      try {
        const ctxArgs = ["context", "--harness", "dsh"];
        if (sessionCwd) ctxArgs.push("--cwd", sessionCwd);
        const text = await runZhiCli(ctxArgs, config, {
          cwd: sessionCwd,
          timeoutMs: 2500,
        });
        if (text) added.push({ name: "zhi:context", text });
      } catch {
        // Fail-open
      }

      // B-tier silent first-turn pre-recall (zero agent tool calls)
      try {
        const session = context?.agent?.session;
        if (session && !preRecalledSessions.has(session) && typeof session.deriveMessages === "function") {
          const userMsgs = session
            .deriveMessages()
            .filter((m) => m.role === "user" && m.source?.kind === "user");
          const firstPrompt = extractMessageText(userMsgs[0]);
          if (firstPrompt) {
            preRecalledSessions.add(session);
            const preArgs = ["prerecall", firstPrompt.slice(0, 400)];
            if (sessionCwd) preArgs.push("--cwd", sessionCwd);
            const preRecallText = await runZhiCli(preArgs, config, {
              cwd: sessionCwd,
              timeoutMs: 1200,
            });
            if (preRecallText) {
              added.push({ name: "zhi:pre-recall", text: preRecallText });
            }
          }
        }
      } catch {
        // Fail-open
      }

      if (added.length === 0) return assembly;
      return {
        ...assembly,
        contexts: [...(assembly.contexts ?? []), ...added],
      };
    });
  }

  if (autoCapture && typeof ctx.on === "function") {
    const turnStates = new WeakMap();
    const getOrCreateTurn = (session) => {
      let st = turnStates.get(session);
      if (!st) {
        st = { userParts: [], lastAssistantText: "" };
        turnStates.set(session, st);
      }
      return st;
    };

    ctx.on("session/event", (session, event) => {
      if (process.env.ZHI_CAPTURE_DISABLED === "1") return;
      if (!event || !session) return;
      if (event.type === "turn/start") {
        turnHadMaintenanceCall = false;
        turnStates.set(session, { userParts: [], lastAssistantText: "" });
        return;
      }
      if (event.type === "user/message" && event.data?.source?.kind === "user") {
        const text = extractMessageText(event.data);
        if (text) {
          getOrCreateTurn(session).userParts.push(text);
        }
        return;
      }
      if (event.type === "assistant/message") {
        const text = extractMessageText(event.data?.message ?? event.data);
        if (text) {
          // Keep only the latest visible assistant text in this turn, discarding intermediate
          // tool-call narration while preserving the complete final answer.
          getOrCreateTurn(session).lastAssistantText = text;
        }
        return;
      }
      if (event.type === "turn/end") {
        const state = turnStates.get(session) ?? { userParts: [], lastAssistantText: "" };
        turnStates.set(session, { userParts: [], lastAssistantText: "" });
        const wasMaintenance = turnHadMaintenanceCall;
        turnHadMaintenanceCall = false;
        if (wasMaintenance) return;

        const userText = state.userParts.join("\n\n").trim();
        const assistantText =
          state.lastAssistantText.trim() ||
          (typeof event.data?.summary === "string" ? event.data.summary.trim() : "") ||
          (typeof event.data?.text === "string" ? event.data.text.trim() : "");

        const parts = [];
        if (userText) parts.push(`User: ${userText}`);
        if (assistantText) parts.push(`Assistant: ${assistantText}`);
        const summary = parts.join("\n\n");
        if (!summary.trim()) return;

        const sessionCwd = session?.header?.cwd || undefined;
        const payload = JSON.stringify({
          session_id: session.id ?? "dsh-session",
          cwd: sessionCwd,
          last_assistant_message: summary,
        });
        const hookArgs = ["hook", "Stop", "--harness", "dsh"];
        if (sessionCwd) hookArgs.push("--cwd", sessionCwd);
        void runZhiCli(hookArgs, config, {
          cwd: sessionCwd,
          stdin: payload,
          timeoutMs: 4000,
        }).catch(() => {});
      }
    });
  }

  // Register native DSH skills (/zhi-remember, /zhi-ingest, /zhi-search, /zhi-review) via ctx.inject(["skills"]).
  // IMPORTANT: In Cordis 4.2+, accessing ctx.skills without declaring "skills" in inject throws
  // `Error: cannot get property "skills" without inject`. Using ctx.inject(["skills"], ...) first
  // safely defers until @deepseek-ai/dsh-skill is ready (regardless of mount order) without
  // blocking tools/systemPrompt on profiles without skills.
  const dshSkillsRoot = path.resolve(__dirname, "..", "skills");
  if (typeof ctx.inject === "function") {
    ctx.inject(["skills"], (skillCtx) => {
      registerZhiSkillsProvider(skillCtx, dshSkillsRoot);
    });
  } else if (ctx.skills && typeof ctx.skills.registerProvider === "function") {
    registerZhiSkillsProvider(ctx, dshSkillsRoot);
  }
}
