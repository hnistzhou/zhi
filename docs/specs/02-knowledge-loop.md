# L2 知识闭环与调度设计（Knowledge Loop & Scheduling）

> 对齐宪法：[docs/CONSTITUTION.md](../CONSTITUTION.md)（第 2、3、4、5、6、7、8、9、10、11 条）
> 前置架构：[docs/specs/01-system-architecture.md](01-system-architecture.md)
> 状态：定稿 v1.1（来源亲和分桶提取 + 宿主内手动/定时沉淀桥接）

---

## 1. 设计目标与前提

本设计解决三个核心问题：**何时注入上下文、如何尽量不打扰任务执行、以及如何无人值守完成每日知识沉淀与偏好演进**。

已确认的两项硬前提：
1. **复用宿主自带大模型，不在本地安装 Chat LLM**：Embedding 使用本机 Ollama `bge-m3`；所有提取、摘要与巩固推理直接复用已登录的宿主自带模型（不要求用户另装本地大模型，也不强制额外 API Key；若用户显式配置了 BYOK 则尊重配置）。
2. **定时任务完全无人值守**：不需要人工确认触发，也不生成或弹出“每日简报”。

---

## 2. 上下文注入与工具触发策略

目标：**把 90% 的读/写移出任务执行主循环**，让 Agent 在干活时尽量不频繁调用 `zhi` 工具，同时不漏关键偏好和近期上下文。

### 2.1 三档注入机制

| 档位 | 内容 | 时机与执行者 | 预算与边界 |
| :--- | :--- | :--- | :--- |
| **A. 启动强制注入**（底盘） | ① `profile/preferences.md` + `principles.md`<br>② `working/active.md`（未过期项）<br>③ 今天 + 昨天 `working/daily/` 的 3–5 行摘要<br>④ 当前空间 `wiki/spaces/<slug>/_index.md` 的**纯标题目录**（无正文）<br>⑤ 若当前宿主存在待沉淀的未处理会话（如无无头 CLI 的 `antigravity`，或上次后台失败的同源队列），附 1 行精简提醒 | 新会话开始 / Compaction 后，由宿主 Hook 或插件**强制注入一次**进系统提示词 | 硬上限 `≤ 1500 tokens`；只靠第 ④ 项目录地图让 Agent 知道“库里有什么”，不灌正文 |
| **B. 首轮静默预召回**（兜底） | 用用户的第一条实质任务消息做一次极快（`< 400ms`）混合检索，只取超过高置信阈值的 Top-3 摘要卡片 | 仅首轮由宿主插件静默注入上下文，**不消耗 Agent 工具调用** | 硬上限 `≤ 600 tokens`；低于置信阈值不注入；同一会话已注入 ID 去重 |
| **C. 任务中按需调工具**（`zhi_search` / `zhi_read`） | 完整 Wiki 页、历史演进、导入资料原文与双链展开 | 仅命中下方触发点时由 Agent 主动调用 | 渐进展开，用多少读多少 |

### 2.2 严格限定运行时工具触发点

将以下约束直接写入各宿主工具描述与 Skill 引导，避免 Agent 动不动调用 `zhi`：

- **允许调用 `zhi_search` / `zhi_read` 的 4 个场景**：
  1. 用户明确提到历史或外部资料（如“之前怎么定的”“上次那个报错”“我导入的那篇文章”）；
  2. 启动目录 `_index.md` 里明确列着和当前任务强相关的页面，需要 `zhi_read` 展开正文；
  3. 即将做重要架构决策或排查复杂故障前，查一次既有约束或踩坑 Playbook；
  4. 用户显式要求搜索知识库。
- **明确不调的场景**：普通编码、改局部 Bug、查当前仓库源码文件时，不主动调用 `zhi_search`。
- **允许调用 `zhi_remember` 的 2 个场景**：
  1. 用户明确要求记住某条偏好/事实，或沉淀刚才深度讨论的结论；
  2. 某项重要设计或排查刚拍板定稿。
  其余日常过程完全交给后台 Hook 静默捕获，任务中途 **0 写入工具调用**。

---

## 3. 写入分级与隐式偏好自动晋升

所有定时任务静默完成，不弹窗、不发简报，同时通过**两阶候选晋升 + 人工编辑保护**防止脏数据污染核心文件：

### 3.1 写入分级

| 类型 | 目标文件 | 写入策略 |
| :--- | :--- | :--- |
| **过程与时间流水** | `raw/`、`staging/inbox/`、`working/daily/`、`working/tasks/`、`index/zhi.sqlite` | 静默自动写入 |
| **知识与近期态势** | `wiki/`（概念、决策、Playbook）、`working/active.md` 滚动更新与超时归档 | 后台自动写入，同步记入 `wiki/log.md`；新决策推翻旧决策时显式建 `supersedes` |
| **隐式偏好与兴趣** | `profile/preferences.md`、`profile/interests.md` | 走下方**双阶自动晋升**，防止单次临时要求污染长期画像 |
| **显式用户指令** | 任意目标层 | 用户直接说“记住 / 改掉 / 忘掉”时即时生效，不反问确认 |
| **人工改过的文件** | 任意被用户手改的 `.md`（正文哈希 ≠ `last_ai_hash`） | **绝不覆盖**（宪法第 2 条）；AI 提议静默存进 `staging/conflicts/` 并记入 `wiki/log.md` |

### 3.2 隐式偏好双阶自动晋升（无人值守，防误抽）

候选池存放在 `~/.zhi/staging/candidates/profile.json`：

```json
{
  "candidates": [
    {
      "key": "concise-no-fluff-docs",
      "kind": "preference",
      "title": "文档与回复风格",
      "statement": "写文档和回答直接给结论，避免空话和套话。",
      "evidence_count": 2,
      "sessions": ["dsh:s-101", "antigravity:c-204"],
      "sources": ["raw:01J...", "raw:01K..."],
      "first_seen": "2026-12-18T10:00:00Z",
      "last_seen": "2026-12-19T09:00:00Z"
    }
  ]
}
```

- **第 1 次观察到**（`evidence_count = 1`）：仅静默记入 `staging/candidates/profile.json`，不写进 `profile/preferences.md`（过滤“这次先用 JSON 输出”这类一次性要求）。
- **在不同会话中第 2 次印证**（`evidence_count >= 2` 且跨越 ≥2 个不同 `session`）：定时巩固任务**自动静默晋升**写入 `profile/preferences.md`（附 `<!-- auto-promoted, sources: raw:... -->`），从候选池移除，记入 `wiki/log.md`，并更新派生索引。
- **长期未复现的候选**：超过 30 天仍只有 1 次观察的候选，自动清理丢弃。
- **事后纠偏**：如果你发现某条自动晋升的偏好不合心意，直接编辑 `profile/preferences.md` 删改即可——人工编辑后的文件自动受 `last_ai_hash` 保护，AI 以后不会再偷偷改回去；也可以用 `zhi forget` 撤回。

---

## 4. 来源亲和无头执行器与宿主内沉淀桥接

为同时满足 **「不安装本地 Chat LLM」**、**「原始对话绝不跨厂商泄露」**、以及 **「单一宿主没额度不阻塞其他宿主」** 三项原则，`zhi` 实行 **来源亲和分桶提取（Source-Affinity Bucketing） + 本地纯代码跨端合并**：

### 4.1 按来源分桶路由（默认严禁跨厂商代跑）

`staging/inbox/*.jsonl` 每条事件均带 `harness` 来源标签。`zhi consolidate --daily` 内部按来源分桶，每桶独立调用本家模型并独立容错：

| 来源桶 | 默认执行器 | 行为与隔离规则 |
| :--- | :--- | :--- |
| **`codex`** | `codex-exec`（`codex exec --ephemeral --sandbox read-only --ignore-user-config --output-schema ... -`） | 只处理 Codex 会话；若 Codex 无额度/超时，仅保留 `codex` inbox 供重试，**绝不阻塞其他桶** |
| **`opencode`** | `opencode-run`（`opencode run --archived --format json ...`） | 只处理 OpenCode 会话，解析 NDJSON 文本事件 |
| **`dsh`** | `in-host`（默认与 Antigravity 一致，不依赖单独配置 `headless` profile 或其他 CLI；高级用户可在 `config.yaml` 显式覆盖为 `dsh-headless` 或 `opencode-run`） | `launchd` 保留队列不跨厂商外发；下次打开 DSH 时由启动上下文给出 1 行提醒，在 DSH 内直接用宿主自身模型执行 `--prepare`/`--apply` 沉淀 |
| **`antigravity`** | `in-host`（无无头 CLI） | `launchd` **绝不**将其对话发给别家模型；原样保留队列，在下次启动 Antigravity 会话时通过启动上下文给出 1 行提醒，由用户在 Antigravity 内手动执行 `/zhi-consolidate` 或配置 Antigravity 定时任务 |
| **`ingest`**（手动 `zhi ingest` 外部资料，无宿主归属） | `runners` 列表（按本机已安装的无头 CLI 顺序自动探测，如 `codex-exec` / `opencode-run` / `dsh-headless`） | 仅处理外部导入文档，**绝不**用于代跑其他宿主的原始对话（除非显式配置 `allow_cross_provider_fallback: true`） |

> **跨宿主记忆合并留在本地纯代码层**：各宿主只输出结构化 JSON 提案；隐式偏好双阶跨会话晋升（例如 Day 1 在 DSH + Day 2 在 Antigravity 自动合并达标）、`working/daily/` 汇总、冲突保护与 SQLite/`bge-m3` 索引刷新全部由 `zhi` 本地代码完成。

### 4.2 宿主内沉淀协议（`--prepare` / `--apply`，供 Antigravity 与任意宿主手动/定时使用）

对于无无头 CLI 的宿主（如 Antigravity）或希望用当前宿主会话直接沉淀的场景，`zhi` 提供两步确定性桥接命令：

1. **`zhi consolidate --prepare --harness <name> --json`**：导出该宿主待处理的 `inbox` 批次（含预生成的 `raw:<id>` 映射、已有偏好候选池与输出 JSON Schema），不删除 inbox。
2. 宿主自身模型（如 Antigravity 内的 Gemini）直接阅读上述批次并生成结构化 JSON。
3. **`zhi consolidate --apply --harness <name>`**（从 stdin 接收 JSON）：走与无人值守完全一致的 `raw:` 溯源门禁、双阶偏好晋升、`last_ai_hash` 人工保护、`working/daily/` 更新、归档 `raw/`、清理该宿主已处理的 `inbox` 并刷新索引。

### 4.3 防递归自污染硬约束

- `HostCliLlmRunner` 启动任何宿主子进程时，强制注入环境变量 `ZHI_CAPTURE_DISABLED=1`。
- `captureHookEvent`（及所有宿主 Hook 脚本）在入口第一行检查 `ZHI_CAPTURE_DISABLED=1`，命中则立即 0ms 跳过，彻底杜绝“整理任务本身又被录进 `staging/inbox/`”的死循环。

### 4.4 确定性程序门禁（模型输出不直接信任）

无论是无头 CLI 还是宿主内 `--apply` 传入的 JSON，都必须经过 `zhi` 内核程序硬校验再落盘：
1. 每条输出必须携带本次输入中真实存在的 `raw:<id>`，缺失或伪造直接丢弃（宪法第 6 条）；
2. 所有写入走 `writeDocumentAsAi`，用户手改过的 `.md` 自动进 `staging/conflicts/` 绝不覆盖（宪法第 2 条）；
3. 超过单次写入上限（如单日最多新增/更新 15 篇 Wiki、3 条自动晋升偏好）自动截断防失控。

---

## 5. 三级运行节拍与定时任务（macOS `launchd`）

### 5.1 三级节拍

| 节拍 | 触发方式 | 做什么 | 是否调用 Chat LLM |
| :--- | :--- | :--- | :--- |
| **1. 会话结束轻归档** | 宿主 `Stop` / `PreCompact` / `SessionEnd` Hook（异步非阻塞） | 仅在 `staging/inbox/` 积累达到阈值（或会话结束）时，把事件归档成不可变 `raw/` 并用本地 `bge-m3` 秒级建原文向量 | **否**（0 延迟、不卡宿主） |
| **2. 每日定时巩固**（主发动机） | macOS `launchd` 每天 **23:00**（睡眠错过唤醒后 `launchd` 自动补跑）；也可随时手动 `zhi consolidate --daily` | 处理当天跨 Antigravity / Codex / DSH 全部未巩固的 `raw/` 与 `inbox/`：<br>• 生成 `working/daily/YYYY-MM-DD.md` 摘要<br>• 归档完成的关键任务到 `working/tasks/`<br>• 滚动清理 `working/active.md` 过期项<br>• 提炼/更新 `wiki/` 概念、决策、Playbook + `supersedes` + 刷新 `_index.md` 与 `wiki/log.md`<br>• 更新偏好候选池，达标（`≥ 2` 会话）自动晋升进 `profile/`<br>• 增量刷新 SQLite 向量与图索引 | **是**（走 `HostCliLlmRunner`，全无人值守，无确认、无简报） |
| **3. 每周深度整理** | macOS `launchd` 每周日 **23:30**；也可手动 `zhi consolidate --weekly` | 合并碎片 Wiki 页、清理长期无访问且未钉选的冷条目、修断链、轮转超长 `wiki/log.md`、清理超 30 天单次候选 | **是**（同上） |

### 5.2 定时任务管理与可观测

新增 CLI 子命令 `zhi schedule`：
- `zhi schedule install [--daily-hour 23] [--weekly-day 0]`：生成并加载 `~/Library/LaunchAgents/com.zhi.consolidate.daily.plist` 与 `com.zhi.consolidate.weekly.plist`（日志写到 `~/.zhi/staging/logs/`，不弹任何系统通知或简报）。
- `zhi schedule status`：查看定时任务是否已加载、上次执行时间与退出状态。
- `zhi schedule uninstall`：卸载并清理 plist。

`config.yaml` 新增配置段：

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

---

## 6. 端到端闭环示例（以“偏好”为例）

```text
Day 1 (在 DSH 里干活)
  你说：“不要写这么长，直接给结论和命令”
  └─ DSH turn/end 静默记入 staging/inbox/dsh-s1.jsonl（任务中 0 工具调用）
  └─ 当晚 23:00 launchd 跑 zhi consolidate --daily（经 codex exec 无头调用）：
       • 归档 raw/2026/12/<id1>.raw.md + bge-m3 建向量
       • 写 working/daily/2026-12-18.md
       • 抽到隐式偏好 → 首次观察，静默记入 staging/candidates/profile.json (count=1)
       （不污染 preferences.md，不发简报，不打扰你）

Day 2 (在 Antigravity 或 Codex 里干活)
  你又纠正：“文档去掉 AI 味，短句直说”
  └─ Hook 静默记入 staging/inbox/antigravity-s2.jsonl
  └─ 当晚 23:00 zhi consolidate --daily：
       • 再次抽到同类偏好，命中候选（count=2，跨 2 个独立会话）
       • 自动静默晋升写入 ~/.zhi/profile/preferences.md（附 raw:<id1>, raw:<id2>）
       • 记入 wiki/log.md 并刷新索引

Day 3 (打开 DSH / Codex / Antigravity 任意一个)
  新会话启动 → A 档强制注入最新的 profile/preferences.md + 昨日 daily 摘要
  └─ 所有宿主从第一句就按你的偏好输出，全程 0 工具调用、0 人工确认
  └─ 若哪天你觉得某条不合适：直接改 preferences.md（永久受保护）或 zhi forget
```

---

## 7. 落地切片与自动化验证计划

Review 定稿后，按 3 个独立切片实现并全自动化验收：

1. **Loop Slice A — 无头宿主执行器与防递归门禁**：实现 `HostCliLlmRunner`（`codex-exec` + `dsh-headless` + JSON Schema 校验 + `ZHI_CAPTURE_DISABLED=1` 递归拦截），用 mock 子进程 + 真实 `codex exec` / `dsh --profile headless` 冒烟验证。
2. **Loop Slice B — 隐式偏好双阶自动晋升 + 首轮静默预召回 + 工具触发提示收紧**：实现 `staging/candidates/profile.json` 候选累积与 `>=2` 自动晋升、`first_turn_prerecall`（高阈值 + 会话去重 + 预算封顶），更新 MCP 与 DSH 工具描述收敛触发点，补全自动化测试。
3. **Loop Slice C — 每日/每周巩固与 `zhi schedule`（macOS `launchd`）**：实现 `zhi consolidate --daily / --weekly`（含 `working/daily/` 摘要、任务归档、冷页清理、log 轮转）与 `zhi schedule install / status / uninstall`（测试环境使用隔离目录校验 plist 生成与幂等性），并在本机实测挂载定时任务。
