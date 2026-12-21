---
name: zhi-remember
description: Save a confirmed user profile item or preference to profile/, update active focus, or promote/distill a human-approved concept, decision, or playbook into zhi's curated LLM-Wiki.
---

# Zhi Remember (`/zhi-remember`)

Use when the user asks to remember a profile detail or preference, record an ongoing workstream, finalize an architectural decision, or promote a task/discussion into `wiki/`.

## Procedure

1. Identify the right `kind` and `scope`:
   - `profile`: user identity, primary tech stack, and long-term interest areas (`scope: "personal"`, writes to `profile/profile.md`).
   - `preference`: cross-project collaboration rules, response style, and working principles (`scope: "personal"`, writes to `profile/preferences.md`).
   - `active`: ongoing multi-session focus (`working/active.md`).
   - `concept`, `decision`, `playbook`: curated LLM-Wiki page (`scope: "space:<slug>"` or `"personal"`).
2. **Promoting a `working/tasks/` entry (or deep discussion) into `wiki/` (Draft-First Quality Gate)**:
   - First read the original task (`zhi_read`) and its cited `raw:<id>` source if needed, and check existing pages in the target space (`zhi_search`) for `[[wikilinks]]` or duplicates.
   - **Draft first & wait for confirmation**: organize and present the complete proposed Wiki Markdown document (target `scope`, `kind`, `title`, `[[wikilinks]]`, and full structured body) to the user for review. **Do NOT write to `wiki/` until the user explicitly confirms or revises the draft.**
   - After user confirmation, call `zhi_remember` with the approved content, passing the old task ID in `supersedes` so the promoted task exits default search and avoids duplicate recall.
3. For simple explicit preferences/profile items/active items, call `zhi_remember` directly with a concise `title`, structured Markdown `content`, `kind`, and `scope` (passing `supersedes` if replacing an older decision/page).
4. Confirm in 1 line where the entry was written (path and ID).
