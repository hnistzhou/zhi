---
name: consolidate
description: Consolidate pending Codex sessions into zhi using Codex's own model.
---

# Zhi Consolidation (Codex)

Run source-affinity consolidation for pending Codex sessions:

```bash
ZHI_CAPTURE_DISABLED=1 zhi consolidate --daily --harness codex --json
```

If headless execution is unavailable and you want to consolidate directly inside the current session, run `--prepare --harness codex --json`, extract the JSON matching `jsonSchema`, and pipe it into `--apply --harness codex --json`.
