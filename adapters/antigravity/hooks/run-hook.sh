#!/usr/bin/env bash
set -u
if [ "${ZHI_CAPTURE_DISABLED:-0}" = "1" ] || [ "${ZHI_CAPTURE_DISABLED:-}" = "true" ]; then
  exit 0
fi
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
EVENT="${1:-unknown}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${ZHI_REPO_ROOT:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
CLI_ENTRY="$REPO_ROOT/packages/cli/src/bin.ts"

if command -v zhi >/dev/null 2>&1; then
  exec zhi hook "$EVENT" --harness antigravity --json || exit 0
elif command -v bun >/dev/null 2>&1 && [ -f "$CLI_ENTRY" ]; then
  exec bun run "$CLI_ENTRY" hook "$EVENT" --harness antigravity --json || exit 0
fi
exit 0
