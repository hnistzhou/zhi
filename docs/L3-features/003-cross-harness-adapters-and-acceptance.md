# L3 功能需求：003 三大宿主适配安装与端到端验收

> 层级：L3 功能需求（已交付归档，整合原 `E2E-ACCEPTANCE.md`）
> 状态：已交付
> 上位对齐：L1 [宪法](../L1-constitution/constitution.md)（第 11 条）· L2 [系统架构](../L2-design/system-architecture.md)

---

## 1. 背景与目标
通过极薄的宿主适配层把同一个 `~/.zhi` 接入 **Antigravity**、**Codex** 和 **DeepSeek Harness (`dsh`)**，保证三端共享同一套记忆、空间识别、6 工具语义与人工修改保护。

## 2. 交付范围
1. **全局 CLI Shim**：`~/.local/bin/zhi` 与 `~/.local/bin/zhi-mcp`，确保各宿主插件被复制到插件缓存目录或由 GUI 进程启动时稳定找到入口；所有宿主 `run-hook.sh` / `run-mcp.sh` 显式补充 `$HOME/.local/bin` 与 `$HOME/.bun/bin` 到 `PATH`。
2. **Antigravity 插件（`adapters/antigravity`）**：`plugin.json`、`hooks.json`（`PreInvocation` / `PostToolUse` / `Stop`）、`mcp_config.json` 与 7 个 Skills（含 `/zhi-consolidate`），通过 `antigravity plugin validate` 校验并安装。
3. **Codex 插件（`adapters/codex` + `.agents/plugins/marketplace.json`）**：支持本地 marketplace 官方安装（`codex plugin marketplace add` + `codex plugin add zhi@zhi`），启用 6 个 MCP 工具、生命周期 Hooks 与 7 个 Skills。
4. **DeepSeek Harness 插件（`adapters/dsh`）**：原生 Cordis ESM 插件，同步 `apply()`、`@deepseek-ai/dsh-tools` 6 工具注册、透传 `session.header.cwd` 精确识别工作区空间、A 档注入 + B 档首轮静默预召回、`turn/end` 轻量捕获（自动跳过沉淀元回合）。
5. **跨宿主一致性测试（`tests/conformance/conformance.test.ts`）**：验证 `packages/core` 纯净度门禁、三大适配器清单合法性、跨端读写/替代/暂停/Fail-Open 语义一致。

---

## 3. 端到端安装与人工验收清单

### 3.1 初始化与一键配置（`~/.zhi`）
```bash
bun run zhi setup
bun run zhi status
bun run zhi doctor
bun run zhi schedule install
bun run zhi schedule status
```
预期：`zhi doctor` 核心项全 `[OK]`，Embedding 为本机 Ollama `bge-m3:latest`，`launchd` 每日/每周任务已加载。

### 3.2 CLI 核心闭环与无损重建
```bash
bun run zhi remember --title "索引选型" --kind decision --scope space:zhi "使用 bun:sqlite + Intl.Segmenter 实现中英文 BM25。"
bun run zhi ingest ./docs/L1-constitution/constitution.md --scope space:zhi
bun run zhi search "中英文 BM25"
bun run zhi context .
bun run zhi audit

# 删库无损重建（宪法第 2 条）
rm -f ~/.zhi/index/zhi.sqlite*
bun run zhi reindex
bun run zhi search "中英文 BM25"
```

### 3.3 三大宿主挂载命令
- **Antigravity**：
  ```bash
  antigravity plugin validate ./adapters/antigravity
  antigravity plugin install ./adapters/antigravity
  antigravity plugin list
  ```
- **Codex**：
  ```bash
  codex plugin marketplace add . --json
  codex plugin add zhi@zhi --json
  codex mcp get zhi
  ```
- **DeepSeek Harness (`dsh`)**（需使用 DSH 自带 pnpm v11）：
  ```bash
  dsh plugin --profile desktop add ./adapters/dsh
  dsh plugin --profile web add ./adapters/dsh
  ```
  > 注：DSH 中需使用 **`Standard`（Agent）模式**；DSH 的 `chat` 纯聊天预设内核会主动屏蔽所有第三方插件上下文与工具。

### 3.4 跨宿主实机验收要点
1. **A 档启动注入（0 工具调用）**：在一个宿主沉淀偏好与近期关注后，新开另一个宿主会话直接提问，应直接体现偏好与 `working/active.md` 内容。
2. **C 档跨宿主检索**：在 Codex 中询问此前在 DSH 沉淀的决策或 Playbook，能自动调用 `zhi_search` / `zhi_read` 命中并回指 `raw:` 原文。
3. **来源亲和与宿主内提醒**：`bun run zhi consolidate --daily` 仅由无头 CLI 消化对应宿主（如 `codex` / `opencode`），`antigravity` / `dsh` 队列严格保留并在对应宿主下次启动时提示沉淀。
4. **人工修改保护（宪法第 2、4 条）**：手改 AI 生成的 Wiki `.md` 后再次触发巩固，人类正文原封不动，AI 提议落入 `~/.zhi/staging/conflicts/`。

## 4. 已同步回写的 L2 文档
- [L2-design/system-architecture.md](../L2-design/system-architecture.md)
