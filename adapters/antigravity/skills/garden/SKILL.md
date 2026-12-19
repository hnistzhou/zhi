---
name: garden
description: Review zhi knowledge dashboard, reconcile conflicts, merge duplicate wiki fragments, and pin or retire aging pages.
---

# Zhi Knowledge Gardening (`/zhi-garden`)

Use this skill for periodic (biweekly or on-demand) knowledge-base curation.

## Procedure

1. Refresh and inspect the dashboard by calling `zhi_status` with `action: "dashboard"`.
2. Present a concise, red-flag-first summary to the user:
   - Unresolved conflicts in `staging/conflicts/`
   - High-similarity duplicate wiki pairs (`cosine >= 0.88`)
   - Recent 7-day additions worth spot-checking
   - Orphan cold pages approaching 365-day soft retirement
3. Ask the user which red-flag items to act on (or act immediately if they already specified):
   - **Merge duplicates**: read both pages via `zhi_read`, synthesize one canonical page via `zhi_remember` passing old IDs in `supersedes` (keeping all `raw:` sources intact).
   - **Reconcile conflicts**: compare the human-edited file with the `.proposed.md` in `staging/conflicts/`, keep human intent first, and delete the resolved conflict file once settled.
   - **Pin or retire**: call `zhi_forget` to retire unwanted pages or update `pinned: true` for enduring reference pages.
4. Refresh the dashboard one final time (`zhi_status(action="dashboard")`) and report what changed.
