---
name: consolidate
description: Consolidate pending Antigravity sessions into zhi using Antigravity's own model (never sending conversations to another provider).
---

# Zhi In-Host Consolidation (Antigravity)

Use this skill when the user invokes `/zhi-consolidate`, responds to a pending-consolidation reminder, or runs an Antigravity recurring scheduled task.

## Procedure

1. Export pending Antigravity sessions with pre-archived `raw:<id>` references and existing profile candidates by calling `zhi_status`:
   - `action`: `"consolidate_prepare"`
   - `harness`: `"antigravity"`

2. If `inboxFiles` is empty, report that there are no pending Antigravity sessions and stop.

3. Using your own reasoning (do not delegate to another provider), inspect `userPrompt` and produce strictly valid JSON matching `jsonSchema`:
   - Daily sessions MUST NOT be written into `wiki/`. Extract ONLY `preference`, `interest`, `principle`, `active`, or `task` (stored in `profile/` and `working/` for A/B-tier recall) plus a concise `daily_summary`. Always set `update_target_id: null` and `supersedes: []`.
   - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
   - Reuse the exact candidate `title` when an observation matches an existing pending profile candidate.

4. Apply the extracted JSON through zhi's deterministic provenance gate, dual-channel wiki guard, and two-stage preference auto-promotion by calling `zhi_status`:
   - `action`: `"consolidate_apply"`
   - `harness`: `"antigravity"`
   - `payload_json`: your strictly valid JSON string
   If `remainingInboxCount > 0`, repeat from Step 1 for the next batch.

5. Report a brief 1–2 line summary of archived sessions, updated files, and any auto-promoted preferences.
