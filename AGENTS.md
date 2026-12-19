# Zhi Repository Guide

- Authority: read `docs/CONSTITUTION.md` (L1) and `docs/specs/01-system-architecture.md` (L2) before changing architecture, storage formats, or adapter boundaries.
- Runtime: TypeScript (ESM) on Bun (`bun:sqlite` for derived index).
- Core purity: `packages/core` must never import any host adapter (`adapters/*`) or assume a hardcoded `~/.zhi` path—always go through `StorageBackend` and explicit store roots.
- Tests: every test must isolate its store root in a temporary directory (`mkdtemp`), never touching the user's real `~/.zhi`.
- Verification commands:
  - `bun test`
  - `bun run typecheck`
