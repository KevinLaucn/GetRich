# 搞钱办 · 项目技能入口

**各业务技能共用 [CodeGraph 查询流程](../docs/development.md#codegraph)。** 有索引时，先用 `codegraph_explore` 找真实入口、调用方与受影响的测试，再针对缺口查源码。没有索引时直接使用常规检索。

默认通用工程流程由根目录 AGENTS.md 路由至固定版本 pstack；本页仅导航 GetRich 业务技能，不另建通用流程。安装与 IDE 差异见 [pstack 工程工作流](../docs/development.md#pstack-工程工作流)。

项目通用约定以 [根目录 AGENTS.md](../AGENTS.md) 与 [全局架构规范](../docs/architecture.md) 为准（涵盖模块化单体、Rust Crate 依赖方向、实体/ID/时间/金额/状态机、权限审计、新模块 20 项接入清单及 ADR 摘要）。按任务选择相应技能，非 UI 任务不必加载 UI 技能。

页面、组件和动画任务统一遵循 [UI 规范的固定执行流程](../docs/ui.md#固定执行流程)：先查现有实现，再问 ReUI MCP 推荐，读取官方 API 与示例后复用接入；不要自行手搓替代组件或动画。

| 技能                    | 什么时候用                                    | 入口                                                     |
| ----------------------- | --------------------------------------------- | -------------------------------------------------------- |
| `getrich-bugfix`        | pstack Bug Fix 的 GetRich 专属约束、数据权威与回归门禁；降级时仍执行 | [SKILL.md](skills/getrich-bugfix/SKILL.md) |
| `facai-ui`              | 制作或更新任何独立 HTML 预览、修改 UI、修复样式、引入组件或验收交互 | [SKILL.md](skills/facai-ui/SKILL.md) → [docs/ui.md](../docs/ui.md) |
| `shadcn`                | 查找、安装、组合或更新 shadcn/ReUI 组件       | [SKILL.md](skills/shadcn/SKILL.md)                       |
| `migrate-radix-to-base` | 只有明确需要把 Radix 组件改为 Base UI 时      | [SKILL.md](skills/migrate-radix-to-base/SKILL.md)        |
| `facai-api-contracts` | 新增、修改或验收 API、数据访问和接口兼容性 | [SKILL.md](skills/facai-api-contracts/SKILL.md) → [共享契约](../docs/contracts/README.md) · [后台任务](../docs/background-jobs.md) |
| `gmail-api` | 开发或排查 Gmail 官方 REST API 集成：OAuth、Watch+History、MIME、Labels、发件对账、DSN 与 Restricted Scopes | [SKILL.md](skills/gmail-api/SKILL.md) → [验收指南](../docs/gmail-migration-acceptance.md) |
| `facai-mail-deploy` | 部署邮件服务、配置 Gmail Pub/Sub Push、验收增量同步或对账 | [SKILL.md](skills/facai-mail-deploy/SKILL.md) → [部署说明](../docs/production-https.md) |
| `zernio-api` | 开发 Zernio 集成：账号、社媒收件箱、发布与 Webhook，按需查阅 | [SKILL.md](skills/zernio-api/SKILL.md) → [项目接入说明](../docs/zernio.md) |
| `getrich-zernio-inbox` | 搞钱办 Zernio 私信、回复、Webhook 和验收 | [SKILL.md](skills/getrich-zernio-inbox/SKILL.md) |

**Zernio 来源：** [官方 API 技能固定版本](https://github.com/zernio-dev/zernio-api/tree/ecd706bf86b09504d7326ead36189fddbfd7e4b9)（MIT）。项目后端由 Rust 适配器直接调用 REST API v2；新增功能先核对 v2 契约，不混用 v1 的响应结构。Codex MCP OAuth 与后端 API Key 是两套独立凭据。技能仅作开发参考，默认用模拟数据，不运行示例命令；读取真实私信、发帖、发消息或修改账号、广告及追踪配置需另行授权。

**维护规则：** 项目视觉和交互规则只在 [docs/ui.md](../docs/ui.md) 维护；技能文件写触发条件、执行步骤和验收，不复抄规范。新增技能放在 `skills/<技能名>/SKILL.md`，再登记到本页。保留现有第三方技能目录，项目特例不要写进第三方技能。pstack 只由项目固定锁恢复到本地忽略目录，不将其原始技能提交到 Git。

- **Zernio 版本边界**：GetRich 现行连接器只使用 v2。即使固定的厂商技能快照仍把部分消息 Webhook 描述为 v1-only，也不能据此恢复 v1 运行时；先核对当前 v2 OpenAPI 与项目 [Zernio 说明](../docs/zernio.md)。
