---
name: review
description: Present substantive, decision-ready zhi review items first (pending sessions with key takeaways, conflicts, duplicates, recent tasks for wiki promotion) while staying strictly read-only, put a compact store status summary at the end, and wait for the user to decide.
---

# Zhi Review (Codex)

Unified read-first review and decision-gated maintenance workflow for `zhi`.

## Phase 1: Read-Only Full Report (NEVER Mutate Yet)

Unless the user explicitly requested a direct action in the same message (e.g., "直接沉淀", "暂停捕获", "恢复捕获") or this is an unattended scheduled run, **DO NOT run `consolidate_apply`, edit files, merge pages, or delete anything in Phase 1**.

### Data Collection (Read-Only)
1. Call `zhi_status` with `action: "dashboard"`, `action: "status"`, and `action: "doctor"` (also `action: "audit"` only if the user asks about recent recalls).
2. **Enrich non-zero items before replying so the user has enough information to decide**:
   - **Pending `staging/inbox/*.jsonl`**: If the dashboard excerpt is too brief to judge the actual substance, read `~/.zhi/staging/inbox/<file>.jsonl` directly (read-only) and distill **2–4 concrete takeaways** plus a **recommended action** (e.g., digest into `working/tasks/` + `daily`, or if it summarizes an external article/PDF, also note whether `$zhi:ingest` into `wiki/` makes sense).
   - **Human conflicts (`staging/conflicts/*`)**: Read both the original file and `.proposed.md` to summarize the concrete diff.
   - **Duplicate wiki pairs (`cosine >= 0.88`)**: Compare both pages via `zhi_read` and summarize what overlaps vs differs.
   - **Recent `working/tasks/*.md` (last 14 days)**: Show a **2–3 sentence substantive summary** of each task's conclusions (read via `zhi_read` if the dashboard excerpt isn't enough) and state whether it looks worth promoting into `wiki/`.

### Strict Output Layout (Review First, Status Last)
1. **待你 Review 的具体内容（置顶，仅展开非零项）**：
   - 只展开数量 > 0 的项（待沉淀会话、待晋升偏好候选、人工编辑冲突、疑似重复页对、近期可升格任务、即将软退休冷页），每项给出**足够拍板的实质内容摘要与建议处理方式**。
   - 所有数量为 0 的巡检项**合并成 1 行收尾**（例如：`其余巡检项均为 0（人工冲突 0 · 重复页 0 · 偏好候选 0 · 待退休冷页 0）`），不要逐项占篇幅写“无”。
2. **请选择下一步操作**：
   - 仅基于当前实际存在的可执行项列出简明编号选项（例如：`1. 沉淀待处理会话到 working/profile`、`2. 将 <任务名> 升格进 wiki`、`3. 处理冲突/合并重复`、`4. 暂停/恢复自动捕获`、`5. 暂不处理`），**停下来等待用户决策**。
3. **附：知识库状态（放最后，精简 2–3 行）**：
   - 1–2 行汇总捕获状态（`active`/`paused`）、各层计数（`wiki` / `tasks` / `daily` / `profile` / `raw`）、索引规模与体检结果（全绿时只写 `doctor 7/7 OK`，有 warn/error 时才展开异常项）。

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
