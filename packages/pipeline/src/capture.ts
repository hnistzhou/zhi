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

const MAX_EVENT_CHARS = 2500;

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "default";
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

    // Do not re-capture in-host consolidation meta-turns back into staging/inbox/
    if (
      trimmed.includes("consolidate_prepare") &&
      trimmed.includes("consolidate_apply")
    ) {
      return { captured: false, skippedReason: "consolidation_meta_turn" };
    }

    const truncated =
      trimmed.length > MAX_EVENT_CHARS
        ? `${trimmed.slice(0, MAX_EVENT_CHARS)}…[truncated]`
        : trimmed;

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
      text: truncated,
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
