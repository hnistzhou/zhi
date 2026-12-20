# L2 知识闭环与调度架构（Knowledge Loop & Scheduling）

> 层级：L2 全局设计（随功能迭代定期维护）
> 上位约束：L1 [宪法与知识管理蓝图](../L1-constitution/constitution.md)（第 2、3、5、6、8、9、10、11 条）
> 关联文档：[产品设计](product-design.md) · [系统架构设计](system-architecture.md)
> 状态：当前生效（v1.1）

本文聚焦后台知识巩固的执行机制、来源亲和路由、宿主内沉淀协议与定时调度架构；产品层面的三档注入体验与偏好晋升规则见 [产品设计](product-design.md)。

---

## 1. 设计前提

1. **复用宿主自带大模型，不在本地安装 Chat LLM**：Embedding 使用本机 Ollama `bge-m3`（1024 维）；提取与巩固默认复用宿主自带模型，不要求用户另装本地大模型或强制额外 API Key（若用户显式配置 BYOK 则优先走 BYOK）。
2. **来源亲和，绝不跨厂商泄露**：原始对话默认仅交由产生该对话的宿主模型（或其显式配置的等价执行器）处理；单一宿主无额度或失败时，只保留该宿主队列，绝不阻塞其他宿主。
3. **定时任务无人值守**：不弹窗确认、不推送每日简报。

---

## 2. 来源亲和分桶路由（`HarnessLlmResolver`）

`staging/inbox/*.jsonl` 每条事件均带 `harness` 来源标签。`consolidate()` 按来源分桶独立执行并独立容错：

| 来源桶 | 默认执行器 | 行为与隔离规则 |
| :--- | :--- | :--- |
| **`codex`** | `codex-exec`（`codex exec --ephemeral --sandbox read-only --skip-git-repo-check --ignore-user-config --output-schema <tmp> -`） | 只处理 Codex 会话；若 Codex 无额度/超时，仅保留 `codex` inbox 供重试，记入 `failedHarnesses.codex` |
| **`opencode`** | `opencode-run`（`opencode run --archived --format json <prompt>`） | 只处理 OpenCode 会话，解析 NDJSON `type=text` 事件 |
| **`dsh`** | `in-host`（默认与 Antigravity 一致，避免依赖 `opencode` 或额外配 `headless` profile 凭证；高级用户可在 `config.yaml` 显式改为 `dsh-headless` 或 `opencode-run`） | `launchd` 保留队列不外发；下次在 DSH `Standard` 模式新开会话时注入 1 行提醒，由 DSH 内置模型完成沉淀 |
| **`antigravity`** | `in-host`（无独立无头问答 CLI） | `launchd` 保留队列不外发；下次打开 Antigravity 时注入 1 行提醒，由用户执行 `/zhi-review` 或配 Antigravity 定时任务 |
| **`ingest`**（手动 `zhi ingest` 的外部文档，无宿主归属） | `runners` 列表（默认 `["codex-exec", "opencode-run", "dsh-headless"]` 按本机可用顺序探测） | 仅处理无归属外部文档，**默认禁止**代跑其他宿主的原始对话（除非显式设 `allow_cross_provider_fallback: true`） |

> **跨宿主合并全部留在本地纯代码层**：各宿主只输出结构化 JSON 提案；跨会话偏好候选合并与双阶晋升（`Intl.Segmenter` 分词相似度 `>= 0.4` + 跨 ≥2 个独立会话）、`working/daily/` 拼接、冲突守卫与 SQLite/`bge-m3` 索引更新全部在本地确定性完成。

---

## 3. 宿主内沉淀两步协议（`in-host` Prepare / Apply）

对于 `in-host` 宿主（Antigravity、DSH）或任何希望在当前会话直接沉淀的场景，提供统一的 CLI 与 `zhi_status` 工具桥接：

1. **Prepare（准备批次）**：
   - 工具：`zhi_status(action="consolidate_prepare", harness="<name>")`
   - CLI：`ZHI_CAPTURE_DISABLED=1 zhi consolidate --prepare --harness <name> --json`
   - 行为：将该宿主待处理的 `inbox` 幂等归档为 `raw/<ulid>.raw.md`（按内容哈希去重），导出 `rawIds`、`userPrompt`、已有偏好候选列表与 `jsonSchema`，并写临时批次清单至 `staging/prepared/<harness>.json`（**此时不删 inbox**，中途取消零丢失）。
2. **宿主自身提取 JSON**：当前宿主模型阅读 `userPrompt`，严格按 `jsonSchema` 生成结构化 JSON，且每条仅引用本批真实存在的 `raw:<id>`。
3. **Apply（确定性校验与落盘）**：
   - 工具：`zhi_status(action="consolidate_apply", harness="<name>", payload_json="<json>")`
   - CLI：`ZHI_CAPTURE_DISABLED=1 zhi consolidate --apply --harness <name> --json`（stdin 读 JSON）
   - 行为：走与无人值守完全一致的确定性门禁、偏好晋升、人工编辑保护、Wiki 索引刷新、删除该宿主已处理的 `inbox` 文件并清理 `staging/prepared/<harness>.json`。

---

## 4. 防递归自污染与程序硬门禁

### 4.1 捕获质量与防递归护栏
1. **环境变量护栏**：`HostCliLlmRunner` 与 `zhi_status` 启动任何子进程时强制注入 `ZHI_CAPTURE_DISABLED=1`；所有 Hook 脚本与 `captureHookEvent` 入口首行命中即 0ms 跳过。
2. **只录人机可见正文**：
   - DSH 仅提取 `part.type === "text"`（丢弃 `reasoning` 思维链），每回合只保留用户输入与最后一条非空 `Assistant` 最终回复；
   - Codex / Antigravity 仅挂会话终结类 Hook（`Stop` / `PreCompact` / `SessionEnd`），不捕获 `PostToolUse` 原始工具输出，`captureHookEvent` 默认跳过 `role === "tool"`。
3. **元操作与纯命令噪音过滤**：跳过 `/zhi-review`、`/zhi-status`（及兼容旧名 `/zhi-garden`、`/zhi-consolidate`）、`zhi_status` 维护回合及纯机械单行命令（如 `git pull`、`ls`），同时绝不按短字数一刀切误杀单句偏好。
4. **存盘零常规截断 + 提取大窗口分批**：
   - `staging/inbox/` 与 `raw/` 完整保留常规长对话正文（仅设 200,000 字符极端防爆熔断，超限时头尾保留）；
   - 巩固提取层单会话上限 40,000 字符（超限时头尾保留），按 60,000 字符/批自动分批送审；非 Git 通用容器目录（`$HOME`、`Desktop`、`workspace` 等）归为 `personal`，并在提取 Prompt 中注入已有空间清单辅助准确归类。

### 4.2 确定性程序门禁（不盲信模型输出）
1. **双通道写入硬隔离（Session vs Ingest）**：
   - **自动会话通道**（`codex`、`opencode`、`dsh`、`antigravity` 等 `hook_event` 桶）：仅允许产出 `preference / interest / principle / active / task` 与 `daily_summary`（服务 A/B 档记忆与偏好晋升），**程序层硬禁止新建或修改 `wiki/`**；若模型违规输出 `concept / decision / playbook` 或携带 `update_target_id`，代码强制降级为 `working/tasks/` 新建条目（清空 `update_target_id`），绝不污染 `wiki/` 或制造人工编辑冲突。
   - **主动策展通道**（`ingest` 桶，来自 `zhi ingest` 主动导入的外部资料，或对话中用户显式调用 `zhi_remember`）：完整开放 `concept / decision / playbook`、Update-in-Place 与 `supersedes`，用于构建高质量 LLM-Wiki。
2. **强溯源校验**：每条输出必须携带本次输入中真实存在的 `raw:<id>`，伪造或缺失直接丢弃（宪法第 6 条）。
3. **人工优先保护**：改写类写入走 `writeDocumentAsAi`（冲突保留进 `staging/conflicts/`）；`profile/*.md` 新晋升偏好仅做尾部纯追加。
4. **单批写入限流**：单次最多新增/更新 15 篇文档、3 条自动晋升偏好，单条异常容错不中断整批。

---

## 5. 三级运行节拍与 macOS `launchd` 调度

| 节拍 | 触发方式 | 执行内容 | 是否调 Chat LLM |
| :--- | :--- | :--- | :--- |
| **1. 会话轻捕获** | 宿主 `Stop` / `PreCompact` / `SessionEnd` / `turn/end` Hook | 非阻塞写入 `staging/inbox/<harness>-<session>.jsonl` | **否**（0 延迟） |
| **2. 每日定时巩固（机器自动合并）** | macOS `launchd` 每天 **23:00**（睡眠唤醒自动补跑）；或手动 `zhi consolidate --daily [--harness <name>]` | 相当于自动代人执行常规合并：按来源分桶执行无头巩固，跳过 `in-host` 桶并记 `deferredHarnesses`；更新 `working/daily/`、`working/active.md`、`working/tasks/`、偏好候选池与增量索引；**所有人工编辑冲突一律保留在 `staging/conflicts/` 交由人通过 `/zhi-review` 决策** | **仅对有新数据的无头桶调用** |
| **3. 每周深度维护** | macOS `launchd` 每周日 **23:30**；或手动 `zhi consolidate --weekly` | 清理过期 TTL 条目、淘汰超 30 天单次候选、将超 365 天 0 召回且无入链的孤立冷页软标为 `retired`、检测高相似度重复候选对、刷新 `wiki/_dashboard.md`、轮转超 300 行的 `wiki/log.md` 至 `wiki/logs/log-YYYY-MM.md` | **否**（纯本地确定性规则；深度合并通过宿主内 `/zhi-review` 按需执行） |

### `launchd` 环境与管理
- **代理继承**：macOS `launchd` 默认不继承系统代理，`HostCliLlmRunner` 在无代理环境变量时自动通过 `scutil --proxy` 读取系统 HTTP/HTTPS 代理并注入子进程。
- **管理命令**：
  - `zhi schedule install [--daily-hour 23] [--weekly-day 0]`：写入并加载 `~/Library/LaunchAgents/com.zhi.consolidate.{daily,weekly}.plist`（带 `WorkingDirectory` 与 `ZHI_CAPTURE_DISABLED=1`，日志写 `~/.zhi/staging/logs/`）。
  - `zhi schedule status` / `zhi schedule uninstall`。

### 典型 `config.yaml` 配置

```yaml
models:
  extract:
    provider: host
    runners: ["codex-exec", "opencode-run", "dsh-headless"]
    harness_runners:
      codex: codex-exec
      opencode: opencode-run
      dsh: in-host
      antigravity: in-host
  consolidate:
    provider: host
    runners: ["codex-exec", "opencode-run", "dsh-headless"]
    harness_runners:
      codex: codex-exec
      opencode: opencode-run
      dsh: in-host
      antigravity: in-host
  embed:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model: bge-m3:latest

loop:
  first_turn_prerecall: true
  prerecall_min_score: 0.018
  prerecall_max_tokens: 600
  preference_auto_promote_count: 2
  candidate_ttl_days: 30
  daily_hour: 23
  weekly_day: 0
```
