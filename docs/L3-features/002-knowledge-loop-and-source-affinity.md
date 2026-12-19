# L3 功能需求：002 知识闭环、偏好自动晋升与来源亲和调度

> 层级：L3 功能需求（已交付归档）
> 状态：已交付
> 上位对齐：L1 [宪法](../L1-constitution/constitution.md) · L2 [产品设计](../L2-design/product-design.md) · L2 [知识闭环与调度架构](../L2-design/knowledge-loop-and-scheduling.md)

---

## 1. 背景与要解决的问题
MVP 跑通后，日常跨宿主使用仍存在三个闭环痛点：
1. 后台沉淀若统一把所有宿主的会话喂给单一无头 CLI（如 `codex exec`），会造成**原始对话跨厂商外泄**，且单一宿主无额度会连带拖垮全部宿主的沉淀。
2. 隐式偏好若一次观察就写入 `profile/preferences.md` 容易被一次性要求污染；若要求人工每日审批又过于打扰。
3. 任务中频繁调用记忆工具会拖慢节奏，需要把 90% 的读/写移出任务执行主循环。

## 2. 交付范围
1. **来源亲和分桶巩固（`HarnessLlmResolver` + `consolidate`）**：
   - 按 `staging/inbox/` 的 `harness` 标签分桶独立处理并独立容错；
   - 支持 `codex-exec`、`opencode-run`、`dsh-headless` 三种无头执行器与 `in-host` 模式；
   - 默认映射：`codex -> codex-exec`、`opencode -> opencode-run`、`dsh -> in-host`、`antigravity -> in-host`（保证无 `opencode` 或未配 DSH `headless` 凭证的用户开箱稳定）；
   - `launchd` 动态继承 macOS 系统代理（`scutil --proxy`）。
2. **宿主内沉淀两步协议与启动提醒**：
   - CLI `zhi consolidate --prepare / --apply --harness <name>` 与 `zhi_status(action="consolidate_prepare" | "consolidate_apply")` 工具桥接（零 `$PATH` 依赖）；
   - `assembleStartupContext` 对 `in-host` 宿主存在未沉淀会话（或无头宿主积压超 24 小时）时注入 1 行精简提醒；
   - 双重防递归护栏：`ZHI_CAPTURE_DISABLED=1` + 过滤包含 `consolidate_prepare`/`consolidate_apply` 的沉淀元回合。
3. **隐式偏好双阶自动晋升与三档注入**：
   - 候选池 `staging/candidates/profile.json` + 分词重叠度合并（`>= 0.4`），跨 ≥2 个独立会话自动静默晋升写入 `profile/preferences.md`（对人类主导的 `profile/*.md` 采用尾部无损纯追加）；
   - B 档首轮静默预召回（`zhi prerecall`，高置信阈值 + 600 token 上限 + 会话去重）与收紧的运行时工具触发提示；
   - `zhi schedule install / status / uninstall` 管理 macOS `launchd` 每日 23:00 / 每周日 23:30 无人值守任务。

## 3. 验收标准（已通过）
- `packages/pipeline/tests/loop.test.ts` 全量通过（覆盖分桶隔离、单桶失败不阻塞、`in-host` 延迟与 `--prepare`/`--apply` 跨宿主偏好晋升、启动提醒显隐、防递归、`launchd` plist 生成）；
- 实机验收案例 1（DSH Standard 启动提醒 → 宿主内沉淀 → 偏好自动晋升）与案例 2（OpenCode 无头自动消化 + Antigravity 零外泄延迟 + 宿主内完成沉淀）均已跑通。

## 4. 已同步回写的 L2 文档
- [L2-design/product-design.md](../L2-design/product-design.md)
- [L2-design/knowledge-loop-and-scheduling.md](../L2-design/knowledge-loop-and-scheduling.md)
