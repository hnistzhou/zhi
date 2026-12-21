# L2 全局产品设计（Product Design）

> 层级：L2 全局设计（随功能迭代定期维护）
> 上位约束：L1 [宪法与知识管理蓝图](../L1-constitution/constitution.md)
> 关联架构：[系统架构设计](system-architecture.md) · [知识闭环与调度架构](knowledge-loop-and-scheduling.md)
> 状态：当前生效（v1.2）

本文描述 `zhi` 面向用户的全局产品体验、信息分层心智与人机协作规则，不涉及底层代码实现细节。

---

## 1. 核心产品价值与用户心智

用户日常会在多个 Agent 宿主（Antigravity、Codex、DeepSeek Harness、OpenCode 等）之间切换工作。`zhi` 的产品目标不是做一个需要人去苦心维护的新笔记软件，而是提供一块**跨 Agent 共享、人机对称、静默运转的个人知识底盘**：

- **无感沉淀**：平时只管正常干活，对话中的决策、踩坑与个人习惯由后台静默沉淀，不在任务中途频繁打扰或要求人工确认。
- **按需出现**：打开任何宿主新会话，长期偏好、近期关注与当前空间地图自动就位；绝大多数日常编码 0 工具调用，只在真正需要历史细节时再展开。
- **人机对称**：所有知识都是 `~/.zhi` 下干净的 Markdown 文件，用 Obsidian 或任意编辑器打开就能直接读和改；人类手改的内容永远优先。
- **开箱极简、零额外负担**：不强迫用户在本地安装重型 Chat LLM，也不强制另买 API Key；Embedding 走本机轻量模型（如 Ollama `bge-m3`），推理直接复用宿主自带大模型（或尊重显式 BYOK）。

---

## 2. 信息分层与产品归宿

严格对应 L1 蓝图的四层内容 + 一层派生索引，不同性质的信息进入不同位置：

| 信息类型 | 归宿位置 | 变化频率 | 谁来写 / 怎么读 |
| :--- | :--- | :--- | :--- |
| **原始材料**（会话记录、剪藏、文档） | `raw/YYYY/MM/` | 只追加不变 | 自动归档（`*-session`）或主动摄入（`zhi ingest`）；作为所有派生知识的出处证据 |
| **长期画像**（用户身份/角色、长期关注、常用工具与环境、协作偏好，支持开放式自定义 H2 分节） | `profile/profile.md`、`profile/preferences.md` | 慢变 | 默认提供领域无关通用槽位且**不限于默认分节**（可自由增删自定义 H2，如写作/调研/健康/编码）；空节与 `（on-demand）` 小节不注入 A 档。`profile` 与 `preference` 统一通过 `zhi profile` / `zhi_remember(section, on_demand)` 维护，后台抽取输出结构化 `profile_op`（`reinforce / add / update / conflict`）并注入既有画像摘要防重复 |
| **近期态势与任务历史**（进行中事项、每日摘要、日常任务复盘） | `working/` | 快变、带有效期 | 自动会话巩固的唯一常规落点；`active.md` 与今/昨摘要进 A 档，`working/tasks/` 进 B 档热集预召回与 C 档检索 |
| **长期知识库（LLM-Wiki）**（概念、架构决策、踩坑 Playbook） | `wiki/spaces/<slug>/`（个人通用知识按需落入 `wiki/spaces/general/`，无内容时不建目录） | 慢变演进 | **严格策展准入**：仅由主动摄入资料（`zhi ingest`）巩固或用户显式指令（`zhi_remember` / 人工提升）写入；自动会话绝不越界写 `wiki/` |
| **混合索引**（BM25 + 向量 + 轻量图） | `index/zhi.sqlite` | 随内容派生 | 纯派生层，随时可删并无损重建 |

---

## 3. 上下文注入与工具触发体验（少打扰、不漏关键信息）

产品目标：**把 90% 的读/写移出任务执行主循环**，既不拖慢干活，也不漏掉关键偏好和近期约束。

### 3.1 三档上下文供给

| 档位 | 提供内容 | 时机 | 预算与体验边界 |
| :--- | :--- | :--- | :--- |
| **A. 启动强制注入**（底盘） | ① `profile/profile.md` + `profile/preferences.md`（独立配额 `≤ 800t`）<br>② `working/active.md`（进行中活跃事项，独立配额 `≤ 350t`，超限折叠并明示总数，**不因年龄或数量硬退**）<br>③ 今天 + 昨天 `working/daily/`（独立配额 `≤ 350t`，**尾部最新优先**）<br>④ **轻量 Wiki 路由卡**（独立配额 `≤ 800t`）：从磁盘完整目录（最高 `10k`）提炼出「`zhi_search`/`zhi_read(section)`/`grep`&`glob` 路由指令 + 各空间 `Hot` 短名 + `Cold/More` 冷页覆盖主题词」，防冷文档饿死且不灌 10k 全文<br>⑤ 待沉淀积压提醒（独立配额 `≤ 120t`） | 新会话启动 / Compaction 后自动注入系统上下文 | 按真实 BPE token（默认 `o200k_base`）硬上限 `≤ 2500 tokens`；各分区独立配额、互不挤占，任何截断均输出显式截断提示与展开指令 |
| **B. 首轮静默预召回**（兜底） | 在**热集**（含 `pinned`、90 天内活跃/召回、以及 `task_state: ongoing` 进行中任务）内做一次混合检索，仅取超过高置信阈值的 Top-3 摘要卡片 | 首轮静默注入，**不消耗 Agent 工具调用** | 按真实 BPE token 硬上限 `≤ 600 tokens`；SQL 层预过滤归档与 `raw`，低置信不注入、超限显式提示 |
| **C. 任务中按需调工具** | **全量活跃知识库**检索（紧凑卡片默认 `top_k=6`，引用数组截断附总数）+ **渐进式 `zhi_read`**（正文/原文默认 `≤ 2500t` + 全文标题 `outline`；`kind="index"` 目录放宽至 `10000t` 并支持按 `section="<space>"` 局部读） | 仅在命中下方明确触发点时由 Agent 调用 | 归档历史与 `raw` 默认不进向量扫描集，仅在显式 `include_history: true` / `include_raw: true` 时作为最后兜底召回 |

### 3.2 运行时工具触发边界

- **应调用 `zhi_search` / `zhi_read` 的 4 个场景**：
  1. 用户明确提到历史或外部资料（“之前怎么定的”“上次那个报错”“我导入的文章”）；
  2. 启动目录 `_index.md` 里列着与当前任务强相关的页面，需要展开正文；
  3. 做重要架构决策或排查复杂故障前，核查既有约束与踩坑 Playbook；
  4. 用户显式要求检索知识库。
- **不主动调用的场景**：普通编码、改局部 Bug、查当前仓库源码文件。
- **应调用 `zhi_remember` 的 2 个场景**：
  1. 用户明确要求“记住 / 改掉 / 沉淀”某条偏好、事实或讨论结论；
  2. 一项重要设计或故障排查刚拍板定稿。
  其余日常过程全由后台静默捕获，任务中途 **0 写入工具调用**。

---

## 4. 写入分级与隐式偏好双阶自动晋升

所有后台沉淀任务静默完成，不弹窗、不推送每日简报，同时通过**双阶候选晋升 + 人工优先保护**避免误抽污染长期画像：

### 4.1 写入策略分级

| 写入对象 | 产品行为 |
| :--- | :--- |
| **自动会话沉淀**（`raw/`、`staging/inbox/`、`working/daily/`、`working/active.md`、`working/tasks/`、`index/`） | 静默自动写入；程序硬门禁禁止自动会话新建或修改 `wiki/` |
| **主动摄入巩固**（`zhi ingest` 外部文章/文档 → `wiki/`） | 后台静默提炼进 `wiki/`（优先 Update-in-Place）并记入 `wiki/log.md`；新结论推翻旧结论时建立 `supersedes` |
| **隐式偏好与画像**（`profile/preferences.md`、`profile/profile.md`） | 走下方**双阶自动晋升**，过滤一次性临时指令；`profile.md` 以人类主导为主 |
| **显式用户指令与任务升格**（“记住 / 改掉 / 忘掉 / 将某 task 升格进 wiki”） | 简单偏好与画像经 `zhi_remember` / `zhi_forget` 即时生效；**将 `working/tasks/` 升格为 `wiki/` 页面时必须先整理完整草稿待用户确认后再写入（并将原 task 传入 `supersedes` 防重）** |
| **人工修改过的文件**（正文哈希 ≠ `last_ai_hash`） | **绝不覆盖正文**；改写类提议静默存进 `staging/conflicts/`；共享 `profile/*.md` 上新晋升的独立偏好条目仅做尾部纯追加，不碰任何已有用户文字 |

### 4.2 隐式偏好双阶自动晋升

- **第 1 次观察到**（`evidence_count = 1`）：静默记入候选池 `staging/candidates/profile.json`，不写入正式 `profile/preferences.md`（过滤“这次帮我用表格输出”这类一次性要求）。
- **跨 ≥ 2 个独立会话再次印证**（`evidence_count >= 2`，可跨不同宿主，如 Day 1 在 DSH + Day 2 在 Antigravity）：本地合并逻辑自动静默晋升写入 `profile/preferences.md`（附原文 `raw:` 溯源注释），移除候选并刷新索引。
- **长期未复现**：超过 30 天仍只有 1 次观察的候选自动清理丢弃。
- **事后纠偏**：随时可直接打开 `profile/preferences.md` 删改或执行 `zhi forget`。

---

## 5. 跨宿主隐私与数据主权体验（来源亲和）

多宿主协作中，用户在不同宿主里可能使用不同厂商的模型与额度，因此产品体验坚持**来源亲和、零跨厂商外泄**：

- **谁的会话谁消化**：Codex 会话只由 Codex 消化，OpenCode 会话只由 OpenCode 消化，DSH 与 Antigravity 会话默认只在各自宿主内用自身模型消化；原始对话默认**绝不**跨厂商发送。
- **单宿主没额度不牵连其他宿主**：某个宿主没额度或离线时，其待处理队列安全保留，其他宿主的知识沉淀照常完成。
- **无无头 CLI 宿主（Antigravity / DSH）的零摩擦闭环**：打开新会话时若存在未沉淀的历史会话，系统在回复开头给出 1 句精简提醒；用户确认后在当前会话内直接完成沉淀（全程不依赖外部 CLI 或 `$PATH`），也可按需在宿主内配置定时任务。
- **跨端融合无损**：各宿主只提取结构化提案，跨会话偏好合并晋升、每日汇总与向量索引全部在本地完成——在一个宿主里沉淀的偏好与决策，切到任何其他宿主立刻可见。

---

## 6. 长期发现、可维护性与四层软淘汰（增长治理）

知识库从几十篇增长到数千篇时，核心风险不是本地存储性能，而是 **A 档 Prompt 膨胀、碎片重复与 C 档信噪比退化**。系统采用“物理文件零搬动、逻辑热冷分层、四层软淘汰”的轻维护模型：

### 6.1 逻辑热集（Hot Set）与冷集（Cold Set）
不移动或修改物理 `.md` 文件（保证 Obsidian 双链不断），在派生索引层维护 `recall_count` 与 `last_recalled_at`：
- **热集判定**（满足任一即可）：① `pinned: true`；② 近 **90 天**内创建或更新；③ 近 **90 天**内被召回/阅读过（通过 `zhi_read` 读过即自动续命 90 天）。
- **分档使用**：
  - **A 档启动目录**：仅列热集，单空间硬上限 **Top-20**（按 `pinned > 热度 > 更新时间` 排序），其余折叠为一行计数；
  - **B 档首轮预召回**：严格仅搜热集；
  - **C 档主动 `zhi_search`**：**搜索全量活跃库**（避免锁死低频高价值排障/决策），排序上热知识优先于冷知识，受 `top_k` 截断不爆 Prompt。

### 6.2 C 档状态驱动软归档、可恢复与留史重压缩（不删物理原文件）
1. **活跃事项不因年龄/数量硬退，但长期无活动条自动软归档（`lifecycle.active_auto_retire: false` + `active_stale_archive_days: 30`）**：仍在推进的活跃事项（持续被提及更新、未带日期的手写说明或 `[pinned]`）永不硬退，A 档超限仅折叠并明示总数；`working/active.md` 写入走尾部追加与同名原地续期，若某条带日期的 `active` 小节连续超过 `active_stale_archive_days`（默认 30 天）零更新，则自动移出 `active.md` 并完整留存为 `working/tasks/active-archived-*.md`（`status: retired`）+ `raw/` 快照，保持 `active.md` 清爽且随时可 `--history` 检索与 `zhi restore` 恢复。
2. **已完结流水软归档（可恢复、可检索）**：超过 `daily_archive_days`（默认 30 天）的 `working/daily/`、超过 `completed_task_archive_days`（默认 90 天）未召回的已完结 `working/tasks/`，以及超过 `wiki_orphan_archive_days`（默认 365 天）无入链无召回的孤立冷 `wiki/` 页，统一软标 `status: retired` 退出默认检索与 SQL 向量扫描集（物理文件保留，`include_history: true` 随时可查，并可通过 `zhi restore <id>` / `zhi_status(action="restore")` 一键恢复 `active`）。
3. **演进替代淘汰**：新结论推翻旧结论时建立 `supersedes`，旧页标 `status: superseded`，立刻退出默认检索。
4. **源头防碎片 + 留史重压缩**：主动摄入巩固优先 Update-in-Place；当 `profile/profile.md` 超过 `profile_warn_tokens`（默认 `400t`）、`profile/preferences.md` 超过 `preferences_warn_tokens`（默认 `800t`）或单篇 `wiki` 超过 `wiki_page_warn_tokens`（默认 `3500t`）/`≥ 5` 次追加更新时，`/zhi-review` 标红提示压缩；执行 `zhi compact` / `zhi_status(action="compact")` 时**强制先将压缩前全文快照写入不可变 `raw/`（`source_channel: compaction-archive`）并写入新文 `sources`**，确保零原文丢失。

### 6.3 零 GUI 发现与统一 4 Skill 交互入口
- **自动知识驾驶舱（`wiki/_dashboard.md`）**：纯 Markdown 派生视图（Obsidian / 编辑器直接打开，顺 `[[双链]]` 跳转），一页聚合具体条目（非空洞数字）：待处理冲突、待沉淀会话具体预览、待晋升偏好候选、疑似重复页对、近期日常任务（供升格进 Wiki）、最近 7 天 Wiki 更新、高频核心资产、即将软退休冷页。
- **三端统一 4 Skill**（DSH 为 `zhi-*`，Antigravity / Codex 插件内短名，Codex 呼出为 `$zhi:<name>`）：
  1. `zhi-remember`：记结论（偏好入 `profile/`，显式总结直接写 `wiki/`）；
  2. `zhi-ingest`：收外部资料（URL/PDF/MD 存 `raw/` 并立即策展进 `wiki/`）；
  3. `zhi-search`：全量混合检索与顺链深入阅读；
  4. `zhi-review`：自动合并无冲突项 + 仅对冲突/异常请人决策（合并原 `status` / `consolidate` / `garden`）：先自动沉淀无冲突会话到 `working/` 与 `profile/` 并给精炼摘要，**仅当存在人工编辑冲突（`staging/conflicts/`）、疑似重复页或待退休冷页时停下来请用户决策**，底部附 1 行精简库状态（也支持暂停/恢复捕获）。
- **手动 `/zhi-review` 与晚间定时任务规则统一**：
  - 两者都自动合并无冲突项，且**永远把 `staging/conflicts/` 人工编辑冲突保留给人类在 `/zhi-review` 中拍板**，绝不自动覆盖。
- **领域空间**：除自动识别 Git 仓库空间 `space:<repo>` 外，支持在 `config.yaml` 声明稳定非代码领域空间（如 `space:ai-engineering`、`space:product-design`），避免非代码知识堆积到 `general/`。

---

## 7. 一期明确不做的范围（演进边界）

- 不做云端服务端与实时多端同步实现（当前只保留 `StorageBackend` 乐观锁抽象与全局 ULID，留给后续云同步迭代）。
- 不做独立桌面 GUI / Web 控制台（人机阅读与编辑界面直接复用 Obsidian / 编辑器 + CLI）。
- 不做浏览器剪藏扩展本体、IM 机器人本体与本地 ASR 转写引擎（只暴露统一 `zhi ingest` 接口对接外部输入）。
