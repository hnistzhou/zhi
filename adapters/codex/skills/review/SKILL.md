---
name: review
description: Present a crisp, one-screen read-only review of pending zhi items (1-line topic + core conclusion per item) with a compact status footer at the end, then wait for the user to decide.
---

# Zhi Review (Codex)

Unified read-first review and decision-gated maintenance workflow for `zhi`.

## Phase 1: Concise Read-Only Report (NEVER Mutate Yet)

Unless the user explicitly requested a direct action in the same message (e.g., "直接沉淀", "暂停捕获", "恢复捕获") or this is an unattended scheduled run, **DO NOT run `consolidate_apply`, edit files, merge pages, or delete anything in Phase 1**.

### Data Collection (Read-Only)
1. Call `zhi_status` with `action: "dashboard"`, `action: "status"`, and `action: "doctor"` (call `action: "audit"` only if the user explicitly asks about recent recalls).
2. Rely on the dashboard excerpts first; only inspect a `.jsonl` or conflict file when the dashboard excerpt is genuinely unclear.

### Strict Brevity & Layout (Target: ≤ 18 lines total, one glance)
1. **待你 Review（置顶，仅展开非零项，每条严格 1–2 行）**：
   - **待沉淀会话（N）**：每条严格用 **1 行**写清：`[来源/空间] 主题 — 1 句核心结论（≤50 字）→ 建议去向`（不要展开多条要点或长段复述）。
   - **人工冲突 / 疑似重复 / 待晋升偏好 / 老化冷页**：仅当数量 > 0 时列出，每条严格 **1 行**（核心差异 + 建议选项）。
   - **近期日常任务（可升格进 Wiki）**：每条严格 **1 行**：`标题（空间，日期）— 1 句核心结论（≤45 字）`。
   - **所有 0 项合并为 1 行**：`其余均为 0（冲突 / 重复 / 偏好候选 / 待退休冷页）`。
2. **请选择下一步**（3–5 个简短编号选项，不写长括号解释），**停下来等用户决策**。
3. **库状态（放最底部，严格 1 行）**：`状态：捕获 active · 体检 7/7 OK · wiki X / tasks Y / daily Z / profile P / raw R`（仅当 `doctor` 有告警时另起 1 行说明异常）。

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
