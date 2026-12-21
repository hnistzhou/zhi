---
name: review
description: Automatically consolidate conflict-free pending Codex sessions and show a concise summary, while pausing for human decision on any conflicts, duplicate wiki pairs, or retiring pages, with a 1-line status footer.
---

# Zhi Review (Codex)

Auto-merge everything conflict-free, and surface only conflicts or human-judgment items for decision.

## Step 1: Auto-Consolidate Conflict-Free Queues

1. If the user explicitly asked to pause/resume capture, call `zhi_status(action="pause"|"resume")` and confirm concisely.
2. Call `zhi_status` with `action: "consolidate_prepare"` and `harness: "codex"` (or run `ZHI_CAPTURE_DISABLED=1 zhi consolidate --daily --harness codex --json` if headless consolidation is preferred).
3. If `inboxFiles` is non-empty:
   - Inspect `userPrompt` and produce strictly valid JSON matching `jsonSchema`:
     - Daily sessions MUST NOT be written into `wiki/`. Extract ONLY `preference`, `profile`, `active`, or `task` (stored in `profile/` and `working/` for A/B-tier recall) plus a concise `daily_summary`. Always set `update_target_id: null` and `supersedes: []`.
     - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
     - Reuse exact candidate `title` when matching an existing pending profile candidate.
     - For `profile` / `preference` items, check the existing active profile/preferences summary in `userPrompt` first: set `profile_op: "reinforce"` when confirming an already-active entry (never duplicate it), `"add"` for a new item, `"update"` for changing an existing confirmed value, or `"conflict"` if contradicting an existing rule. Choose an existing H2 `section` or create a natural custom H2 heading freely (not limited to default sections; append `（on-demand）` for sensitive/low-frequency personal background).
   - Call `zhi_status` with `action: "consolidate_apply"`, `harness: "codex"`, and `payload_json`.
   - If `remainingInboxCount > 0`, repeat until the queue is clear.
   - Note: Human-edited files are automatically protected by zhi's Human-Wins guard (any conflicting AI proposal is diverted to `staging/conflicts/` without overwriting human edits).

## Step 2: Refresh Dashboard & Branch on Conflicts

1. Call `zhi_status` with `action: "dashboard"`, `action: "status"`, and `action: "doctor"`.
2. **Concise output layout (target ≤ 15 lines)**:
   - **已自动合并摘要**：用 1–3 行简明列出本次自动沉淀的会话/任务与写入路径（若本次无待沉淀会话，写 `本次无新增待沉淀会话`）。
   - **有冲突 / 需你决策的部分（仅当存在时展开）**：
     - **人工编辑冲突（`staging/conflicts/`）**：读取原文件与 `.proposed.md`，每条用 1–2 行说明差异并给出选项（保留人工 / 合并指定改动 / 丢弃提案），**等待用户拍板，绝不擅自覆盖**。
     - **疑似重复 Wiki 页对（`cosine >= 0.88`）或即将软退休冷页**：每条 1 行说明并交由用户决定是否合并/钉选；若用户要恢复已归档条目，调用 `zhi_status(action="restore", target="<id|uri|path>")` 一键恢复。
     - **待重压缩精简项（`compactionCandidatesCount > 0`）**：若 `profile/profile.md`、`profile/preferences.md` 或单篇 Wiki 超过 token/更新次数阈值，每条 1 行标出路径与 token 数请用户确认；用户确认后生成精简版并调用 `zhi_status(action="compact", target="<path>", content="<compacted-md>")`（系统自动将压缩前全文备份至 `raw/` 并写入 `sources`）。
   - **无任何冲突与红灯项时**：直接完成汇报，不反问确认（若近 14 天有新 `working/tasks/`，可用 1 行顺带提示“如需将某条任务升格进 Wiki 可直接告知”；当用户提出升格某条 task 时，**必须先读原 task 及必要 `raw:` 溯源，整理出完整 Wiki 文档草稿含目标空间/类型/双链，待用户确认后再调 `zhi_remember` 写入并将原 task 传入 `supersedes`**，绝不未经审阅直接落盘）。
   - **底部状态（严格 1 行）**：`状态：捕获 active · 体检 7/7 OK · wiki X / tasks Y / daily Z / profile P / raw R`（仅当 `doctor` 有告警时另起 1 行说明）。
