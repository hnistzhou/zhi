---
name: zhi-remember
description: Save a confirmed user profile item or preference to profile/ (open-ended H2 sections), update active focus, or promote/distill a human-approved concept, decision, or playbook into zhi's curated LLM-Wiki.
---

# Zhi Remember (`/zhi-remember`)

Use when the user asks to remember a profile detail or preference, record an ongoing workstream, finalize an architectural decision, or promote a task/discussion into `wiki/`.

## Procedure

1. Identify the right `kind` and `scope`:
   - `profile`: durable user identity, role, long-term focus/goals, recurring tools/methods/environment (not limited to software engineering), personal background, or any custom dimension (`scope: "personal"`, writes to `profile/profile.md`).
   - `preference`: cross-project thinking/judgment rules, expression/format rules, collaboration boundaries, or any custom preference dimension (`scope: "personal"`, writes to `profile/preferences.md`).
   - `active`: ongoing multi-session focus (`working/active.md`).
   - `concept`, `decision`, `playbook`: curated LLM-Wiki page (`scope: "space:<slug>"` or `"personal"`).
2. **Open-ended `profile/` & `preferences/` conventions (not limited to default headings)**:
   - Run `zhi profile` (or read `profile/profile.md` / `profile/preferences.md`) when unsure what sections already exist.
   - Pass `section` to `zhi_remember` (or `--section` to `zhi profile add`) to place the entry under the matching existing H2 heading, **or create a new custom H2 heading freely** (e.g., `写作风格`, `决策准则`, `健康与作息`, `编码规范`).
   - Pass `on_demand: true` (or append `（on-demand）` to `section`) for sensitive or low-frequency personal background so it stays searchable via `zhi_read` without being injected into every A-tier startup prompt. Empty H2 sections cost 0 tokens at startup.
   - Write crisp, single-line final values/rules (`触发条件 → 执行规则`), do **not** repeat the entry title as a leading `# ` heading inside `content`, and avoid bare ages/snapshots that go stale (prefer birth year). **Never** add parenthetical derivation prose or confirmation quotes (e.g., write `1987`, NOT `约 1987（由…推算；用户确认是对的）`) — provenance is stored automatically in metadata comments and frontmatter `sources`. Use brief `（待确认）` only while unconfirmed, and drop it once confirmed.
3. **Promoting a `working/tasks/` entry (or deep discussion) into `wiki/` (Draft-First Quality Gate)**:
   - First read the original task (`zhi_read`) and its cited `raw:<id>` source if needed, and check existing pages in the target space (`zhi_search`) for `[[wikilinks]]` or duplicates.
   - **Draft first & wait for confirmation**: organize and present the complete proposed Wiki Markdown document (target `scope`, `kind`, `title`, `[[wikilinks]]`, and full structured body) to the user for review. **Do NOT write to `wiki/` until the user explicitly confirms or revises the draft.**
   - After user confirmation, call `zhi_remember` with the approved content, passing the old task ID in `supersedes` so the promoted task exits default search and avoids duplicate recall.
4. For simple explicit preferences/profile items/active items, call `zhi_remember` directly with a concise `title`, clean Markdown `content`, `kind`, `scope`, and optional `section` / `on_demand` (passing `supersedes` if replacing an older decision/page).
5. Confirm in 1 line where the entry was written (path, section if profile/preference, and ID).
