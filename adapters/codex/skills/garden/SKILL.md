---
name: garden
description: Review zhi knowledge dashboard, reconcile conflicts, merge duplicate wiki fragments, and pin or retire aging pages.
---

# Zhi Knowledge Gardening (`/zhi-garden`)

1. Call `zhi_status` with `action: "dashboard"` to refresh and read `wiki/_dashboard.md`.
2. Summarize red flags first: unresolved conflicts, suspected duplicate fragment pairs, recent 7-day pages, and upcoming 365-day soft retirements.
3. With user confirmation:
   - Merge duplicate pages via `zhi_remember` with `supersedes` (preserving `raw:` provenance);
   - Reconcile `staging/conflicts/` while preserving human edits;
   - Retire unwanted entries via `zhi_forget` or mark enduring entries `pinned: true`.
4. Call `zhi_status` with `action: "dashboard"` again to confirm a clean dashboard.
