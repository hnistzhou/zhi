#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${ZHI_REPO_ROOT:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
MCP_ENTRY="$REPO_ROOT/packages/mcp/src/bin.ts"

if command -v zhi-mcp >/dev/null 2>&1; then
  exec zhi-mcp --harness antigravity
elif command -v bun >/dev/null 2>&1 && [ -f "$MCP_ENTRY" ]; then
  exec bun run "$MCP_ENTRY" --harness antigravity
else
  echo "zhi-mcp not found (install bun or set ZHI_REPO_ROOT)" >&2
  exit 1
fi
