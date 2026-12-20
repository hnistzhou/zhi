---
name: zhi-remember
description: Save a confirmed personal preference/principle to profile/, or explicitly distill a completed task, decision, concept, or playbook directly into zhi's curated LLM-Wiki.
---

# Zhi Remember (`/zhi-remember`)

Use when the user asks to remember a preference/principle, finalize an architectural decision, or summarize the current task/discussion directly into `wiki/`.

## Procedure

1. Identify the right `kind` and `scope`:
   - `preference`, `interest`, `principle`: cross-project personal rules (`scope: "personal"`, writes to `profile/`).
   - `active`: short-term ongoing focus (`working/active.md`).
   - `concept`, `decision`, `playbook`: curated LLM-Wiki page (`scope: "space:<slug>"` or `"personal"`).
2. If updating or replacing an older decision/page, call `zhi_search` first to get its ULID and pass it in `supersedes` when appropriate.
3. Call `zhi_remember` with a concise `title`, structured Markdown `content`, `kind`, and `scope`.
4. Confirm in 1 line where the entry was written (path and ID).
