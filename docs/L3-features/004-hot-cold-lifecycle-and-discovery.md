# L3 功能需求：004 热冷生命周期、防碎片更新与知识驾驶舱

> 层级：L3 功能需求（已交付归档）
> 状态：已交付
> 上位对齐：L1 [宪法](../L1-constitution/constitution.md)（第 2、3、9、10 条）· L2 [产品设计](../L2-design/product-design.md)（§3、§6）· L2 [系统架构](../L2-design/system-architecture.md)

---

## 1. 背景与要解决的问题
随着知识库从几十篇增长到数百甚至数千篇，现有实现存在三个中长期瓶颈：
1. **目录与预召回膨胀**：`_index.md` 目前平铺空间内全部页面，篇数增多后会撑爆 A 档 1500 token 预算；B 档预召回未做热集过滤，可能混入陈旧记录。
2. **只增不改导致碎片堆积**：`consolidate` 提取时看不到同空间已有页面清单，同主题反复讨论会新建多篇重复短页，拉低 C 档 `top_k=8` 信噪比。
3. **缺少发现与淘汰闭环**：除显式 `ttl_days` 外，缺乏基于真实使用频率的冷热分层与长期孤立废页软淘汰；也没有聚合冲突、近期沉淀与重复页对的轻量可读入口。

## 2. 目标与非目标
- **要做**：
  - 在派生层 `index/zhi.sqlite` 追踪每篇文档的 `recall_count` 与 `last_recalled_at`（不污染原 `.md` 文件）；
  - 实现 90 天逻辑热集过滤（A 档 `_index.md` Top-20 硬上限、B 档严格限热集、C 档全量活跃库检索且热集排序优先）；
  - 实现 365 天 0 召回且 0 活跃入链、非 `pinned` 孤立页面的周度软退休（标 `status: retired`，物理文件保留）；
  - `consolidate` 注入同空间已有活跃页面清单，支持优先 **Update-in-Place**（避免新建碎片页）；
  - 巡检增加高相似度重复候选对检测（`cosine > 0.88`），并自动生成纯 Markdown 知识驾驶舱 `wiki/_dashboard.md`；
  - 补充 `/zhi-garden` 维护 Skill 与 `config.yaml` 自定义稳定领域空间清单。
- **明确不做**：
  - 不做独立 Web/桌面 GUI；
  - 不按时间物理删除 `.md` 文件或搬移目录（保证 Obsidian 双链不断、零误删风险）。

## 3. L1 / L2 对齐检查
- **L1 对齐**：无冲突（完全符合第 2 条派生可重建、第 9 条预算上限、第 10 条允许遗忘）。
- **已同步回写 L2**：[product-design.md](../L2-design/product-design.md)（§3、§6）、[system-architecture.md](../L2-design/system-architecture.md)（§2.1、§3）、[knowledge-loop-and-scheduling.md](../L2-design/knowledge-loop-and-scheduling.md)（§5）。

## 4. 功能需求与交互边界

### 4.1 召回热度追踪（派生层）
- `index/zhi.sqlite` 新增文档热度字段（或在 `documents` / 独立 `telemetry` 表中记录 `recall_count`、`last_recalled_at`），当 `zhi_read` 展开某文档或 `zhi_search` 命中高分卡片时更新。
- 删库 `zhi reindex` 时允许从 `staging/audit/` 尽力恢复近期召回时间戳（无 audit 时回退 `updated_at`）。

### 4.2 逻辑热集与分档规则
- **热集（Hot）**：`pinned = true` OR `created_at/updated_at <= 90d` OR `last_recalled_at <= 90d`（窗口 `hot_window_days: 90` 可配）。
- **A 档启动注入**：`wiki/spaces/<slug>/_index.md` 渲染或注入时按 `pinned > 近期召回热度 > updated_at` 仅展示 Top-20 热条目，超出部分折叠为 `…（另有 N 篇历史页，可用 zhi_search 查阅）`。
- **B 档首轮预召回**：仅在热集文档中检索。
- **C 档主动 `zhi_search`**：全量活跃库检索（`status = active`），热集加权优先于冷集；显式 `include_history: true` 才包含 `superseded` 与 `retired`。

### 4.3 源头防碎片（Update-in-Place）与 365 天孤立软退休
- `buildConsolidationUserPrompt` 注入当前批次涉及空间的活跃页面清单（`id | title | kind | uri`，上限每空间 40 条），提取 Schema 新增可选 `update_target_id?: string | null`：命中已有主题页时走受 Human-Wins 保护的原页补充更新。
- `consolidate --weekly` 扫描 `wiki/` 下 `status = active && pinned = false` 页面：若 `max(updated_at, last_recalled_at) > 365d` 且无其他活跃页面 `[[双链]]` 指向它，自动标为 `status: retired` 并记入 `wiki/log.md`（物理文件不删）。

### 4.4 知识驾驶舱（`wiki/_dashboard.md`）与 `/zhi-garden`
- `consolidate` 与 `lint` 结束时自动刷新纯 Markdown 派生视图 `wiki/_dashboard.md`（包含红灯待处理冲突、向量相似度 `> 0.88` 的疑似重复页对、近 7 天新增/更新、Top-10 高频核心资产、未来 14 天内将软退休的冷页）。
- 在 Antigravity / Codex 适配器新增 `/zhi-garden` Skill：引导 Agent 读 `_dashboard.md` 与 `staging/conflicts/`，与用户逐项确认合并重复页、解决冲突或钉选关键页。
- `config.yaml` 支持可选 `spaces: string[]` 声明稳定非代码领域空间，注入提取 prompt 提升跨领域归类准确度。

## 5. 验收标准
- **自动化验证**：
  - `bun run typecheck && bun test` 全绿；
  - 新增单元测试覆盖：90 天热集过滤（A 档 Top-20 截断、B 档排除冷页、C 档全量命中且热页排前）、`zhi_read` 触发冷页回热、365 天孤立页自动 `retired`（有活跃入链或 `pinned: true` 豁免）、`update_target_id` 原页补充且遵守 Human-Wins 保护、高相似度重复检测与 `_dashboard.md` 生成。
- **端到端人工验收**：
  - 在 Obsidian 打开 `~/.zhi/wiki/_dashboard.md`，确认全部链接可点击跳转、最近 7 天沉淀与冲突清单清晰可读；
  - 对已有 Wiki 主题做二次讨论并巩固，确认优先更新原页而非新建重复碎片页。
