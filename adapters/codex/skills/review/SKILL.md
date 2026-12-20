---
name: review
description: Organize pending Codex sessions into working/ and profile/, refresh the knowledge dashboard, and walk through human decisions (conflicts, duplicate merges, promoting tasks to wiki, pinning or retiring aging pages).
---

# Zhi Review (Codex)

Use to consolidate pending sessions and review the zhi knowledge base in one coherent workflow.

## Step 1: Digest Pending Queues

1. Call `zhi_status` with `action: "consolidate_prepare"` and `harness: "codex"` (or run `ZHI_CAPTURE_DISABLED=1 zhi consolidate --daily --harness codex --json` if headless consolidation is preferred).
2. If `inboxFiles` is non-empty:
   - Inspect `userPrompt` (including existing pending profile candidates) and produce strictly valid JSON matching `jsonSchema`:
     - Daily sessions MUST NOT be written into `wiki/`. Extract ONLY `preference`, `interest`, `principle`, `active`, or `task` (stored in `profile/` and `working/` for A/B-tier recall) plus a concise `daily_summary`. Always set `update_target_id: null` and `supersedes: []`.
     - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
     - Reuse the exact candidate `title` when an observation matches an existing pending profile candidate.
   - Call `zhi_status` with `action: "consolidate_apply"`, `harness: "codex"`, and `payload_json`.
   - If `remainingInboxCount > 0`, repeat Step 1 for the next batch.
3. If the user explicitly asked for **silent/digest-only** mode, summarize what was archived/updated and stop here.

## Step 2: Dashboard Review & Human Decisions

1. Call `zhi_status` with `action: "dashboard"` to refresh `wiki/_dashboard.md` and inspect red flags:
   - **人工编辑冲突 (`staging/conflicts/`)**: Read both the original file and each `.proposed.md`, show a concise diff, and ask the user whether to keep human version, merge selected additions, or discard the proposal. Never overwrite human edits without approval.
   - **疑似重复页对 (`cosine >= 0.88`)**: Compare both pages via `zhi_read` and propose merging into one canonical page while marking the redundant fragment superseded via `zhi_remember(supersedes=...)` or `zhi_forget`.
   - **高价值任务升格进 Wiki**: If recent `working/tasks/*.md` contain durable insights worth curating into `wiki/`, list them and ask whether to promote via `zhi_remember`.
   - **即将软退休孤立冷页 (未来 14 天内)**: Ask whether to pin important pages (`pinned: true`) or let them soft-retire cleanly.
2. If all red flags are zero, report the clean dashboard summary concisely and stop.
