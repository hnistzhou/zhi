<img src="assets/icon.svg" width="64" height="64" alt="">

# Zhi（知）

Local-first, cross-agent personal memory and knowledge management engine.

## Documentation

- **Constitution & Blueprint (L1)**: [docs/CONSTITUTION.md](docs/CONSTITUTION.md)
- **System Architecture (L2)**: [docs/specs/01-system-architecture.md](docs/specs/01-system-architecture.md)
- **End-to-End Acceptance Guide**: [docs/E2E-ACCEPTANCE.md](docs/E2E-ACCEPTANCE.md)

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
