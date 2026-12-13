# 项目约定

- 前端位于 `frontend/`；后端位于 `backend/`，PostgreSQL 基础见 [初始化说明](docs/postgresql.md)；不自动引入后端框架。
- 先读 `docs/architecture.md`、`docs/development.md`；主题变更再读 `docs/theme.md`。
- 从 [项目技能入口](.agents/README.md) 按任务选择技能，包括 UI 和 Nylas 邮件集成。
- UI 任务先读 [UI 开发规范](UI.md)，使用 `facai-ui` 技能；即使技能未自动加载，也要先读这份规范。所有 UI 优先用现有 ReUI 等组件库，包括基础控件和微交互；官方方案不满足时先说明缺口、征得用户确认再自定义。不在业务代码里硬编码视觉值、交互规则或复制组件。
- 根目录使用 npm workspaces。统一执行 `npm run check`、`npm run build`；只维护根目录 `package-lock.json`。
- 所有颜色、字体和字号配置统一在 `frontend/src/styles/theme.css`。保留鸿蒙字体及官方 ReUI 骨架的视觉数值和 SVG 几何。
- `app` 组装应用；`pages` 负责页面入口；`features` 负责业务；公共组件放 `components`。组件不反向引用 `pages`、`features` 或 `app`。
- shadcn/ReUI 命令在 `frontend` 下运行。优先查看 CLI 差异，保留中文配置和业务插槽，不手抄另一套骨架。
- 前端通过 `services` 访问业务数据。当前都是演示，不把 mock 描述成真实后端或外部连接。
- 凭据只保存在被忽略的环境文件或运行环境。ReUI key 不使用 `VITE_` 前缀，不进入源码、文档或日志。
- `dist/` 是现有后台预览的构建入口。保留根目录 `preview.mjs` 兼容路径，不擅自改 LaunchAgent、端口或网络开放范围。
- 修改文件优先使用 `apply_patch`；大规模移动、格式化和机械迁移可以使用脚本并说明原因。
