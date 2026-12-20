# L2 系统架构设计（System Architecture）

> 层级：L2 全局设计（随功能迭代定期维护）
> 上位约束：L1 [宪法与知识管理蓝图](../L1-constitution/constitution.md)（全 12 条）
> 关联文档：[产品设计](product-design.md) · [知识闭环与调度架构](knowledge-loop-and-scheduling.md)
> 状态：当前生效（v1.2）

---

## 1. 技术栈选型与取舍

**核心选型：TypeScript（ESM）+ Bun 运行时 + SQLite（`bun:sqlite` 内置 FTS5）**

| 维度 | TypeScript + Bun（选用） | Python | 纯 Node 22/23 | Rust / Go |
| :--- | :--- | :--- | :--- | :--- |
| 跨宿主一致性 | 一套语言打穿 Core、CLI、MCP、DSH Cordis 插件及未来扩展 | 接 DSH 仍需 TS，被迫维护双内核 | 同左 | 接插件仍需 TS 壳 |
| SQLite + FTS5 零编译 | `bun:sqlite` 原生内置 FTS5，无 C++ 编译痛点 | 系统 sqlite3 版本不统一 | Node 23.9 内置 `node:sqlite` 未编入 FTS5；`better-sqlite3` 在多 ABI 下易崩 | 需分发多平台二进制 |
| Hook 启动速度 | Bun 启动 ~20–40ms，远低于 3s 超时 | ~40–80ms | ~60–120ms | <10ms（前期迭代慢） |
| 中英文 BM25 | 内置 `Intl.Segmenter('zh-CN')` + CJK Bigram 零依赖分词 | 需装三方分词包 | 需装三方分词包 | 需引入分词库 |

### 关键技术决策
- **检索存储单文件化**：所有派生索引（float32 BLOB 向量、FTS5 倒排表、实体/双链轻量图、文档元数据缓存）统一放在 `~/.zhi/index/zhi.sqlite`（WAL 模式），零外部数据库依赖。
- **中文分词方案**：写入 FTS5 前用 `Intl.Segmenter('zh-CN', { granularity: 'word' })` + CJK Bigram 切词，同时保留英文原词与代码标识符（如 `bun:sqlite`）。
- **DSH（Node ESM）边界**：DSH Desktop 运行在 Electron/Node 进程中，DSH 插件不直接加载 `bun:sqlite`，而是通过薄壳调用本地 `zhi` CLI，隔离运行时差异（宪法第 11 条）。

---

## 2. `~/.zhi` 目录结构与存储抽象

### 2.1 目录树（精确映射 L1 蓝图 5 层）

```text
~/.zhi/
├── config.yaml                 # 模型路由(host/BYOK/ollama)、预算、loop 参数
├── state.json                  # 运行态元数据(paused 状态、上次巩固/重建时间)
│
├── raw/                        # ① 原始资料（只追加、不可变）
│   └── YYYY/MM/
│       ├── <ulid>.raw.md       # 归一化文本 + frontmatter（来源/时间/空间/原文hash）
│       └── <ulid>.orig.<ext>   # 可选：原始二进制附件（PDF/DOCX等）
│
├── profile/                    # ② 长期画像（慢变、极短、常驻直读）
│   ├── preferences.md          # 用户偏好
│   ├── interests.md            # 长期兴趣
│   └── principles.md           # 通用个人原则
│
├── working/                    # ③ 近期态势与情景记忆（快变 + 按时间）
│   ├── active.md               # 近期关注与进行中事项（带 ttl_days 滚动更新）
│   ├── daily/YYYY-MM-DD.md     # 按天流水摘要
│   └── tasks/<space>-<slug>.md # 关键历史任务复盘归档
│
├── wiki/                       # ④ 萃取知识库（LLM-Wiki，互链 .md）
│   ├── index.md                # 极简顶层总览
│   ├── _dashboard.md           # 自动刷新的纯 Markdown 知识驾驶舱（派生视图，Obsidian 直开）
│   ├── log.md                  # 变更审计日志（超限按月轮转至 wiki/logs/）
│   ├── spaces/<space-slug>/
│   │   ├── _index.md           # 空间子索引（MOC）
│   │   ├── concepts/           # 领域概念与资料要点（是什么）
│   │   ├── decisions/          # 架构/业务决策与约束（为什么）
│   │   └── playbooks/          # 踩坑总结与操作做法（怎么做）
│   └── general/                # 跨空间通用知识页
│
├── staging/                    # 轻捕获缓冲与并发隔离区（不进知识层）
│   ├── inbox/                  # Hook 独立追加文件：<harness>-<session>.jsonl
│   ├── candidates/profile.json # 隐式偏好双阶晋升候选池
│   ├── prepared/<harness>.json # 宿主内 --prepare/--apply 临时批次清单
│   ├── conflicts/              # 自动整理与人工编辑冲突时的保留副本
│   ├── logs/                   # launchd 定时任务运行日志
│   └── audit/                  # 召回与写入审计日志
│
└── index/                      # ⑤ 纯派生索引（删掉可随时无损重建）
    └── zhi.sqlite              # FTS5(BM25) + 向量表(RAG) + 轻量关系图
```

### 2.2 统一文档 Frontmatter 契约

所有 `profile/`、`working/`、`wiki/` 下的 `.md` 使用标准 YAML Frontmatter（Obsidian 原生兼容，URI 支持 Unicode 字母数字 `/^zhi:\/\/[\p{L}\p{N}._/-]+$/u`）：

```yaml
---
id: 01JXYZ...                   # 全局唯一 ULID
uri: zhi://space/zhi/decisions/sqlite-index
scope: space:zhi                # personal | space:<slug>[/<subpath>] | session:<id>
kind: decision                  # preference | interest | principle | active | daily | task | concept | decision | playbook | index
status: active                  # candidate | active | superseded | retired
pinned: false                   # true 时免于自动衰减归档
ttl_days: null                  # 强时效条目有效期（active 默认 14 天）
supersedes: []                  # 本页替代的旧条目 ID 列表
superseded_by: null             # 被替代后的新条目 ID
sources:                        # 原文出处（强制指向 raw:<ulid>）
  - raw:01JXYA...
entities:                       # 用于派生轻量关系图
  - sqlite
  - fts5
created_at: 2026-12-18T08:00:00Z
updated_at: 2026-12-18T08:30:00Z
last_ai_hash: sha256:...        # 上次 AI 写入后的正文哈希（null 表示人类主导文件）
---
```

### 2.3 人工修改保护与多端并发安全（宪法第 2、4 条）

1. **Hook 零锁并发写入**：按 `<harness>-<session>.jsonl` 独立追加，多宿主同时运行互不抢锁。
2. **原子写与文件锁**：整理器执行前获取 `.consolidate.lock`（带 PID 存活检测防僵尸锁），所有落盘走「写临时文件 → 原子 `rename`」。
3. **Human-Wins 冲突守卫**：
   - AI 改写文件前比对当前磁盘正文哈希与 `last_ai_hash`：一致则更新；不一致或 `last_ai_hash: null` 时绝不覆盖正文，将 AI 提议写入 `staging/conflicts/<id>-<ts>.proposed.md` 并记入 `wiki/log.md`。
   - 例外（无损追加）：共享 `profile/*.md` 上达标自动晋升的**全新独立偏好小节**，在确认不修改已有正文且保留原 `last_ai_hash` 的前提下做尾部纯追加。

### 2.4 云端可演进存储抽象（宪法第 1 条）

`packages/core` 所有读写均通过 `StorageBackend` 接口（绝不硬编码 `~/.zhi` 或引入 `adapters/*`）：

```ts
export interface StorageBackend {
  read(logicalPath: string): Promise<FileSnapshot | null>; // 含 content + etag + mtime
  write(logicalPath: string, content: string, expectedEtag?: string): Promise<WriteResult>; // CAS 乐观锁
  append(logicalPath: string, line: string): Promise<void>;
  list(prefix: string): Promise<FileEntry[]>;
  delete(logicalPath: string): Promise<void>;
  acquireLock(name: string, ttlMs: number): Promise<LockHandle | null>;
}
```

- **当前实现**：`LocalFsStorage`（`etag` 为内容 SHA-256）。
- **云端演进**：后续只需实现 `S3Storage` / `GitSyncStorage` / `RemoteApiStorage`；`index/zhi.sqlite` 永远只在端侧本地重建，不同步二进制数据库文件。

---

## 3. 四条核心数据流

1. **统一导入链（Ingest，宪法第 12 条）**：文本 / Markdown / HTML / URL / DOCX / PDF → `SourceImporter`（按内容哈希去重）→ 不可变 `raw/YYYY/MM/<ulid>.raw.md` → 增量建索引 + 入 `staging/inbox/` 排队。
2. **轻捕获链（Hook Capture，宪法第 8 条）**：宿主生命周期 Hook 检查 `ZHI_CAPTURE_DISABLED`、`state.paused` 与沉淀元回合过滤后，极速追加进 `staging/inbox/`，任何异常以退出码 `0` 静默放行（Fail-Open）。
3. **慢整理与巩固链（Consolidate）**：按来源 `harness` 分桶隔离执行（详见 [知识闭环与调度架构](knowledge-loop-and-scheduling.md)），经程序 `raw:` 溯源门禁、双阶偏好晋升、`supersedes` 演进、TTL 衰减、`wiki/index.md` 与 `wiki/log.md` 维护、以及增量向量/图索引更新。
4. **分层召回与渐进读取链（Recall & Read）**：
   - **A 档**：预算化启动上下文（`assembleStartupContext`），目录仅展示单空间热集 Top-20（`pinned` / 近 90 天活跃或被召回）；
   - **B 档**：首轮高置信静默预召回（`assembleFirstTurnPreRecall`），严格限定热集；
   - **C 档**：全量活跃库三路并行混合检索（SQLite FTS5 中文 BM25 + 余弦向量 RAG + 1-hop 实体/双链图扩展）经 RRF + 状态/热冷/空间权重融合排序，默认过滤 `superseded` / `retired`（含 365 天孤立冷页软退休），返回紧凑卡片并记录召回热度（`recall_count` / `last_recalled_at`）与 `staging/audit/`，按需 `zhi_read` 展开全文。

---

## 4. 代码仓结构与对外契约（CLI + MCP）

### 4.1 Monorepo 包布局

```text
zhi/
├── packages/
│   ├── core/               # 领域类型、ULID、StorageBackend、Markdown/Frontmatter 编解码、Human-Wins 保护
│   ├── index-sqlite/       # 派生 SQLite WAL 引擎：中文 FTS5 BM25 + 向量 + 轻量图 + RRF + reindex
│   ├── pipeline/           # SourceImporter、HostCliLlmRunner、分桶巩固、偏好候选池、预召回、setup、schedule
│   ├── cli/                # `zhi` 命令行、Hook 入口与宿主内 --prepare/--apply 桥接
│   └── mcp/                # 标准 stdio JSON-RPC 2.0 MCP Server（6 核心工具）
├── adapters/
│   ├── antigravity/        # Antigravity 原生插件（plugin.json, hooks.json, mcp_config.json, 7 skills）
│   ├── codex/              # Codex 原生插件（.codex-plugin/, hooks/, .mcp.json, 7 skills）
│   └── dsh/                # DeepSeek Harness 原生 Cordis ESM 插件（薄壳转发 zhi CLI）
├── .agents/plugins/        # Codex 本地 marketplace 清单（marketplace.json）
├── tests/conformance/      # 跨宿主一致性与核心纯净度门禁测试
└── docs/
    ├── README.md           # 文档导航与维护契约
    ├── L1-constitution/    # L1 宪法（极低频）
    ├── L2-design/          # L2 全局设计（定期维护）
    └── L3-features/        # L3 功能需求与验收（按迭代归档）
```

### 4.2 MCP 工具集（克制、高信号，共 6 个核心工具）

| 工具 | 职责 | 说明 |
| :--- | :--- | :--- |
| `zhi_search` | 多路混合检索 | 支持 `query`、`scope`、`kind`、`top_k`、`include_history`、`include_raw`；返回紧凑卡片并记审计 |
| `zhi_read` | 按 ID/URI/路径展开详情 | 读取完整 `.md` 页面、Wiki 目录、出/入双链与 `raw:` 原文证据 |
| `zhi_remember` | 显式沉淀记忆/知识 | 用于明确“记住”或重要讨论拍板；支持 `supersedes`、`pinned`、`ttl_days` |
| `zhi_ingest` | 导入原始资料 | 接收文本、本地文件路径或 URL，走统一导入链落 `raw/` |
| `zhi_forget` | 精准淘汰/删除 | 默认标为 `retired`（可选 `--hard` 物理删除） |
| `zhi_status` | 可观测、控制与宿主内沉淀 | 支持 `status` / `doctor` / `audit` / `pause` / `resume` / `consolidate_prepare` / `consolidate_apply` |

### 4.3 核心 CLI 命令

- **初始化与配置**：`zhi init` / `zhi setup` / `zhi doctor` / `zhi status` / `zhi space [dir]`
- **检索与读写**：`zhi search <q>` / `zhi read <id>` / `zhi remember` / `zhi ingest` / `zhi forget`
- **上下文与闭环**：`zhi context [dir] [--harness <name>]` / `zhi prerecall <q>` / `zhi consolidate [--daily|--weekly|--harness|--prepare|--apply]` / `zhi schedule <install|status|uninstall>`
- **运维与审计**：`zhi reindex` / `zhi lint` / `zhi audit` / `zhi pause` / `zhi resume`
- **宿主内部入口**：`zhi hook <event> --harness <name>` / `zhi mcp`

---

## 5. 三大宿主薄适配边界（宪法第 11 条）

所有宿主共享同一份 `~/.zhi`、同一套空间识别规则（Git remote repo slug 优先，否则目录 basename）和同一套 6 工具语义：

| 宿主 | 集成形态 | 生命周期对接 | 工作目录与工具接入 |
| :--- | :--- | :--- | :--- |
| **Antigravity** | 原生插件（`antigravity plugin install adapters/antigravity`） | `PreInvocation`（A 档注入 + 待沉淀提醒）、`Stop`（轻缓冲） | stdio MCP（`zhi-mcp --harness antigravity`）+ 统一 5 skills（`remember` / `ingest` / `search` / `review` / `status`） |
| **Codex** | 原生插件（`codex plugin marketplace add .` + `codex plugin add zhi@zhi`） | `SessionStart`（A 档注入）、`UserPromptSubmit` / `PostToolUse` / `PreCompact` / `Stop` / `SessionEnd`（轻缓冲） | stdio MCP（`./hooks/run-mcp.sh`）+ 7 skills |
| **DeepSeek Harness (`dsh`)** | 原生 Cordis ESM 插件（`dsh plugin --profile desktop/web add adapters/dsh`） | `system-prompt/assemble`（A 档注入 + B 档首轮预召回）、`session/event`（`turn/end` 轻缓冲，跳过沉淀元回合） | 透传 `session.header.cwd` 精确解析 `space:<slug>`；经 `@deepseek-ai/dsh-tools` 注册同款 6 工具（`Standard` 模式下完整生效；DSH `chat` 预设内核会屏蔽所有插件上下文与工具） |
