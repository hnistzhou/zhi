import type { ScopeRef, ZhiStore } from "@zhi/core";

export interface HookCaptureEvent {
  harness: string;
  event: string;
  sessionId: string;
  scope: ScopeRef;
  role?: "user" | "assistant" | "tool" | "system" | undefined;
  toolName?: string | undefined;
  text: string;
  timestamp?: string | undefined;
}

export interface HookCaptureResult {
  captured: boolean;
  inboxPath?: string | undefined;
  skippedReason?: string | undefined;
}

/**
 * Extreme safety fuse only (200K chars ≈ ~300–600KB) to protect JSONL/IPC against
 * accidental megabyte log pastes. Normal long conversations (1K–50K+ chars) are
 * stored completely untruncated so raw provenance never loses conclusions.
 */
const MAX_SAFETY_EVENT_CHARS = 200_000;
const SAFETY_HEAD_CHARS = 40_000;
const SAFETY_TAIL_CHARS = 159_000;

const MAINTENANCE_SLASH_RE =
  /^(?:User:\s*)?`?\/zhi[-:](?:review|status|garden|consolidate|doctor|pause|resume)\b/i;

const TRIVIAL_SHELL_CMD_RE =
  /^(?:git\s+(?:pull|push|status|fetch|diff|log|branch|checkout|switch|stash)(?:\s+\S+)*|ls(?:\s+[-\w./]+)*|pwd|clear|cd(?:\s+\S+)?)$/i;

const PHATIC_FILLER_RE =
  /^(?:ok|okay|yes|no|y|n|thanks?|thx|好的|好|行|嗯|收到|继续|谢谢|可以)[.!。！？\s]*$/i;

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "default";
}

function splitTurnParts(text: string): { userPart: string; assistantPart: string } {
  const userMatch = /^User:\s*([\s\S]*?)(?:\n\nAssistant:\s*([\s\S]*))?$/.exec(text);
  if (userMatch) {
    return {
      userPart: (userMatch[1] ?? "").trim(),
      assistantPart: (userMatch[2] ?? "").trim(),
    };
  }
  return { userPart: text.trim(), assistantPart: "" };
}

function classifySkippedTurn(trimmed: string, role?: string): string | null {
  if (role === "tool") {
    return "tool_event";
  }

  // Never re-capture zhi's own maintenance / consolidation / dashboard meta-turns
  if (
    (trimmed.includes("consolidate_prepare") &&
      trimmed.includes("consolidate_apply")) ||
    trimmed.includes("# Zhi Knowledge Dashboard")
  ) {
    return "maintenance_meta_turn";
  }

  const { userPart, assistantPart } = splitTurnParts(trimmed);
  const firstUserLine = userPart.split("\n")[0]?.trim() ?? "";

  if (
    MAINTENANCE_SLASH_RE.test(firstUserLine) ||
    /(?:运行|执行|跑|查看)\s*`?\/zhi[-:](?:review|status|garden|consolidate)\b/i.test(firstUserLine)
  ) {
    return "maintenance_meta_turn";
  }

  // Skip pure mechanical shell commands (e.g. "git pull") with no knowledge signal,
  // while preserving short high-signal user preferences/decisions.
  if (userPart && !userPart.includes("\n") && TRIVIAL_SHELL_CMD_RE.test(userPart)) {
    return "low_signal_command";
  }

  // Skip pure phatic filler only when there is no substantial assistant answer attached
  if (
    userPart &&
    !userPart.includes("\n") &&
    PHATIC_FILLER_RE.test(userPart) &&
    assistantPart.length < 300
  ) {
    return "low_signal_filler";
  }

  return null;
}

function applySafetyCap(text: string): string {
  if (text.length <= MAX_SAFETY_EVENT_CHARS) {
    return text;
  }
  return `${text.slice(0, SAFETY_HEAD_CHARS)}\n\n…[middle truncated for safety]…\n\n${text.slice(-SAFETY_TAIL_CHARS)}`;
}

/**
 * Lightweight, lock-free local inbox capture for host lifecycle hooks.
 * Enforces Constitution Rule 8 (Non-blocking, Fail-Open) and Rule 3 (Pause support).
 */
export async function captureHookEvent(
  store: ZhiStore,
  event: HookCaptureEvent,
): Promise<HookCaptureResult> {
  try {
    // Hard anti-recursion guard (Spec 02 §4.2): never capture events emitted by zhi's own headless runners
    if (
      process.env.ZHI_CAPTURE_DISABLED === "1" ||
      process.env.ZHI_CAPTURE_DISABLED === "true"
    ) {
      return { captured: false, skippedReason: "capture_disabled_env" };
    }

    if (!(await store.isInitialized())) {
      return { captured: false, skippedReason: "store_not_initialized" };
    }

    const [state, config] = await Promise.all([
      store.getState(),
      store.getConfig(),
    ]);

    if (state.paused || !config.capture.enabled) {
      return { captured: false, skippedReason: "paused" };
    }

    const trimmed = event.text.trim();
    if (!trimmed) {
      return { captured: false, skippedReason: "empty" };
    }

    const skipReason = classifySkippedTurn(trimmed, event.role);
    if (skipReason) {
      return { captured: false, skippedReason: skipReason };
    }

    const storedText = applySafetyCap(trimmed);

    const harness = sanitizeSegment(event.harness);
    const session = sanitizeSegment(event.sessionId);
    const inboxPath = `staging/inbox/${harness}-${session}.jsonl`;

    const payload = {
      type: "hook_event",
      harness: event.harness,
      event: event.event,
      sessionId: event.sessionId,
      scope: event.scope,
      role: event.role ?? "system",
      toolName: event.toolName ?? null,
      text: storedText,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };

    await store.storage.append(inboxPath, JSON.stringify(payload));
    return { captured: true, inboxPath };
  } catch (err) {
    // Fail-open: never crash or block host agent
    return {
      captured: false,
      skippedReason: `fail_open:${(err as Error).message}`,
    };
  }
}
