---
name: search
description: Search zhi personal memory and LLM-Wiki knowledge using hybrid BM25 + RAG + graph recall.
---

# Search Zhi

Call the `zhi_search` MCP tool with the user's question and optional filters (`scope`, `kind`, `top_k`, `include_history`).

`zhi_search` returns compact summaries first. If a hit looks relevant, call `zhi_read` with its `id` or `uri` to inspect the full page and graph links. Always verify historical memories against current files and user instructions.
