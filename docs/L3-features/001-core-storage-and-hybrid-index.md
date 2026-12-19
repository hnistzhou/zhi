# L3 功能需求：001 核心存储、混合检索与基础入口（MVP）

> 层级：L3 功能需求（已交付归档）
> 状态：已交付
> 上位对齐：L1 [宪法](../L1-constitution/constitution.md) · L2 [系统架构](../L2-design/system-architecture.md)

---

## 1. 背景与目标
搭建 `zhi` 的可运行内核：让用户通过本地 `~/.zhi` 存储五层知识文件、支持中英文混合检索与关系图扩展、保护人工修改不被覆盖，并提供标准 CLI 与 MCP Server 入口。

## 2. 交付范围
1. **核心存储层（`packages/core`）**：
   - `StorageBackend` 接口与 `LocalFsStorage`（原子写、SHA-256 CAS 乐观锁、路径穿越校验、PID 文件锁）；
   - ULID 生成、Markdown/YAML Frontmatter 编解码（支持 Unicode URI）、`[[双链]]` 提取；
   - Human-Wins 人工编辑保护（`last_ai_hash` 校验，冲突安全写入 `staging/conflicts/`）；
   - 空间解析（Git remote repo slug 优先，降级目录 basename）。
2. **派生检索引擎（`packages/index-sqlite`）**：
   - SQLite WAL 单文件索引（`index/zhi.sqlite`）；
   - `Intl.Segmenter('zh-CN')` + CJK Bigram 中文分词与 FTS5 BM25 检索；
   - float32 向量余弦相似度检索 + 1-hop 实体/双链/替代关系图扩展 + RRF 状态/时效/空间融合排序；
   - `zhi reindex` 删库无损全量重建。
3. **摄取与治理管线（`packages/pipeline`）**：
   - 统一 `SourceImporter`（文本、Markdown、HTML、URL、DOCX、PDF，内容哈希去重）；
   - `remember`、`ingest`、`forget`、`consolidate`、`lint`、`audit`、`setup`（Ollama `bge-m3` 探测与一键配置）；
   - 程序化 `raw:` 溯源门禁、`supersedes` 演进链与 `ttl_days` 衰减清理。
4. **通用入口（`packages/cli`、`packages/mcp`）**：
   - 完整 `zhi` CLI 子命令与 Fail-Open Hook 入口；
   - 标准 stdio JSON-RPC 2.0 MCP Server（6 个核心工具）。

## 3. 验收标准（已通过）
- `bun run typecheck` 0 错误；
- `packages/core`、`packages/index-sqlite`、`packages/pipeline`、`packages/mcp`、`packages/cli` 单元测试全绿（所有测试使用 `mkdtemp` 隔离目录，不碰真实 `~/.zhi`）；
- 删除 `~/.zhi/index/zhi.sqlite` 后运行 `zhi reindex` 可完整无损恢复检索与向量；
- 手动编辑 AI 生成的 `.md` 后再次触发 AI 写入，人类正文零改动、提议写入 `staging/conflicts/`。

## 4. 已同步回写的 L2 文档
- [L2-design/system-architecture.md](../L2-design/system-architecture.md)
