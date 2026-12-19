import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const name = "zhi";
export const inject = ["tools"];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../../..");

function resolveCliCommand(config = {}) {
  if (config.zhiBin) {
    return { bin: config.zhiBin, prefixArgs: [] };
  }
  const repoRoot = config.repoRoot || process.env.ZHI_REPO_ROOT || DEFAULT_REPO_ROOT;
  const cliEntry = path.join(repoRoot, "packages/cli/src/bin.ts");
  if (existsSync(cliEntry)) {
    return {
      bin: config.bunBin || process.env.BUN_BIN || "bun",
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
  const timeoutMs = options.timeoutMs ?? 5000;

  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      fullArgs,
      {
        cwd: options.cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env },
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

async function maybeWrapTool(spec) {
  try {
    const mod = await import("@deepseek-ai/dsh-tools");
    if (typeof mod.defineTool === "function") {
      return mod.defineTool(spec);
    }
  } catch {
    // Allow running in conformance tests without @deepseek-ai/dsh-tools installed
  }
  return spec;
}

const textOutput = { type: "string" };

export async function apply(ctx, config = {}) {
  const autoContext = config.autoContext !== false;
  const autoCapture = config.autoCapture !== false;

  const registerTool = async (spec) => {
    const tool = await maybeWrapTool(spec);
    ctx.tools.register(tool);
  };

  await registerTool({
    name: "zhi_search",
    description:
      "Search personal memories, project decisions, playbooks, and wiki knowledge in zhi.",
    parameters: {
      query: { type: "string", description: "Search query", required: true },
      scope: { type: "string", description: "Optional scope (personal or space:<slug>)" },
      kind: { type: "string", description: "Optional kind filter" },
      top_k: { type: "integer", description: "Max results" },
      include_history: { type: "boolean", description: "Include superseded/retired items" },
    },
    output: textOutput,
    async execute({ query, scope, kind, top_k, include_history }) {
      const args = ["search", query, "--harness", "dsh", "--json"];
      if (scope) args.push("--scope", scope);
      if (kind) args.push("--kind", kind);
      if (top_k) args.push("--top-k", String(top_k));
      if (include_history) args.push("--history");
      return runZhiCli(args, config);
    },
  });

  await registerTool({
    name: "zhi_read",
    description: "Read a full zhi memory, wiki page, or raw source by id, uri, or path.",
    parameters: {
      target: { type: "string", description: "ULID, zhi:// URI, or logical path", required: true },
    },
    output: textOutput,
    async execute({ target }) {
      return runZhiCli(["read", target, "--json"], config);
    },
  });

  await registerTool({
    name: "zhi_remember",
    description: "Save a confirmed preference, decision, playbook, active focus, or insight into zhi.",
    parameters: {
      title: { type: "string", description: "Short title", required: true },
      content: { type: "string", description: "Concrete content", required: true },
      kind: { type: "string", description: "Document kind", required: true },
      scope: { type: "string", description: "Optional scope" },
      supersedes: { type: "string", description: "Comma-separated old IDs superseded by this entry" },
    },
    output: textOutput,
    async execute({ title, content, kind, scope, supersedes }) {
      const args = ["remember", "--title", title, "--kind", kind, "--text", content, "--json"];
      if (scope) args.push("--scope", scope);
      if (supersedes) args.push("--supersedes", supersedes);
      return runZhiCli(args, config);
    },
  });

  await registerTool({
    name: "zhi_ingest",
    description: "Ingest raw text, local file, or web URL into zhi raw layer.",
    parameters: {
      target: { type: "string", description: "Local file path or URL" },
      text: { type: "string", description: "Raw text content" },
      title: { type: "string", description: "Optional title" },
      scope: { type: "string", description: "Optional scope" },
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
  });

  await registerTool({
    name: "zhi_forget",
    description: "Retire or hard-delete a zhi memory/wiki entry.",
    parameters: {
      target: { type: "string", description: "ULID, URI, or path", required: true },
      hard: { type: "boolean", description: "Physically delete instead of retiring" },
    },
    output: textOutput,
    async execute({ target, hard }) {
      const args = ["forget", target, "--json"];
      if (hard) args.push("--hard");
      return runZhiCli(args, config);
    },
  });

  await registerTool({
    name: "zhi_status",
    description: "Inspect zhi status, doctor health, audit log, or pause/resume capture.",
    parameters: {
      action: { type: "string", description: "status | doctor | audit | pause | resume" },
      reason: { type: "string", description: "Optional pause reason" },
    },
    output: textOutput,
    async execute({ action = "status", reason }) {
      const args = [action, "--json"];
      if (action === "pause" && reason) args.push("--reason", reason);
      return runZhiCli(args, config);
    },
  });

  if (autoContext && typeof ctx.on === "function") {
    ctx.on("system-prompt/assemble", async (_input, context, next) => {
      const assembly = await next();
      if (context?.signal?.aborted) return assembly;
      try {
        const text = await runZhiCli(["context"], config, { timeoutMs: 2000 });
        if (!text) return assembly;
        return {
          ...assembly,
          contexts: [...(assembly.contexts ?? []), { name: "zhi:context", text }],
        };
      } catch {
        // Fail-open (Constitution Rule 8)
        return assembly;
      }
    });
  }

  if (autoCapture && typeof ctx.on === "function") {
    ctx.on("session/event", (session, event) => {
      if (!event || event.type !== "turn/end") return;
      const text =
        typeof event.data?.summary === "string"
          ? event.data.summary
          : typeof event.data?.text === "string"
            ? event.data.text
            : "";
      if (!text.trim()) return;
      const payload = JSON.stringify({
        session_id: session?.id ?? "dsh-session",
        last_assistant_message: text,
      });
      void runZhiCli(["hook", "Stop", "--harness", "dsh"], config, {
        stdin: payload,
        timeoutMs: 2500,
      }).catch(() => {});
    });
  }
}
