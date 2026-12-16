# 搞钱办 · 项目技能入口

项目通用约定以 [根目录 AGENTS.md](../AGENTS.md) 与 [全局架构规范](../docs/architecture.md) 为准（涵盖模块化单体、Rust Crate 依赖方向、实体/ID/时间/金额/状态机、权限审计、新模块 20 项接入清单及 ADR 摘要）。按任务选择相应技能，非 UI 任务不必加载 UI 技能。

页面、组件和动画任务统一遵循 [UI 规范的固定执行流程](../docs/ui.md#固定执行流程)：先查现有实现，再问 ReUI MCP 推荐，读取官方 API 与示例后复用接入；不要自行手搓替代组件或动画。

| 技能                    | 什么时候用                                    | 入口                                                     |
| ----------------------- | --------------------------------------------- | -------------------------------------------------------- |
| `getrich-bugfix`        | 定位或修复缺陷、回归、异常状态和部署故障 | [SKILL.md](skills/getrich-bugfix/SKILL.md) |
| `facai-ui`              | 修改搞钱办 UI、修复样式、引入组件或验收交互 | [SKILL.md](skills/facai-ui/SKILL.md) → [docs/ui.md](../docs/ui.md) |
| `shadcn`                | 查找、安装、组合或更新 shadcn/ReUI 组件       | [SKILL.md](skills/shadcn/SKILL.md)                       |
| `migrate-radix-to-base` | 只有明确需要把 Radix 组件改为 Base UI 时      | [SKILL.md](skills/migrate-radix-to-base/SKILL.md)        |
| `facai-api-contracts` | 新增、修改或验收 API、数据访问和接口兼容性 | [SKILL.md](skills/facai-api-contracts/SKILL.md) → [共享契约](../docs/contracts/README.md) · [后台任务](../docs/background-jobs.md) |
| `nylas-api` | 开发 Nylas v3 邮件集成：OAuth、收发、线程、附件、同步与通知 | [SKILL.md](skills/nylas-api/SKILL.md) |
| `facai-mail-deploy` | 部署邮件服务、配置 Webhook、验收增量同步或对账 | [SKILL.md](skills/facai-mail-deploy/SKILL.md) → [部署说明](../docs/nylas-webhook.md) |
| `nylas-cli` | 仅在任务明确涉及 Nylas CLI 时，查阅命令和诊断说明 | [SKILL.md](skills/nylas-cli/SKILL.md) |
| `nylas-email-templates` | 开发和测试 Nylas 邮件模板与工作流 | [SKILL.md](skills/nylas-email-templates/SKILL.md) |
| `zernio-api` | 开发 Zernio 集成：账号、社媒收件箱、发布与 Webhook，按需查阅 | [SKILL.md](skills/zernio-api/SKILL.md) → [项目接入说明](../docs/zernio.md) |
| `getrich-zernio-inbox` | 搞钱办 Zernio 私信、回复、Webhook 和验收 | [SKILL.md](skills/getrich-zernio-inbox/SKILL.md) |

**Nylas 来源：** [官方技能仓库固定版本](https://github.com/nylas/skills/tree/59f2c3616cf0fdc077d04b4ead7b04fb9d3a1993/skills)。技能文件是开发参考，不是访问真实邮箱的授权。默认使用模拟数据；安装技能不安装 Nylas CLI、不配置密钥，也不运行技能里的示例命令。连接邮箱、访问真实数据或实发邮件须在相应任务中另行授权。

**Zernio 来源：** [官方 API 技能固定版本](https://github.com/zernio-dev/zernio-api/tree/ecd706bf86b09504d7326ead36189fddbfd7e4b9)（MIT）。项目后端由 Rust 适配器直接调用 REST API v2；新增功能先核对 v2 契约，不混用 v1 的响应结构。Codex MCP OAuth 与后端 API Key 是两套独立凭据。技能仅作开发参考，默认用模拟数据，不运行示例命令；读取真实私信、发帖、发消息或修改账号、广告及追踪配置需另行授权。

**维护规则：** 项目视觉和交互规则只在 [docs/ui.md](../docs/ui.md) 维护；技能文件写触发条件、执行步骤和验收，不复抄规范。新增技能放在 `skills/<技能名>/SKILL.md`，再登记到本页。保留现有第三方技能目录，项目特例不要写进第三方技能。
