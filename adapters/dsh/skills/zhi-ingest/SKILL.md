---
name: zhi-ingest
description: Ingest an external article, URL, PDF, DOCX, or Markdown document into zhi's raw archive and immediately curate it into linked LLM-Wiki pages.
---

# Zhi Ingest (`/zhi-ingest`)

Use when the user provides an external URL, local document, or raw reference text to archive in `raw/` and distill into zhi's curated LLM-Wiki (`wiki/`).

## Procedure

1. Call `zhi_ingest` with `target` (local file path or URL) or `text`, plus optional `title` and `scope` (prefer an existing topic space like `space:ai-engineering` or `space:ai-research` when relevant).
2. Immediately curate the ingested source into `wiki/` using DSH's own model:
   - Call `zhi_status` with `action: "consolidate_prepare"` and `harness: "ingest"`.
   - If `inboxFiles` is non-empty, inspect `userPrompt` (including the active wiki catalog and existing spaces) and produce strictly valid JSON matching `jsonSchema`:
     - Extract structured `concept`, `decision`, or `playbook` items grounded strictly in the real `raw:<id>` from `rawIds`.
     - Prefer setting `update_target_id` to expand an existing active wiki page instead of spawning duplicate fragments.
     - Add `[[wikilinks]]` to related concepts in the same space when helpful.
   - Call `zhi_status` with `action: "consolidate_apply"`, `harness: "ingest"`, and `payload_json`.
   - If `remainingInboxCount > 0`, repeat until the ingest queue is clear.
3. Report the archived `raw:<id>` and the created or updated `wiki/` page paths.
