---
name: consolidate
description: Consolidate pending Antigravity sessions into zhi using Antigravity's own model (never sending conversations to another provider).
---

# Zhi In-Host Consolidation (Antigravity)

Use this skill when the user invokes `/zhi-consolidate`, responds to a pending-consolidation reminder, or runs an Antigravity recurring scheduled task.

## Procedure

1. Export pending Antigravity sessions with pre-archived `raw:<id>` references and existing profile candidates:
   ```bash
   ZHI_CAPTURE_DISABLED=1 zhi consolidate --prepare --harness antigravity --json
   ```
   (If `zhi` is not on `PATH`, run `ZHI_CAPTURE_DISABLED=1 bun run packages/cli/src/bin.ts consolidate --prepare --harness antigravity --json` from the zhi repo.)

2. If `inboxFiles` is empty, report that there are no pending Antigravity sessions and stop.

3. Using your own reasoning (do not delegate to another provider), inspect `userPrompt` and produce strictly valid JSON matching `jsonSchema`:
   - Extract only durable, private, high-signal knowledge (`preference`, `interest`, `principle`, `active`, `task`, `concept`, `decision`, `playbook`) plus a concise `daily_summary`.
   - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
   - Reuse the exact candidate `title` when an observation matches an existing pending profile candidate.

4. Apply the extracted JSON through zhi's deterministic provenance gate, two-stage preference auto-promotion, and Human-Wins conflict guard:
   ```bash
   ZHI_CAPTURE_DISABLED=1 zhi consolidate --apply --harness antigravity --json <<'EOF'
   <YOUR_JSON_HERE>
   EOF
   ```

5. Report a brief 1–2 line summary of archived sessions, updated files, and any auto-promoted preferences.
