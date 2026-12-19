import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LlmClient } from "./llm.ts";

export type HostRunnerName = "codex-exec" | "dsh-headless";

export const DEFAULT_HOST_RUNNERS: HostRunnerName[] = [
  "codex-exec",
  "dsh-headless",
];

export interface CommandExecutionInput {
  bin: string;
  args: string[];
  stdin?: string | undefined;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}

export interface CommandExecutionOutput {
  stdout: string;
  stderr: string;
}

export type CommandExecutor = (
  input: CommandExecutionInput,
) => Promise<CommandExecutionOutput>;

export interface HostCliRunnerOptions {
  runners?: string[] | undefined;
  timeoutMs?: number | undefined;
  schema?: Record<string, unknown> | undefined;
  executor?: CommandExecutor | undefined;
}

function defaultExecutor(
  input: CommandExecutionInput,
): Promise<CommandExecutionOutput> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      input.bin,
      input.args,
      {
        timeout: input.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: input.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    if (input.stdin !== undefined && child.stdin) {
      child.stdin.write(input.stdin);
      child.stdin.end();
    }
  });
}

function resolveBinary(name: string, extraPaths: string[]): string {
  for (const p of extraPaths) {
    if (existsSync(p)) return p;
  }
  return name;
}

/**
 * On macOS, launchd jobs do not inherit GUI/system HTTP(S) proxy env vars.
 * Dynamically inspect `scutil --proxy` when no proxy env is present so
 * unattended headless runners (e.g. codex exec) can reach their endpoints.
 */
export function detectMacOsSystemProxyEnv(
  baseEnv: Record<string, string | undefined>,
): Record<string, string> {
  if (
    process.platform !== "darwin" ||
    baseEnv.https_proxy ||
    baseEnv.HTTPS_PROXY ||
    baseEnv.http_proxy ||
    baseEnv.HTTP_PROXY
  ) {
    return {};
  }

  try {
    const out = execFileSync("scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const getVal = (key: string): string | null => {
      const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m").exec(out);
      return m?.[1]?.trim() ?? null;
    };

    const extra: Record<string, string> = {};
    if (getVal("HTTPSEnable") === "1") {
      const host = getVal("HTTPSProxy");
      const port = getVal("HTTPSPort");
      if (host && port) {
        const url = `http://${host}:${port}`;
        extra.https_proxy = url;
        extra.HTTPS_PROXY = url;
      }
    }
    if (getVal("HTTPEnable") === "1") {
      const host = getVal("HTTPProxy");
      const port = getVal("HTTPPort");
      if (host && port) {
        const url = `http://${host}:${port}`;
        extra.http_proxy = url;
        extra.HTTP_PROXY = url;
      }
    }
    if (Object.keys(extra).length > 0) {
      extra.no_proxy = "127.0.0.1,localhost";
      extra.NO_PROXY = "127.0.0.1,localhost";
    }
    return extra;
  } catch {
    return {};
  }
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced && fenced[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export const CONSOLIDATION_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["daily_summary", "items"],
  properties: {
    daily_summary: {
      type: "string",
      description: "Concise bullet-point summary of the day's key work and outcomes.",
    },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title",
          "content",
          "scope",
          "kind",
          "entities",
          "supersedes",
          "sources",
          "ttl_days",
        ],
        properties: {
          title: { type: "string" },
          content: { type: "string" },
          scope: { type: "string" },
          kind: {
            type: "string",
            enum: [
              "preference",
              "interest",
              "principle",
              "active",
              "daily",
              "task",
              "concept",
              "decision",
              "playbook",
            ],
          },
          entities: { type: "array", items: { type: "string" } },
          supersedes: { type: "array", items: { type: "string" } },
          sources: { type: "array", items: { type: "string" } },
          ttl_days: { type: ["integer", "null"] },
        },
      },
    },
  },
};

/**
 * Headless LLM client that reuses already-authenticated host CLIs
 * (codex exec / dsh --profile headless) with ZHI_CAPTURE_DISABLED=1 to prevent recursion.
 */
export function createHostCliLlmClient(
  options: HostCliRunnerOptions = {},
): LlmClient {
  const runners =
    options.runners && options.runners.length > 0
      ? options.runners
      : DEFAULT_HOST_RUNNERS;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const executor = options.executor ?? defaultExecutor;

  return {
    async completeJson<T>(systemPrompt: string, userPrompt: string): Promise<T> {
      const combinedPrompt = `${systemPrompt}\n\n---\n\n${userPrompt}\n\nReturn strictly valid JSON only.`;
      const proxyEnv = options.executor
        ? {}
        : detectMacOsSystemProxyEnv(process.env);
      const childEnv: Record<string, string | undefined> = {
        ...process.env,
        ...proxyEnv,
        ZHI_CAPTURE_DISABLED: "1",
      };

      const errors: string[] = [];

      for (const runner of runners) {
        try {
          if (runner === "codex-exec") {
            const tmpDir = await mkdtemp(path.join(os.tmpdir(), "zhi-codex-"));
            const schemaPath = path.join(tmpDir, "schema.json");
            const outPath = path.join(tmpDir, "last-message.json");
            try {
              await writeFile(
                schemaPath,
                JSON.stringify(options.schema ?? CONSOLIDATION_JSON_SCHEMA, null, 2),
                "utf8",
              );
              const codexBin = resolveBinary("codex", [
                path.join(os.homedir(), ".local/bin/codex"),
                "/opt/homebrew/bin/codex",
                "/usr/local/bin/codex",
              ]);
              const res = await executor({
                bin: codexBin,
                args: [
                  "exec",
                  "--ephemeral",
                  "--sandbox",
                  "read-only",
                  "--skip-git-repo-check",
                  "--ignore-user-config",
                  "--output-schema",
                  schemaPath,
                  "--output-last-message",
                  outPath,
                  "-",
                ],
                stdin: combinedPrompt,
                env: childEnv,
                timeoutMs,
              });

              let rawText = res.stdout;
              if (existsSync(outPath)) {
                const fileText = (await readFile(outPath, "utf8")).trim();
                if (fileText) rawText = fileText;
              }
              return JSON.parse(extractJsonObject(rawText)) as T;
            } finally {
              await rm(tmpDir, { recursive: true, force: true });
            }
          }

          if (runner === "dsh-headless") {
            const dshBin = resolveBinary("dsh", [
              "/opt/homebrew/bin/dsh",
              "/usr/local/bin/dsh",
            ]);
            const res = await executor({
              bin: dshBin,
              args: ["--profile", "headless", combinedPrompt],
              env: childEnv,
              timeoutMs,
            });
            return JSON.parse(extractJsonObject(res.stdout)) as T;
          }

          errors.push(`unknown runner "${runner}"`);
        } catch (err) {
          errors.push(`${runner}: ${(err as Error).message}`);
        }
      }

      throw new Error(
        `All host CLI LLM runners failed (${errors.join(" | ")})`,
      );
    },
  };
}
