# Zhi 端到端人工验收清单

以下按「本地 CLI → 模型配置 → 三大宿主挂载 → 跨端联调」顺序，逐步验收整个系统。

---

## 1. 初始化本地库（`~/.zhi`）

```bash
# 在仓库根目录执行
bun run zhi init
bun run zhi status
bun run zhi doctor
```

预期：
- 生成 `~/.zhi/` 下的五层目录（`raw/`、`profile/`、`working/`、`wiki/`、`staging/`、`index/`）与 `config.yaml`、`state.json`。
- `zhi doctor` 所有关键检查项为 `[OK]`（模型尚未配置前 `models_configured` 显示 `[WARN]` 属正常）。

---

## 2. 配置模型（可选，但建议配好以验收 LLM 巩固与 RAG）

编辑 `~/.zhi/config.yaml`，按你的 BYOK 或本地 Ollama 填写 `extract` / `consolidate` / `embed`：

```yaml
models:
  extract:
    provider: openai-compatible
    base_url: https://your-endpoint/v1
    model: your-fast-model
    api_key_env: OPENAI_API_KEY
  consolidate:
    provider: openai-compatible
    base_url: https://your-endpoint/v1
    model: your-strong-model
    api_key_env: OPENAI_API_KEY
  embed:
    provider: openai-compatible
    base_url: https://your-endpoint/v1
    model: text-embedding-3-small
    api_key_env: OPENAI_API_KEY
```

---

## 3. CLI 核心闭环验收

```bash
# 1) 写入个人偏好与一条项目决策
bun run zhi remember --title "文档风格" --kind preference "写工程文档直接说人话，少用套话。"
bun run zhi remember --title "索引选型 v1" --kind decision --scope space:zhi "使用 bun:sqlite + Intl.Segmenter 实现中英文 BM25。"

# 2) 导入一份本地 Markdown/HTML/DOCX 文件进 Raw 层
bun run zhi ingest ./docs/CONSTITUTION.md --scope space:zhi

# 3) 验证混合检索、详情展开、预算化热上下文与审计日志
bun run zhi search "中英文 BM25 索引"
bun run zhi context .
bun run zhi audit

# 4) 验证派生索引无损重建（宪法第 2 条）
rm -f ~/.zhi/index/zhi.sqlite*
bun run zhi reindex
bun run zhi search "中英文 BM25"

# 5) 验证暂停/恢复与巡检
bun run zhi pause --reason "临时隐私工作"
bun run zhi status
bun run zhi resume
bun run zhi lint
```

---

## 4. 挂载并验收三大宿主

### 4.1 Antigravity
```bash
# 安装本地适配插件（确保 ZHI_REPO_ROOT 指向本仓库，或把 zhi/zhi-mcp 软链到 PATH）
antigravity plugin install /Users/bob/.t3/projects/zhi/adapters/antigravity
antigravity plugin list
```
新开会话验证：
- 确认模型可见 `zhi_search`、`zhi_read`、`zhi_remember`、`zhi_ingest`、`zhi_forget`、`zhi_status` 6 个 MCP 工具；
- 提问“帮我搜一下 zhi 里的索引选型”，确认能命中并回查原文出处。

### 4.2 Codex
在 `~/.codex/config.toml` 或通过 `codex plugin marketplace add` 指向本地 `adapters/codex`（或在 MCP 配置中直接挂 `bun run /Users/bob/.t3/projects/zhi/packages/mcp/src/bin.ts --harness codex`），新开会话验证：
- 启动时能注入 `~/.zhi/profile/preferences.md` 和当前空间导航；
- 对话中调用 `zhi_remember` 写入的新决策，立刻能在 Antigravity 和 CLI 里搜到。

### 4.3 DeepSeek Harness (`dsh`)
使用 DSH 内置的 pnpm 安装本地插件（以 `desktop` 或 `web` profile 为例）：
```bash
# 需确保 PATH 中 pnpm 为 DSH 对应的 pnpm v11，或直接将 adapters/dsh 写入 cordis.patch.yml
dsh plugin --profile web add /Users/bob/.t3/projects/zhi/adapters/dsh
dsh --profile web --dump-config | grep -A3 zhi-dsh
```
重启 DSH 后新开会话验证：
- 系统提示词中自动注入 `zhi:context`；
- 工具列表包含 `zhi_search / zhi_read / zhi_remember / zhi_ingest / zhi_forget / zhi_status`；
- 在 DSH 中调用 `zhi_remember` 写入内容后，切回 Antigravity 或 Codex 能立刻 `zhi_search` 命中。

---

## 5. 人工修改保护验收（宪法第 2、4 条）
1. 用编辑器或 Obsidian 直接打开 `~/.zhi/wiki/spaces/zhi/decisions/` 下由 AI 生成的一篇 `.md`，手动修改正文并保存；
2. 再次触发 `zhi consolidate`（或让 AI 通过 `zhi_remember` 尝试覆写同一路径）；
3. 确认你手动修改的正文**原封不动**，AI 的提议被安全保留在 `~/.zhi/staging/conflicts/` 下且记入 `~/.zhi/wiki/log.md`。
