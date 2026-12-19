# Zhi Repository Guide

- Authority: read `docs/L1-constitution/constitution.md` (L1) and `docs/L2-design/` (L2: `product-design.md`, `system-architecture.md`, `knowledge-loop-and-scheduling.md`) before changing product behavior, architecture, storage formats, or adapter boundaries. Add new feature iterations under `docs/L3-features/` and sync any resulting global changes back to L2.
- Runtime: TypeScript (ESM) on Bun (`bun:sqlite` for derived index).
- Core purity: `packages/core` must never import any host adapter (`adapters/*`) or assume a hardcoded `~/.zhi` path—always go through `StorageBackend` and explicit store roots.
- Tests: every test must isolate its store root in a temporary directory (`mkdtemp`), never touching the user's real `~/.zhi`.
- Verification commands:
  - `bun test`
  - `bun run typecheck`
