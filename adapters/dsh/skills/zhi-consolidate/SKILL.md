---
name: zhi-consolidate
description: Consolidate pending DeepSeek Harness sessions into zhi using DSH's own model via zhi_status (never sending conversations to another provider).
---

# Zhi In-Host Consolidation (`/zhi-consolidate`)

Use this skill when consolidating pending DSH sessions manually or on a recurring DSH schedule.

## Procedure

1. Call `zhi_status` with `action: "consolidate_prepare"` and `harness: "dsh"`.
2. If `inboxFiles` is empty, report that there are no pending DSH sessions and stop.
3. Inspect `userPrompt` (including existing pending profile candidates) and produce strictly valid JSON matching `jsonSchema`:
   - Daily sessions MUST NOT be written into `wiki/`. Extract ONLY `preference`, `interest`, `principle`, `active`, or `task` (stored in `profile/` and `working/` for A/B-tier recall) plus a concise `daily_summary`. Always set `update_target_id: null` and `supersedes: []`.
   - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
   - Reuse the exact candidate `title` when an observation matches an existing pending profile candidate.
4. Call `zhi_status` with `action: "consolidate_apply"`, `harness: "dsh"`, and `payload_json` set to the JSON string. If `remainingInboxCount > 0`, repeat from Step 1 for the next batch.
5. Report a brief 1-2 line summary of archived sessions, updated files, and any auto-promoted preferences.
