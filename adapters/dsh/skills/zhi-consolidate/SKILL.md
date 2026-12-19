---
name: zhi-consolidate
description: Consolidate pending DeepSeek Harness sessions into zhi using DSH's own model via zhi_status (never sending conversations to another provider).
---

# Zhi In-Host Consolidation (`/zhi-consolidate`)

Use this skill when consolidating pending DSH sessions manually or on a recurring DSH schedule.

## Procedure

1. Call `zhi_status` with `action: "consolidate_prepare"` and `harness: "dsh"`.
2. If `inboxFiles` is empty, report that there are no pending DSH sessions and stop.
3. Inspect `userPrompt` (including existing pending profile candidates and active wiki catalog) and produce strictly valid JSON matching `jsonSchema`:
   - Extract only durable, private, high-signal knowledge (`preference`, `interest`, `principle`, `active`, `task`, `concept`, `decision`, `playbook`) plus a concise `daily_summary`.
   - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
   - Prefer setting `update_target_id` when expanding an existing active wiki page instead of creating a duplicate fragment.
   - Reuse the exact candidate `title` when an observation matches an existing pending profile candidate.
4. Call `zhi_status` with `action: "consolidate_apply"`, `harness: "dsh"`, and `payload_json` set to the JSON string.
5. Report a brief 1-2 line summary of archived sessions, updated files, and any auto-promoted preferences.
