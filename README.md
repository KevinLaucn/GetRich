# GetRich（搞钱办）· 全域运营工作台

GetRich（搞钱办）是一套面向外贸与跨境运营团队的一体化全域工作台，提供 Web 端与 Windows 桌面客户端（Tauri 2），将邮件收发、社媒私信沟通、客户关系（CRM）、经营数据看板与系统集成收口在同一套工作流中。

第三方组件许可及署名见 [docs/notices/](docs/notices/)。

---

## 核心功能

- **邮件工作台（Nylas v3）**：支持多邮箱授权与连接管理、本地 PostgreSQL 优先归档读取与断点对账、百万级虚拟滚动列表、延迟发送与可撤销发送队列、附件与内嵌图片安全代理，以及邮件提醒与 Web Push 通知。
- **社媒与聊天收件箱（Zernio）**：统一聚合 WhatsApp、Instagram、Facebook 等社媒渠道会话，支持签名校验 Webhook 入站、渠道级开关与收件账号绑定上限控制、会话过滤与上下文回复。
- **客户与询价（CRM & Quotes）**：支持联系人与公司双视图管理、ReUI DataGrid 筛选排序与批量操作、自定义客户分级与渠道来源，以及本地正式数据持久化存储。
- **经营总览（Dashboard）**：集中呈现营收与订单概览、渠道趋势图表、待办事项与可自定义首页模块布局。
- **全局右侧上下文面板与招财 AI**：工作台最右侧固定工具栏（`RightContextToolbar`）与非模态上下文面板（`ContextPanel`），集成「招财 AI」、联系人档案、历史沟通记录与备注，切换工具保留输入草稿且不抢占主工作区操作。
- **桌面客户端（Windows / Tauri 2）**：提供安装目录跟随的本地 SQLite 缓存与 FTS5 检索、混合同步、系统托盘与原生通知边界、在线静默更新与自动重启；支持 macOS 本地原生预览（`npm run dev:desktop`）。
- **系统设置与集成生命周期**：统一管理 Nylas、Zernio、Frankfurter 等外部集成的启停与健康状态、邮箱账号与签名、渠道配置、通知免打扰与预览裁剪、账号偏好（系统字体跟随、时区、12/24 小时制、光暗主题）及会话安全。

---

## 技术栈与仓库结构

采用**模块化单体架构**，生产环境长期仅运行应用服务（Rust/Axum）与 PostgreSQL（配合一次性 `migrate` 容器），前后端共享 OpenAPI 契约：

- `app/frontend/`：React 19 + TypeScript + Vite + ReUI / shadcn（Base UI）+ TanStack Query / Virtual / Table；全局主题、系统默认字体栈与 `rem` 尺度统一收口在 [theme.css](app/frontend/src/styles/theme.css)。
- `app/backend/`：Rust Workspace（`getrich-core`、`getrich-db`、`getrich-integrations`、`getrich-server`），负责加密凭据、HMAC-SHA256 验签、PostgreSQL 持久化任务队列（`BackgroundJobQueue`）、邮件/社媒同步与 Web Push 派发。
- `app/desktop/`：Tauri 2 桌面运行层（`core`、`updates`、`windows`），负责桌面端本地 SQLite 存储、IPC 桥接、安装包保护与自动更新校验。
- `app/contracts/`：由 Rust `utoipa` 自动生成的单一 OpenAPI 契约与执行校验。
- `scripts/`：架构边界、设计 Token、OpenAPI 契约、版本一致性、浏览器回归与发版辅助脚本。
- `docs/`：架构、UI、主题、桌面端、后台任务、部署与契约规范文档。

---

## 本地开发与常用命令

需要 **Node.js 24+** 与 **Rust 工具链**：

```sh
# 安装依赖
npm ci

# 启动前端开发服务器
npm run dev

# macOS / Windows 启动原生 Tauri 桌面预览窗口（支持前端 HMR）
npm run dev:desktop

# 类型检查、架构/Token/契约门禁与单元测试
./node_modules/.bin/tsc -p app/frontend/tsconfig.json --noEmit
npm run check
npm test

# 构建前端产物并通过 Rust 服务预览
npm run build
node preview.mjs
```

---

## 版本管理与文档索引

- 根目录 [VERSION](VERSION) 为全仓单一版本来源，版本规则与发版同步见 [AGENTS.md](AGENTS.md) 与 [CHANGELOG.md](CHANGELOG.md)（变更版本使用 `node scripts/release/sync-version.mjs <版本号>`）。
- **架构与数据缓存规范**：[架构说明](docs/architecture.md)
- **开发规范与验证流程**：[开发说明](docs/development.md)
- **UI 组件与主题规范**：[UI 开发规范](docs/ui.md) · [主题说明](docs/theme.md)
- **桌面客户端架构**：[桌面客户端说明](docs/desktop.md)
- **后台任务与异步队列**：[后台任务说明](docs/background-jobs.md)
- **生产部署与 HTTPS**：[生产部署说明](docs/production-https.md)
- **技能索引**：[项目技能入口](.agents/README.md)
