import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DAILY_LABEL = "com.zhi.consolidate.daily";
export const WEEKLY_LABEL = "com.zhi.consolidate.weekly";

export interface ScheduleInstallOptions {
  homeDir: string;
  repoRoot: string;
  bunBin?: string | undefined;
  dailyHour?: number | undefined;
  weeklyDay?: number | undefined;
  weeklyHour?: number | undefined;
  launchAgentsDir?: string | undefined;
  loadWithLaunchctl?: boolean | undefined;
}

export interface ScheduleInstallResult {
  dailyPlist: string;
  weeklyPlist: string;
  dailySchedule: string;
  weeklySchedule: string;
  loaded: boolean;
}

export interface ScheduleStatus {
  dailyInstalled: boolean;
  weeklyInstalled: boolean;
  dailyPlist: string;
  weeklyPlist: string;
  launchdJobs: string[];
}

function xmlEscape(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveBun(override?: string): string {
  const candidates = [
    override,
    process.env.BUN_BIN,
    path.join(os.homedir(), ".bun/bin/bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ].filter((v): v is string => Boolean(v));

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "bun";
}

export function renderLaunchdPlist(params: {
  label: string;
  bunBin: string;
  cliEntry: string;
  homeDir: string;
  mode: "daily" | "weekly";
  hour: number;
  minute: number;
  weekday?: number | undefined;
  logFile: string;
}): string {
  const calendarLines = [
    ...(params.weekday !== undefined
      ? [
          "    <key>Weekday</key>",
          `    <integer>${params.weekday}</integer>`,
        ]
      : []),
    "    <key>Hour</key>",
    `    <integer>${params.hour}</integer>`,
    "    <key>Minute</key>",
    `    <integer>${params.minute}</integer>`,
  ].join("\n");

  const extraPath = [
    path.join(os.homedir(), ".bun/bin"),
    path.join(os.homedir(), ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(":");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(params.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(params.bunBin)}</string>
    <string>run</string>
    <string>${xmlEscape(params.cliEntry)}</string>
    <string>consolidate</string>
    <string>--${params.mode}</string>
    <string>--home</string>
    <string>${xmlEscape(params.homeDir)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(params.homeDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(extraPath)}</string>
    <key>ZHI_CAPTURE_DISABLED</key>
    <string>1</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
${calendarLines}
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(params.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(params.logFile)}</string>
  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>
`;
}

function defaultLaunchAgentsDir(): string {
  return path.join(os.homedir(), "Library/LaunchAgents");
}

function tryLaunchctl(args: string[]): string | null {
  try {
    return execFileSync("launchctl", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

export async function installSchedule(
  options: ScheduleInstallOptions,
): Promise<ScheduleInstallResult> {
  const agentsDir = options.launchAgentsDir ?? defaultLaunchAgentsDir();
  const bunBin = resolveBun(options.bunBin);
  const cliEntry = path.resolve(options.repoRoot, "packages/cli/src/bin.ts");
  const dailyHour = Math.max(0, Math.min(23, options.dailyHour ?? 23));
  const weeklyDay = Math.max(0, Math.min(6, options.weeklyDay ?? 0));
  const weeklyHour = Math.max(0, Math.min(23, options.weeklyHour ?? 23));
  const logsDir = path.join(options.homeDir, "staging/logs");

  await mkdir(agentsDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });

  const dailyPlist = path.join(agentsDir, `${DAILY_LABEL}.plist`);
  const weeklyPlist = path.join(agentsDir, `${WEEKLY_LABEL}.plist`);

  const dailyXml = renderLaunchdPlist({
    label: DAILY_LABEL,
    bunBin,
    cliEntry,
    homeDir: options.homeDir,
    mode: "daily",
    hour: dailyHour,
    minute: 0,
    logFile: path.join(logsDir, "consolidate-daily.log"),
  });

  const weeklyXml = renderLaunchdPlist({
    label: WEEKLY_LABEL,
    bunBin,
    cliEntry,
    homeDir: options.homeDir,
    mode: "weekly",
    hour: weeklyHour,
    minute: 30,
    weekday: weeklyDay,
    logFile: path.join(logsDir, "consolidate-weekly.log"),
  });

  await writeFile(dailyPlist, dailyXml, "utf8");
  await writeFile(weeklyPlist, weeklyXml, "utf8");

  let loaded = false;
  const shouldLoad = options.loadWithLaunchctl ?? process.platform === "darwin";
  if (shouldLoad) {
    tryLaunchctl(["unload", dailyPlist]);
    tryLaunchctl(["unload", weeklyPlist]);
    const r1 = tryLaunchctl(["load", "-w", dailyPlist]);
    const r2 = tryLaunchctl(["load", "-w", weeklyPlist]);
    loaded = r1 !== null && r2 !== null;
  }

  return {
    dailyPlist,
    weeklyPlist,
    dailySchedule: `daily at ${String(dailyHour).padStart(2, "0")}:00`,
    weeklySchedule: `weekday=${weeklyDay} at ${String(weeklyHour).padStart(2, "0")}:30`,
    loaded,
  };
}

export async function getScheduleStatus(
  launchAgentsDir?: string,
): Promise<ScheduleStatus> {
  const agentsDir = launchAgentsDir ?? defaultLaunchAgentsDir();
  const dailyPlist = path.join(agentsDir, `${DAILY_LABEL}.plist`);
  const weeklyPlist = path.join(agentsDir, `${WEEKLY_LABEL}.plist`);

  const dailyInstalled = existsSync(dailyPlist);
  const weeklyInstalled = existsSync(weeklyPlist);

  let launchdJobs: string[] = [];
  if (!launchAgentsDir && process.platform === "darwin") {
    const out = tryLaunchctl(["list"]) ?? "";
    launchdJobs = out
      .split("\n")
      .filter((l) => l.includes("com.zhi.consolidate"))
      .map((l) => l.trim());
  }

  return {
    dailyInstalled,
    weeklyInstalled,
    dailyPlist,
    weeklyPlist,
    launchdJobs,
  };
}

export async function uninstallSchedule(options?: {
  launchAgentsDir?: string | undefined;
  loadWithLaunchctl?: boolean | undefined;
}): Promise<{ removed: string[] }> {
  const agentsDir = options?.launchAgentsDir ?? defaultLaunchAgentsDir();
  const shouldUnload =
    options?.loadWithLaunchctl ?? process.platform === "darwin";
  const removed: string[] = [];

  for (const label of [DAILY_LABEL, WEEKLY_LABEL]) {
    const plist = path.join(agentsDir, `${label}.plist`);
    if (existsSync(plist)) {
      if (shouldUnload) {
        tryLaunchctl(["unload", "-w", plist]);
      }
      await unlink(plist).catch(() => {});
      removed.push(plist);
    }
  }

  return { removed };
}

export async function readPlistContent(plistPath: string): Promise<string> {
  return readFile(plistPath, "utf8");
}
