<img src="assets/icon.svg" width="64" height="64" alt="">

# Zhi（知）

Local-first, cross-agent personal memory and knowledge management engine.

## Documentation

See [docs/README.md](docs/README.md) for the three-tier documentation structure:

- **L1 · Constitution** (rarely changes, highest authority):
  - [docs/L1-constitution/constitution.md](docs/L1-constitution/constitution.md)
- **L2 · Global Design** (maintained alongside feature iterations):
  - [docs/L2-design/product-design.md](docs/L2-design/product-design.md)
  - [docs/L2-design/system-architecture.md](docs/L2-design/system-architecture.md)
  - [docs/L2-design/knowledge-loop-and-scheduling.md](docs/L2-design/knowledge-loop-and-scheduling.md)
- **L3 · Feature Specs** (per-iteration PRDs & acceptance checklists):
  - [docs/L3-features/](docs/L3-features/) (template: [TEMPLATE.md](docs/L3-features/TEMPLATE.md))

## Quick Start

```bash
bun install
bun run typecheck
bun test

# Initialize ~/.zhi store
bun run zhi init
bun run zhi doctor
```

## Packages & Adapters

- `packages/core` — Domain types, ULID, Markdown/Frontmatter codec, `StorageBackend` (`LocalFsStorage`), PID locking, and Human-Wins conflict guard
- `packages/index-sqlite` — Derived SQLite WAL engine (`bun:sqlite` FTS5 Chinese/English BM25 + vector RAG + lightweight entity/wikilink graph + RRF currency ranking)
- `packages/pipeline` — Unified `SourceImporter` (text/md/html/docx/pdf), non-blocking hook capture, BYOK LLM consolidation, supersede/TTL decay, lint, and budgeted startup context assembly
- `packages/mcp` — Stdio JSON-RPC 2.0 MCP Server (`zhi_search`, `zhi_read`, `zhi_remember`, `zhi_ingest`, `zhi_forget`, `zhi_status`)
- `packages/cli` — `zhi` CLI & hook runner
- `adapters/antigravity`, `adapters/codex`, `adapters/dsh` — Thin host adapters verified by `tests/conformance`
