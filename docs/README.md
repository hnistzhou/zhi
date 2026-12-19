# Zhi 文档体系（L1 / L2 / L3）

本项目文档按**变更频率**和**约束层级**分为三层，避免“原则、全局设计与单次功能迭代”混在一起：

| 层级 | 目录 | 定位 | 变动频率 | 维护规则 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 宪法** | [L1-constitution/](L1-constitution/) | 项目定位、知识管理五层蓝图、12 条工程宪法 | **极低** | 最高约束；任何设计与代码与 L1 冲突时以 L1 为准。确需破例时必须先修订 L1。 |
| **L2 全局设计** | [L2-design/](L2-design/) | 全局产品设计、系统架构设计、知识闭环与调度机制 | **中（定期维护）** | 描述系统的“当前全局真相”。每次 L3 功能迭代改变了产品交互、数据结构或架构边界后，必须同步回写对应的 L2 文档。 |
| **L3 功能需求** | [L3-features/](L3-features/) | 按迭代编号归档的功能需求文档（PRD）与验收标准 | **高（按迭代新增）** | 每次新功能迭代新建 `NNN-<slug>.md`（参考 [TEMPLATE.md](L3-features/TEMPLATE.md)）；完成后标为 `已交付` 归档，不再作为全局架构权威。 |

---

## 目录索引

### L1 · 宪法层
- [L1-constitution/constitution.md](L1-constitution/constitution.md) — Zhi 定位、知识管理五层蓝图与 12 条工程宪法（v1.0）

### L2 · 全局设计层（持续维护的当前真相）
- [L2-design/product-design.md](L2-design/product-design.md) — 全局产品设计（用户心智、三档上下文注入、写入分级、隐式偏好双阶晋升、跨宿主隐私边界）
- [L2-design/system-architecture.md](L2-design/system-architecture.md) — 全局系统架构（技术栈、`~/.zhi` 存储契约、混合检索引擎、Monorepo 与 6 个 MCP 工具边界）
- [L2-design/knowledge-loop-and-scheduling.md](L2-design/knowledge-loop-and-scheduling.md) — 知识闭环与调度架构（来源亲和分桶路由、`in-host` 两步协议、防递归门禁、`launchd` 节拍）

### L3 · 功能需求层（按功能迭代记录）
- [L3-features/TEMPLATE.md](L3-features/TEMPLATE.md) — 新功能需求文档模板
- [L3-features/001-core-storage-and-hybrid-index.md](L3-features/001-core-storage-and-hybrid-index.md) — 核心存储、混合检索、CLI 与 MCP 基础能力（已交付）
- [L3-features/002-knowledge-loop-and-source-affinity.md](L3-features/002-knowledge-loop-and-source-affinity.md) — 无人值守闭环、偏好自动晋升与来源亲和分桶（已交付）
- [L3-features/003-cross-harness-adapters-and-acceptance.md](L3-features/003-cross-harness-adapters-and-acceptance.md) — 三大宿主适配安装与端到端验收（已交付）
- [L3-features/004-hot-cold-lifecycle-and-discovery.md](L3-features/004-hot-cold-lifecycle-and-discovery.md) — 热冷生命周期、防碎片更新与知识驾驶舱（已交付）
