---
name: zhi-status
description: Inspect zhi store counts, doctor health, dashboard red-flag summary, recent recall audit log, or pause/resume automatic capture (read-only overview without mutating knowledge).
---

# Zhi Status (`/zhi-status`)

Use for a quick read-only check of zhi health and status, or to pause/resume automatic capture.

## Procedure

1. For a general status check, call `zhi_status` with `action: "status"` and `action: "doctor"` (and `action: "audit"` if the user asks what was recently recalled).
2. Report concisely:
   - Capture state (`active` / `paused`) and document counts (`raw`, `profile`, `daily`, `tasks`, `wiki`).
   - Pending queues (`inbox`, `conflicts`) and any `doctor` warnings.
   - If there are pending `inbox` sessions or unresolved `conflicts`, suggest running `/zhi-review` to process them.
3. If the user asks to pause or resume automatic capture, call `zhi_status` with `action: "pause"` (with optional `reason`) or `action: "resume"`, and confirm the new state.
