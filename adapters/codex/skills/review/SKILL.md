---
name: review
description: Inspect zhi store status, doctor health, concrete pending sessions, preference candidates, conflicts, duplicates, and recent tasks first (read-only), then ask the user to decide what actions to execute.
---

# Zhi Review (Codex)

Unified read-first inspection and decision-gated maintenance workflow for `zhi`.

## Phase 1: Read-Only Full Report (NEVER Mutate Yet)

Unless the user explicitly requested a direct action in the same message (e.g., "直接沉淀", "暂停捕获", "恢复捕获") or this is an unattended scheduled run, **DO NOT run `consolidate_apply`, edit files, merge pages, or delete anything in Phase 1**.

1. Call `zhi_status` with `action: "status"`, `action: "doctor"`, and `action: "dashboard"` (also `action: "audit"` if the user asks about recent recalls).
2. Present a concrete, item-level overview (never bare counts alone):
   - **状态与体检**：捕获状态（`active`/`paused`）、各层文档数量（`raw`、`profile`、`daily`、`tasks`、`wiki`）、`doctor` 健康检查结果。
   - **待沉淀队列（`staging/inbox/`）**：列出每条待处理会话的来源宿主、作用域、轮数、日期和主题预览，让用户一眼判断是否值得沉淀。
   - **待晋升偏好候选**：列出已观察到的候选偏好标题、次数与内容。
   - **人工编辑冲突（`staging/conflicts/`）**：若有冲突，读取原文件与 `.proposed.md` 给出简明差异摘要。
   - **疑似重复 Wiki 页对（`cosine >= 0.88`）**：列出具体两篇标题与相似度。
   - **近期日常任务（`working/tasks/`，近 14 天）**：列出具体标题与空间，方便用户判断是否把某条升格进 `wiki/`。
   - **即将软退休的孤立冷页**：列出具体页面标题与静默天数。
3. **在回复末尾给出清晰编号的决策选项**（仅列出当前实际存在的可执行项，例如：`1. 沉淀待处理会话到 working/profile`、`2. 逐条处理冲突/合并重复页`、`3. 将指定任务升格进 wiki`、`4. 暂停/恢复自动捕获`、`5. 暂不处理`），**停下来等待用户决策**。

## Phase 2: Execute Only Approved Actions

Once the user confirms (or when explicitly running an unattended scheduled digest):

- **沉淀待处理会话（`codex` 队列）**：
  1. Call `zhi_status` with `action: "consolidate_prepare"` and `harness: "codex"` (or run `ZHI_CAPTURE_DISABLED=1 zhi consolidate --daily --harness codex --json` if headless consolidation is preferred).
  2. Inspect `userPrompt` and produce strictly valid JSON matching `jsonSchema`:
     - Daily sessions MUST NOT be written into `wiki/`. Extract ONLY `preference`, `interest`, `principle`, `active`, or `task` (stored in `profile/` and `working/` for A/B-tier recall) plus a concise `daily_summary`. Always set `update_target_id: null` and `supersedes: []`.
     - Every item MUST cite at least one real `raw:<id>` from `rawIds` in `sources`.
     - Reuse exact candidate `title` when matching an existing pending profile candidate.
  3. Call `zhi_status` with `action: "consolidate_apply"`, `harness: "codex"`, and `payload_json`. If `remainingInboxCount > 0`, repeat until the queue is clear.
- **处理冲突 / 合并重复 / 任务升格进 Wiki / 钉选或淘汰 / 暂停恢复捕获**：严格按用户拍板的选项执行，绝不未经同意覆盖人工编辑。
