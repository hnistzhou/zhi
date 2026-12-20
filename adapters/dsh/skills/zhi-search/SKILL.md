---
name: zhi-search
description: Search zhi personal memory, daily task history, and LLM-Wiki across spaces using hybrid BM25, vector RAG, and graph expansion.
---

# Zhi Search (`/zhi-search`)

Use when recalling prior decisions, historical tasks, cold wiki notes, or archived raw sources.

## Procedure

1. Call `zhi_search` with a concise `query` (and optional `scope`, `kind`, `top_k`, or `include_history: true` for superseded/retired items).
2. For relevant hits that need full details, call `zhi_read` with the hit's ULID or `raw:<id>` (calling `zhi_read` also refreshes hot-set telemetry for cold pages).
3. Follow `[[wikilinks]]` or provenance `sources` via `zhi_read` when deeper context is needed.
4. Synthesize the answer clearly and cite the exact file paths or IDs used.
