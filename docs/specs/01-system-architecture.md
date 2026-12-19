# L2 总体架构设计（System Architecture）

> 对齐宪法：[docs/CONSTITUTION.md](../CONSTITUTION.md)（v1.0，全 12 条）
> 状态：定稿 v1.0

---

## 1. 一期范围与不做清单

### 一期要交付的东西
1. **核心引擎与本地库**：完整的 `~/.zhi` 五层目录与存储抽象、`StorageBackend` 接口、人工修改保护与并发安全机制。
2. **摄取、巩固与检索管线**：统一导入接口（会话 + Markdown/纯文本 + 网页/PDF/DOCX 基础解析）、轻捕获 Hook 缓冲、异步 LLM 巩固整理（提取、Wiki 维护、冲突替代、`log.md`）、以及 SQLite 派生引擎（RAG 向量 + 中文/英文 BM25 + 轻量实体关系图）。
3. **通用入口**：宿主管不到的地方靠 `zhi` CLI 和标准 stdio MCP Server 打通。
4. **三大宿主薄适配 + 一致性测试**：Antigravity、DeepSeek Harness（`dsh`）、Codex 原生插件封装，共享同一套跨端行为测试集。

### 一期明确不做（放到后续版本）
- 不做云端服务端与实时多端同步实现（一期只做 `StorageBackend` 抽象和全局稳定 ID，保证以后接云存储/同步不动核心代码）。
- 不做独立桌面 GUI / Web 管理界面（人机界面一期直接复用 Obsidian / 编辑器 + CLI）。
- 不做浏览器剪藏插件和 IM 机器人本体（一期只暴露标准 `zhi ingest` 接口和导入格式，后续渠道直接对接）。
- 不做音视频 ASR 语音转写引擎（转写后的文本直接走普通导入）。
- 不做 OpenCode / Claude Code / Cursor 适配器（架构已解耦，二期按同样模式补壳即可）。

---

## 2. 技术栈选型与取舍

**核心选型：TypeScript（ESM）+ Bun 运行时 + SQLite（`bun:sqlite` 内置 FTS5）**

### 为什么选 TypeScript + Bun，而不是 Python / Rust / 纯 Node

| 维度 | TypeScript + Bun（选用） | Python（如 Mem0） | 纯 Node 22/23 | Rust / Go |
| :--- | :--- | :--- | :--- | :--- |
| 跨三大宿主一致性 | 一套语言打穿 Core、CLI、MCP、DSH Cordis 插件（以及未来的浏览器插件和 OpenCode） | 接 DSH 仍要另写 TS，被迫维护双内核 | 同左 | 接 DSH/插件仍需 TS 壳 |
| SQLite + FTS5 零编译 | `bun:sqlite` 原生带 FTS5，无 C++ 编译痛点 | 标准库带 sqlite3，但不同系统 FTS5/版本不统一 | 实测 Node 23.9 内置 `node:sqlite` **未编入 FTS5**；`better-sqlite3` 在 Electron/多 Node ABI 下极易炸 | 需编译分发多平台二进制 |
| Hook 启动速度 | Bun 启动 ~20–40ms，远低于 3s 超时 | Python 启动 ~40–80ms | Node ESM 启动 ~60–120ms | <10ms（最优，但前期迭代慢） |
| 中英文 BM25 | 内置 `Intl.Segmenter('zh-CN')` 零依赖中文分词 + FTS5 | 需装 jieba 等三方包 | 同左 | 需引入分词库 |
| 开发与测试效率 | 单仓 Monorepo、自带 `bun test`、强类型共享契约 | 缺静态契约，跨 JS/Py 类型易漂移 | 需额外配测试与打包链 | 迭代重，调 Prompt/JSON 处理繁琐 |

### 关键技术决策
- **检索存储单文件化**：所有派生索引（向量 float32 BLOB、FTS5 倒排表、实体关系图、文档元数据缓存）统一放在单个 `~/.zhi/index/zhi.sqlite` 里（WAL 模式）。个人知识库在 10 万级 chunk 内，纯 SQLite + 分区余弦扫描可在 ~20–50ms 完成混合召回，不引入 Qdrant / Neo4j 等外部容器服务。
- **中文分词方案**：写入 FTS5 前，通过运行时内置的 `Intl.Segmenter('zh-CN', { granularity: 'word' })` 对中文文本做确定性切词并保留英文原词与代码标识符，零外部依赖支持中英文混合 BM25。
- **DSH（Node ESM）边界**：DSH Desktop 运行在 Electron/Node 进程中，DSH 适配器不直接在宿主进程里打开 `bun:sqlite`，而是通过极薄的 Node ESM 壳调用本地 `zhi` CLI（或本地 IPC），彻底隔离运行时差异和原生扩展风险（对齐宪法第 11 条）。

---

## 3. `~/.zhi` 目录结构与存储抽象

### 3.1 目录树（精确映射蓝图 5 层）

```text
~/.zhi/
├── config.yaml                 # 模型配置(BYOK/本地)、预算上限、遗忘TTL、捕获开关
├── state.json                  # 运行态元数据(paused状态、上次整理时间、游标)
│
├── raw/                        # ① 原始资料（只追加、不可变）
│   └── YYYY/MM/
│       └── <ulid>.raw.md       # 归一化文本 + frontmatter（来源/时间/空间/原文hash）
│       └── <ulid>.orig.<ext>   # 可选：原始二进制附件（PDF/DOCX等）
│
├── profile/                    # ② 长期画像（慢变、极短、常驻直读）
│   ├── preferences.md          # 用户偏好（编码风格、工具、表达习惯等）
│   ├── interests.md            # 长期兴趣与关注方向
│   └── principles.md           # 通用个人原则
│
├── working/                    # ③ 近期态势与情景记忆（快变 + 按时间）
│   ├── active.md               # 近期关注与进行中事项（带有效期/滚动更新）
│   ├── daily/
│   │   └── YYYY-MM-DD.md       # 按天流水日志（默认可带入今/昨摘要）
│   └── tasks/
│       └── <space>-<slug>.md   # 关键历史任务复盘归档（不常驻注入）
│
├── wiki/                       # ④ 萃取知识库（LLM-Wiki，互链 .md）
│   ├── index.md                # 极简顶层总览（只列空间与主题子索引，控制行数）
│   ├── log.md                  # 变更审计日志（记录每次整理增改了哪些页，定期轮转）
│   ├── spaces/                 # 按空间（代码仓/研究主题/生活领域）分目录
│   │   └── <space-slug>/
│   │       ├── _index.md       # 该空间的子索引（MOC）
│   │       ├── concepts/       # 领域概念与资料要点（是什么）
│   │       ├── decisions/      # 架构/业务决策与约束（为什么）
│   │       └── playbooks/      # 踩坑总结与操作做法（怎么做）
│   └── general/                # 跨空间通用知识页（结构同上）
│
├── staging/                    # 轻捕获缓冲与并发隔离区（不进知识层）
│   ├── inbox/                  # Hook 写入的独立事件文件：<host>-<pid>-<ulid>.jsonl
│   ├── conflicts/              # 自动整理与人工编辑冲突时的保留副本
│   └── audit/                  # 每次召回与写入的可观测日志（最近 N 天）
│
└── index/                      # ⑤ 纯派生索引（删掉可随时无损重建）
    └── zhi.sqlite              # FTS5(BM25) + 向量表(RAG) + 轻量实体关系图
```

### 3.2 统一文档 Frontmatter 契约

所有 `profile/`、`working/`、`wiki/` 下的 `.md` 文件使用标准 YAML Frontmatter（人读得懂，Obsidian 原生兼容，程序可确定性解析）：

```yaml
---
id: 01JXYZ...                   # 全局唯一 ULID（不依赖本机路径）
uri: zhi://space/zhi/decisions/sqlite-index  # 逻辑定位符（迁云后依然有效）
scope: space:zhi                # personal | space:<slug> | space:<slug>/<subpath> | session:<id>
kind: decision                  # preference | interest | active | daily | task | concept | decision | playbook
status: active                  # candidate | active | superseded | retired
pinned: false                   # true 时免于自动衰减归档
ttl_days: null                  # 强时效条目（如 active 项）可设有效期
supersedes: []                  # 本页替代的旧条目 ID 列表
superseded_by: null             # 若被新结论替代，指向新条目 ID
sources:                        # 原文出处（强制指向 raw ID 或客观文件/URL）
  - raw:01JXYA...
entities:                       # 用于派生轻量关系图与实体消歧
  - sqlite
  - fts5
created_at: 2026-12-18T08:00:00Z
updated_at: 2026-12-18T08:30:00Z
last_ai_hash: sha256:...        # 上次 AI 写入后的正文哈希（用于检测人工修改）
---
```

### 3.3 人工修改保护与多端并发安全（宪法第 2、4 条）

这是本地多 Agent 共享目录最容易出事故的地方，架构上从底层卡死：

1. **Hook 零锁并发写入**：每个宿主 Hook 往 `staging/inbox/` 写**带时间戳+ULID 的独立追加文件**，或按 `<host>-<session>.jsonl` 独立写，多 Agent 同时跑互不抢锁。
2. **原子写与文件锁**：后台整理器（Consolidator）是唯一批量改写 `profile/`、`working/`、`wiki/` 的角色，执行前获取 `~/.zhi/.consolidate.lock`（带 PID 存活检测防死锁），所有文件改写走「写临时文件 → `fsync` → 原子 `rename`」。
3. **人工修改检测（Human-Wins）**：
   - AI 每次写入 `.md` 后，把当前正文哈希记入 `last_ai_hash`。
   - 下次整理器准备修改该文件前，先重算当前磁盘正文哈希：
     - **哈希一致**：说明人没动过，安全执行更新；
     - **哈希不一致**：说明**用户手动改过**！整理器禁止覆盖正文，改为：
       - 若只需追加独立小节，在尾部非侵入追加并标注待确认，或
       - 将 AI 建议的新版本写入 `staging/conflicts/<id>.proposed.md` 并在 `wiki/log.md` 提醒用户，保留人类版本原封不动。
   - 任何被人类手动改过的条目，可由用户设 `pinned: true` 防止被衰减归档。

### 3.4 云端可演进存储抽象（宪法第 1 条）

核心引擎不直接拼 `~/.zhi/...` 路径，所有文件读写经过 `StorageBackend` 接口：

```ts
export interface StorageBackend {
  read(logicalPath: string): Promise<FileSnapshot | null>; // 含 content + etag/hash + mtime
  write(logicalPath: string, content: string, expectedEtag?: string): Promise<WriteResult>; // 乐观并发控制(CAS)
  append(logicalPath: string, line: string): Promise<void>;
  list(prefix: string): Promise<FileEntry[]>;
  delete(logicalPath: string): Promise<void>;
  acquireLock(name: string, ttlMs: number): Promise<LockHandle | null>;
}
```

- **一期实现**：`LocalFsStorage`（映射 `~/.zhi/`，`etag` 用文件内容 SHA-256）。
- **未来云端演进**：只需新增 `S3SyncStorage` / `GitSyncStorage` / `RemoteApiStorage` 实现同一套 `StorageBackend` + 变更日志同步即可。因为：
  - 所有主键是 ULID 和逻辑 `uri`（不含 `/Users/bob/...`）；
  - `write` 原生带 `expectedEtag` 乐观锁（天然适配多端冲突检测）；
  - `index/zhi.sqlite` 永远只在端侧本地派生重建，**不同步二进制 SQLite 文件**，彻底避免跨设备数据库损坏。

---

## 4. 四条核心数据流

### 4.1 统一导入链（Ingest，宪法第 12 条）

```text
[任意来源: Agent会话 / Markdown / 网页URL / PDF / DOCX / 手动文本]
       │
       ▼  SourceImporter（渠道插件，仅负责把异构格式转成标准 RawDocument）
[raw/YYYY/MM/<ulid>.raw.md]（只追加，存正文 + 来源元数据 + 可选原件）
       │
       ├──► 立刻触发轻量增量索引（该原文立即可被 BM25/RAG 搜到）
       └──► 写入 staging/inbox/ 排队，等待整理器提炼进 Wiki / Profile
```

内核只认标准 `RawDocument` 结构，不关心它是从 Codex 对话来的、从 PDF 解析来的，还是未来从浏览器插件或 IM 推来的。

### 4.2 轻捕获链（Hook Capture，宪法第 8 条）

- 宿主触发 `SessionStart` / `UserPromptSubmit` / `PostToolUse` / `Stop` / `PreCompact` 时：
  1. 检查 `state.json` 是否处于 `paused`——暂停则立刻 0ms 返回；
  2. 将精简后的事件（截断超长 tool output）append 到 `staging/inbox/`；
  3. 仅在 `PreCompact` / `Stop` / `SessionEnd`（或达到消息数阈值）时，**非阻塞拉起后台子进程**执行整理；
  4. 整个 Hook 硬超时 ≤ 2s（实际目标 < 50ms），任何异常写本地错误日志后以退出码 `0` 静默放行（Fail-Open）。

### 4.3 慢整理与巩固链（Consolidate / Dreaming，宪法第 5、6、7、8、10 条）

由后台 worker（或手动 `zhi consolidate`）按批次处理 `staging/inbox/`：

1. **归档原文**：把本批有效对话/材料按逻辑边界冻结写入 `raw/`，生成不可变 `raw:<ulid>` ID。
2. **私有性过滤与结构化提取（LLM）**：
   - 过滤通用常识、过程噪声、未确认猜测；
   - 区分四类产出：
     - 慢变偏好/兴趣更新 → 候补写入 `profile/`；
     - 快变近期关注 & 今日流水 & 完成的关键任务 → 更新 `working/active.md`、`working/daily/YYYY-MM-DD.md`、`working/tasks/`；
     - 长期概念 / 架构决策 / 踩坑 Playbook / 深度对话沉淀的洞察 → 写入或更新 `wiki/` 对应页面；
   - **强制溯源校验（程序硬门禁）**：每条写入必须绑定真实存在的 `raw:<ulid>`（或客观文件路径），拒绝无出处写入；禁止只引用另一篇 Wiki 页而不挂原始出处（防自我强化幻觉）。
3. **冲突检测与演进（Supersede）**：
   - 写新决策/事实前，先查同空间、同实体的现有 `active` 条目；
   - 若新结论推翻旧结论：新条目写 `supersedes: [old_id]`，旧条目状态改为 `superseded` 并填 `superseded_by: new_id`（不静默删掉）。
4. **Wiki 整理与衰减巡检（定期 / 夜间巩固）**：
   - 合并碎片页面、修补失效 `[[双链]]`、更新受影响的 `_index.md` 和顶层 `index.md`；
   - 检查 `working/active.md` 超过 `ttl_days` 的条目并移入归档；检查长期未被访问且 `pinned: false` 的低活跃条目降级为 `retired`；
   - 将本次所有改动摘要追加到 `wiki/log.md`。
5. **增量刷新索引**：仅对本次变动的文件更新 `index/zhi.sqlite`。

### 4.4 分层召回与渐进读取链（Recall & Read，宪法第 3、6、9、10 条）

分**两阶段**，绝不把大段内容一股脑灌进上下文：

#### 阶段 A：会话启动热注入（低预算、高确定性）
按当前工作目录解析出逻辑空间 `space:<slug>`，拼装紧凑上下文块（默认硬预算 `<= 1500 tokens`，可配）：
1. `profile/preferences.md` + `principles.md`（慢变核心偏好）
2. `working/active.md` 中未过期的近期关注事项（优先当前空间）
3. `working/daily/` 今天与昨天的 3–5 行精简摘要
4. 当前空间 `wiki/spaces/<slug>/_index.md` 的极简导航指针（告诉 Agent 知识库里有什么，不展开正文）

#### 阶段 B：按需多路检索 + 渐进展开
当 Agent 调用 `zhi_search(query, scope?, kind?, include_history?)` 时：
1. **三路并行召回**：
   - **BM25 路**：SQLite FTS5（`Intl.Segmenter` 分词），精准命中专有名词、报错栈、代码符号、中文术语；
   - **RAG 语义路**：Query Embedding 与 SQLite 向量表做余弦相似度召回（按作用域先过滤再算）；
   - **轻量图扩展路**：命中实体或页面后，在 SQLite 关系表里 1–2 跳扩展强关联的决策、约束和 Playbook（如命中某模块，顺带拉出守卫该模块的决策与踩坑）。
2. **状态与时效加权融合（RRF + Currency Boost）**：
   - 默认过滤 `status in (superseded, retired)`（仅当 `include_history: true` 时返回并标明已过期）；
   - RRF 融合三路排名，并叠加新鲜度与空间精确匹配权重（当前 `space` > `personal` > 其他 `space`）。
3. **渐进披露返回**：
   - `zhi_search` 默认只返回 **Top-K 紧凑卡片**（`id`、`uri`、`kind`、`status`、时间、1–2 句摘要、出处标识、关联双链），并写一条记录进 `staging/audit/` 供用户随时查看召回明细；
   - Agent 确认需要某条细节后，再调用 `zhi_read(id_or_uri)` 读完整 `.md`，或 `zhi_read(raw_id)` 回查原始证据；
   - 返回头统一附带客观提示：历史记忆仅供参考，如与当前代码、一手文件或用户当下指令冲突，以现实为准。

---

## 5. 代码仓结构与对外契约（CLI + MCP）

### 5.1 Monorepo 包布局

```text
zhi/
├── packages/
│   ├── core/               # 领域模型、StorageBackend、Markdown/Frontmatter解析、人工冲突保护
│   ├── index-sqlite/       # SQLite 派生层：FTS5+中文分词、向量检索、轻量关系图、RRF融合、reindex
│   ├── pipeline/           # 统一摄取(Importers)、LLM Provider(BYOK)、提取/巩固/衰减/lint引擎
│   ├── cli/                # `zhi` 命令行入口（兼做 Hook 执行入口与离线管理工具）
│   └── mcp/                # 标准 stdio MCP Server（薄封装 core + index + pipeline）
├── adapters/
│   ├── antigravity/        # Antigravity 原生插件（plugin.json, hooks.json, mcp_config.json, skills/）
│   ├── codex/              # Codex 原生插件（.codex-plugin/, hooks/, .mcp.json, skills/）
│   └── dsh/                # DeepSeek Harness 原生 Cordis ESM 插件（薄壳调 core CLI/IPC）
├── tests/
│   └── conformance/        # 跨宿主一致性测试套件（验证所有适配器语义完全一致）
└── docs/
    ├── CONSTITUTION.md
    └── specs/
```

### 5.2 MCP 工具集（克制、高信号，共 6 个核心工具）

| 工具 | 职责 | 说明 |
| :--- | :--- | :--- |
| `zhi_search` | 多路混合检索 | 支持 `query`、`scope`、`kind`、`top_k`、`include_history`；默认返回紧凑摘要卡片 |
| `zhi_read` | 按 ID/URI 展开详情 | 读取完整 `.md` 页面、Wiki 索引或回查 `raw:` 原文证据，支持顺双链展开 |
| `zhi_remember` | 显式沉淀记忆/知识 | 用于用户明确要求记住某事，或将深度对话产出反哺回写进 Profile / Working / Wiki |
| `zhi_ingest` | 导入原始资料 | 接收文本、本地文件路径（MD/PDF/DOCX）或 URL，走统一导入链落 `raw/` |
| `zhi_forget` | 精准淘汰/删除 | 按 ID 或范围将条目设为 `retired` 或物理删除，支持撤销最近错误写入 |
| `zhi_status` | 可观测与控制 | 查看库统计、最近召回审计、待处理冲突、捕获开关（暂停/恢复）与健康检查 |

### 5.3 核心 CLI 命令

- **日常使用**：`zhi init` / `zhi search <q>` / `zhi read <id|uri>` / `zhi remember <text>` / `zhi ingest <path|url>` / `zhi forget <id>`
- **整理与维护**：`zhi consolidate`（触发后台巩固）/ `zhi reindex`（删库无损重建第 5 层索引）/ `zhi lint`（查断链、过期项、冲突、未解决矛盾）/ `zhi doctor`（环境、配置与权限自检）
- **控制与审计**：`zhi pause` / `zhi resume` / `zhi status` / `zhi audit`（看最近召回了什么、从哪来）/ `zhi rollback <log-id>`
- **宿主内部调用**：`zhi hook <event> --harness <name>` / `zhi mcp`

---

## 6. 三大宿主薄适配方案（宪法第 11 条）

所有宿主共享同一份 `~/.zhi` 本地库、同一套空间识别规则（如 Git remote / 目录映射为 `space:<slug>`）和同一套控制 Skill 模板：

| 宿主 | 集成形态 | 生命周期对接 | 工具接入 |
| :--- | :--- | :--- | :--- |
| **Antigravity** | 原生插件（`plugin.json` + `hooks.json` + `mcp_config.json` + `skills/`） | `PreInvocation`（按需热注入）、`PostToolUse`（轻缓冲）、`Stop`（触发异步巩固） | stdio MCP（`zhi mcp`） |
| **Codex** | 原生插件（`.codex-plugin/plugin.json` + `hooks/hooks.json` + `.mcp.json` + `skills/`） | `SessionStart`（热注入）、`UserPromptSubmit` / `PostToolUse`（轻缓冲）、`PreCompact` / `Stop` / `SessionEnd`（触发异步巩固） | stdio MCP（`zhi mcp`） |
| **DeepSeek Harness (`dsh`)** | 原生 Cordis ESM 插件（`dsh plugin --profile desktop add ...`） | `dsh-system-prompt`（热注入）、`dsh-session`（记录事件与会话结束触发异步巩固） | `dsh-tools` 注册 `zhi_*` 工具，底层薄转发给 `zhi` CLI/IPC |

**跨端一致性测试（`tests/conformance/`）**：针对同一组标准场景（空间解析、捕获缓冲、暂停静默、热注入预算、检索过滤 `superseded`、人工修改保护、Fail-Open 超时），自动跑通 Core CLI + MCP + 三个适配器，确保切任何 Agent 行为不漂移。

---

## 7. 模型配置（BYOK / 本地模型）

`~/.zhi/config.yaml` 支持为不同任务分别指定模型（均走标准 OpenAI-compatible / Anthropic / Ollama 接口），兼顾效果与成本：

```yaml
models:
  extract:       # 轻量快速模型：负责过滤噪声与初步结构化提取
    provider: openai-compatible
    base_url: ...
    model: ...
  consolidate:   # 强推理模型：负责 Wiki 维护、多页合并、冲突替代判定
    provider: openai-compatible
    base_url: ...
    model: ...
  embed:         # Embedding 模型（可配本地 Ollama 或云端 API）
    provider: openai-compatible
    base_url: ...
    model: ...

budgets:
  startup_inject_tokens: 1500
  search_default_top_k: 8
  active_default_ttl_days: 14
```

---

## 8. 分阶段落地切片（Implementation Slices）

按垂直切片推进，每片都可独立测试、真实可用：

1. **Slice 1 — 内核底座与存储层**：Monorepo 脚手架、`StorageBackend`（`LocalFsStorage`）、Frontmatter 解析与校验、人工修改保护（`last_ai_hash` + 冲突保留）、并发锁、`zhi init / status / doctor`。
2. **Slice 2 — 派生检索引擎**：`index-sqlite`（SQLite WAL + `Intl.Segmenter` 中文 FTS5 BM25 + 向量存储与余弦检索 + Markdown 双链/实体轻量图 + RRF 状态时效融合 + `zhi reindex` 无损重建）。
3. **Slice 3 — 摄取与巩固管线**：统一 `SourceImporter`（会话/MD/网页/PDF/DOCX）、BYOK LLM 客户端、`zhi ingest / remember / forget / consolidate / lint / audit / rollback`、冲突替代（`supersedes`）与衰减归档。
4. **Slice 4 — MCP Server 与热注入装配**：`packages/mcp`（6 个标准工具）、预算化启动上下文装配、`staging/audit` 召回审计。
5. **Slice 5 — 三大宿主薄适配与一致性验收**：Antigravity、Codex、DeepSeek Harness 插件封装、安装脚本、以及 `tests/conformance` 跨端验收测试。
