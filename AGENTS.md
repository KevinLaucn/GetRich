# 项目约定

## 工程任务入口

- **先用 [CodeGraph](docs/development.md#codegraph) 查代码。** 仓库根目录有 `.codegraph/` 时，定位实现、排查性能或缺陷、修改和复查代码前，优先调用 `codegraph_explore`，无 MCP 时用 `codegraph explore`。没有索引就跳过，不自动初始化。
- 功能开发、缺陷修复、审查、架构设计、重构、性能及运行异常排查默认采用 pstack，用户无需输入 `poteto-mode`。有本地命令权限时，任务开始只运行一次 `node scripts/setup-pstack.mjs --check`；只读规划且不能运行本地命令时，仅比对 `skills-lock.json` 与 `.agents/pstack-installed.json` 的固定提交并标注完整性未验证，不请求扩大权限。通过检查或只读参考时，将 `.agents/skills/poteto-mode/SKILL.md` 与对应 Playbook 作为本地只读工程参考主动读取（架构设计用 `architect`，审查按 Investigation / `blast-radius`），再按 [业务技能入口](.agents/README.md) 加载所需业务技能。上游技能继续禁用原生隐式调用；只读选择流程后，逐步按本项目授权及工具权限执行，不自动启动上游插件、脚本或任何对外动作。普通文案、翻译、文件定位及配置查询直接执行；只选择一个最匹配的主 Playbook（只读排查不转入修复），不遍历候选流程和原则；已选主流程不递归、不重复读取和验证，子 Agent 只继承相关流程、项目约束及验收标准。
- 优先级：开发工具系统规则及权限 > 用户授权与本项目约束 > pstack 通用流程。未安装、版本不匹配或能力受限时，明确降级，仍执行本仓库工程与验证要求；不自动安装或升级。模型/推理级别只选当前工具实际支持的值，无法确认时继承父 Agent 模型，不伪造多模型结果。按项目使用 [pstack 接入、固定版本及恢复说明](docs/development.md#pstack-工程工作流)。
- pstack 的 Opening a PR、Babysit、Shipping、Autopilot、Autonomous Run、Worktree Cleanup 不自动调用；`setup-pstack`、`no-comments`、`no-prose`、`show-me-your-work` 不在默认安装范围。只做当前授权的本地任务；没有分别授权不创建 PR/推送/合并/发布/部署，不 rebase、force-push、改写历史、删除工作区或执行外部业务操作（真实邮箱、客户、R2、数据库、社媒及生产配置）。不得自动读取会话历史、凭据或私有业务数据，不自动读取 PR 评论或运行上游脚本、依赖安装、外部命令与自动化；宿主不能提供所需安全隔离或权限时只作流程参考，并使用 GetRich 原有验证，不能假称上游执行。保留有实际价值的协议、并发、安全、平台兼容、迁移、许可注释及兼容机制；不因 pstack 减少代码或规则而削弱保护。
- 高风险、共享底座、跨模块修改按需独立复审；简单任务不强制多 Agent。按实际 CPU/内存/构建资源决定并发，工作区、文件所有权、测试 PostgreSQL、Redis、端口、浏览器 Profile、桌面数据及临时存储隔离。VERSION、CHANGELOG、锁文件、迁移编号、OpenAPI/生成 SDK、Git 标签/Release、生产配置由单一负责人协调；不覆盖其他 Agent 或用户工作。开发前核对分支、远程基线、未提交改动及涉及的迁移编号，已发布迁移不改。
- **按影响范围验证。** 局部低风险改动做项目必检和受影响入口的针对性验证，优先复用已有用例，证据足够即收尾。默认不跑全量回归、不另写脚本、不启动多 Agent。按实际风险扩展共享契约、认证、权限、性能、持久化与并发相关检查，有覆盖缺口再补最小用例。保留已有测试、CI 和[集成发布门禁](docs/development.md)。模拟验证与实机或供应商联调分开报告。

## 项目专属约束

- 前端位于 `app/frontend/`；Rust 后端位于 `app/backend/crates/`，SQL 迁移和数据库回归位于 `app/backend/migrations/`、`app/backend/tests/`。PostgreSQL 基础见 [初始化说明](docs/postgresql.md)。
- 工程改动按影响范围先读 `docs/architecture.md`、`docs/development.md` 对应约束；主题变更再读 `docs/theme.md`。
- 从 [项目技能入口](.agents/README.md) 按任务选择技能，包括 UI、Gmail 官方 API 邮件集成与 Zernio 社媒集成。
- 缺陷修复采用 pstack Bug Fix，并始终读 [项目根因修复补充与回归门禁](.agents/skills/getrich-bugfix/SKILL.md)；pstack 降级时仍按该技能完成。
- 实际邮件服务为 Gmail 官方 API 直连，开发或排查邮件、授权、同步与发送时先读 [Gmail 运行说明](docs/gmail-mail.md) 与 [Gmail API 技能](.agents/skills/gmail-api/SKILL.md)。旧服务的历史迁移与数据升级约束保留，不恢复旧连接器、路由或凭据。
- 部署或验收邮件 Pub/Sub Push 前，先走 [项目邮件部署技能](.agents/skills/facai-mail-deploy/SKILL.md) 和 [Gmail 迁移验收指南](docs/gmail-migration-acceptance.md)。普通应用上线不代表 Pub/Sub Push 已启用。
- UI 任务先读 [UI 开发规范](docs/ui.md) 与 [facai-ui 的硬性规则](.agents/skills/facai-ui/SKILL.md)，即使技能未自动加载也要主动读。优先复用现有官方组件及微交互，不硬编码视觉值、复制组件或交互；确需自定义先说明缺口并征得用户确认，异步区块按最终布局复用骨架。
- 根目录使用 npm workspaces。统一执行 `npm run check`、`npm run build`；只维护根目录 `package-lock.json`。
- 开发和生产共用业务权限规则，不按环境禁用已授权的业务操作。界面不展示开发／生产模式或内部部署状态，必要提示只说明实际能力、缺项和用户可采取的操作。
- 所有颜色、字体和字号配置统一在 `app/frontend/src/styles/theme.css`。默认使用系统字体，保留已保存的鸿蒙字体偏好；工作台壳层沿用当前项目组件及 SVG 几何。
- `app` 组装应用；`pages` 负责页面入口；`features` 负责业务；公共组件放 `components`。组件不反向引用 `pages`、`features` 或 `app`。
- shadcn/ReUI 命令在 `app/frontend` 下运行。优先查看 CLI 差异，保留中文配置和业务插槽，不手抄另一套骨架。
- 前端通过 `services` 访问业务数据。不要把 mock 描述成真实后端或外部连接。
- 页面切换状态与浏览器/桌面持久化缓存遵循 [页面状态与缓存规范](docs/architecture.md#页面状态与持久化缓存规范)：默认禁止落盘，新增持久化查询必须登记在 `PERSISTENT_CACHE_POLICIES` 并按服务端、账号与模式隔离，严禁落盘密钥或误删本地 CRM/草稿正式记录。
- 新增、修改或验收 API 先读 [API 契约技能](.agents/skills/facai-api-contracts/SKILL.md)。站内 JSON API 由 [Rust/Axum + OpenAPI](docs/contracts/README.md) 定义，前端经共享 HTTP 层调用生成的 SDK；旧 Zod 仅保留为迁移兼容检查，不新增第二套契约。非 JSON 操作按实际传输登记，不另开旁路。
- 凭据只保存在被忽略的环境文件或运行环境。ReUI key 不使用 `VITE_` 前缀，不进入源码、文档或日志。
- `dist/` 是现有后台预览的构建入口。保留根目录 `preview.mjs` 兼容路径（实际启动 Rust），不擅自改 LaunchAgent、端口或网络开放范围。
- 桌面客户端位于 `app/desktop/`（`core`、`updates`、`windows`），遵循 [桌面客户端架构说明](docs/desktop.md)：前端禁止在 `app/frontend/src/lib/platform/` 之外直接调用 Tauri API；Windows 正式版采用程序目录（`InstallRoot`，首次安装优先可写的非系统 D 盘目录，回退 `%LOCALAPPDATA%\GetRich`）与数据存储目录（`DataRoot`，默认 `%LOCALAPPDATA%\GetRichData`）分离架构，通过 `HKCU\Software\GetRich`（`InstallLocation` / `DataLocation`）持久化定位，禁止直连 PostgreSQL；版本以根目录 `VERSION` 为单一来源，通过 `scripts/release/sync-version.mjs` 同步。
- **每次推送强制迭代版本号与发布说明**：每次向 `origin/main` 推送前，必须先通过 `node scripts/release/sync-version.mjs <新版本号>` 顺延迭代至未被占用的新 SemVer 版本号，同步更新 [CHANGELOG.md](CHANGELOG.md)（包含新增与改善说明），并同步推送对应 `v<新版本号>` 标签与更新 GitHub Release 说明；严禁复用已被历史提交占用的版本号或跳过版本号直接推送 `main`。
- 涉及运行架构、集成、API、数据权威、配置或发布流程的改动，同步核对对应的现行文档、环境示例及项目技能；历史验收单独标注版本与证据，禁止把未实测能力写成已完成。
- 修改文件优先使用 `apply_patch`；大规模移动、格式化和机械迁移可以使用脚本并说明原因。
