---
name: zhi-garden
description: Review the zhi knowledge dashboard, compare staging/conflicts proposals against human-edited files, merge duplicate fragments, and pin or retire aging pages.
---

# Zhi Knowledge Gardening (`/zhi-garden`)

Use this skill for knowledge-base review, conflict reconciliation, or duplicate cleanup in DeepSeek Harness.

## Procedure

1. Call `zhi_status` with `action: "dashboard"` to refresh and inspect `~/.zhi/wiki/_dashboard.md`.
2. Present a concise, red-flag-first summary to the user:
   - Unresolved conflicts in `staging/conflicts/`
   - High-similarity duplicate wiki pairs (`cosine >= 0.88`)
   - Recent 7-day additions worth spot-checking
   - Orphan cold pages approaching 365-day soft retirement
3. If the user asks to review conflicts, read both the human-edited target file (e.g. `~/.zhi/working/active.md`) and each `.proposed.md` in `~/.zhi/staging/conflicts/`, present the concrete differences clearly, and **wait for the user's decision** before deleting, merging, or modifying any conflict file.
4. On user confirmation:
   - Merge duplicates via `zhi_remember` with old IDs in `supersedes` (preserving `raw:` provenance);
   - Reconcile conflicts keeping human edits authoritative;
   - Retire unwanted entries via `zhi_forget` or set `pinned: true` on enduring entries.
5. Call `zhi_status` with `action: "dashboard"` again to confirm the updated status.
