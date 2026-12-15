# 项目约定

- 前端位于 `app/frontend/`；Rust 后端位于 `app/backend/crates/`，SQL 迁移和数据库回归位于 `app/backend/migrations/`、`app/backend/tests/`。PostgreSQL 基础见 [初始化说明](docs/postgresql.md)。
- 先读 `docs/architecture.md`、`docs/development.md`；主题变更再读 `docs/theme.md`。
- 从 [项目技能入口](.agents/README.md) 按任务选择技能，包括 UI 和 Nylas 邮件集成。
- 所有问题修复必须先读 [根因修复技能](.agents/skills/getrich-bugfix/SKILL.md)：凭证据定位根因，在责任层做最小充分修复，禁止只遮盖症状。
- 部署或验收邮件 Webhook 前，先走 [项目邮件部署技能](.agents/skills/facai-mail-deploy/SKILL.md) 和 [Webhook 部署说明](docs/nylas-webhook.md)。普通应用上线不代表 Webhook 已启用。
- UI 任务先读 [UI 开发规范](docs/ui.md)，使用 `facai-ui` 技能；即使技能未自动加载，也要先读这份规范。所有 UI 优先用现有 ReUI 等组件库，包括基础控件和微交互；官方方案不满足时先说明缺口、征得用户确认再自定义。不在业务代码里硬编码视觉值、交互规则或复制组件。
- 每次 UI 开发遵守 [UI 技能的硬性规则](.agents/skills/facai-ui/SKILL.md#硬性规则所有代理与-ide-一律执行)：不手搓或复制现成组件，不在业务层写死字体等视觉值，确需新增自定义组件先说明并获确认；异步区块按最终布局复用骨架。
- 根目录使用 npm workspaces。统一执行 `npm run check`、`npm run build`；只维护根目录 `package-lock.json`。
- 开发和生产共用业务权限规则，不按环境禁用已授权的业务操作。界面不展示开发／生产模式或内部部署状态，必要提示只说明实际能力、缺项和用户可采取的操作。
- 所有颜色、字体和字号配置统一在 `app/frontend/src/styles/theme.css`。保留鸿蒙字体及官方 ReUI 骨架的视觉数值和 SVG 几何。
- `app` 组装应用；`pages` 负责页面入口；`features` 负责业务；公共组件放 `components`。组件不反向引用 `pages`、`features` 或 `app`。
- shadcn/ReUI 命令在 `app/frontend` 下运行。优先查看 CLI 差异，保留中文配置和业务插槽，不手抄另一套骨架。
- 前端通过 `services` 访问业务数据。不要把 mock 描述成真实后端或外部连接。
- 新增、修改或验收 API 先读 [API 契约技能](.agents/skills/facai-api-contracts/SKILL.md)。站内 JSON API 由 [Rust/Axum + OpenAPI](docs/contracts/README.md) 定义，前端经共享 HTTP 层调用生成的 SDK；旧 Zod 仅保留为迁移兼容检查，不新增第二套契约。非 JSON 操作按实际传输登记，不另开旁路。
- 凭据只保存在被忽略的环境文件或运行环境。ReUI key 不使用 `VITE_` 前缀，不进入源码、文档或日志。
- `dist/` 是现有后台预览的构建入口。保留根目录 `preview.mjs` 兼容路径（实际启动 Rust），不擅自改 LaunchAgent、端口或网络开放范围。
- 修改文件优先使用 `apply_patch`；大规模移动、格式化和机械迁移可以使用脚本并说明原因。
