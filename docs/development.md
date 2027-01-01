# 开发与验证

回复预览回归可在隔离前端运行 `node scripts/browser/mail-reader.mjs --reply-reconcile-only`：模拟粘贴截图、发送受理及延迟入库，验证不刷新、不重发，临时回复被同一封正式邮件替换后停止对账请求。

在项目根目录操作，使用 Node.js 24、npm 11；仓库统一使用 npm workspaces 和一份 `package-lock.json`。

OpenAPI 生成工具由根 workspace 统一管理，前端仍通过 `npm run api:generate` 的 workspace 脚本生成 SDK。当前根目录对生成工具的 `cross-spawn`、`semver`、`js-yaml` 使用定向安全版本覆盖；后续更新生成工具时应重新核对覆盖是否仍必要，并以生成结果及 CI 契约检查为准。Node 类型声明与 Node 24 运行时对齐。

Rust 网络层统一使用 Reqwest 0.13。共享 HTTP 客户端和桌面核心显式初始化既有 ring TLS provider，继续验证证书与主机名；Gmail 发件专用客户端禁止 HTTP 自动重试及重定向。对需要 DNS/IP 固定校验的用户配置 HTTPS 入口，不使用代理绕过目标地址校验。升级网络或 TLS 依赖后需分别验收 Linux 容器 HTTPS、Windows 系统代理及登录会话，不能以 Mac 编译代替。

```sh
npm ci
npm run check
npm test
npm run format:check
npm run build
```

开发热更新使用 `npm run dev`，构建后的独立预览使用 `npm run serve`；两者是常驻进程，分别在独立终端启动。

### Mac mini 本机运行入口

本机测试使用不纳入 Git 的 `dev/`。基础 Compose 与私有环境文件管理 Rust 应用、PostgreSQL 与可选 Redis 加速层；数据库及 Redis 不发布端口。镜像模式不挂载前端源码。若本机另有开发 override，4178 可以由 Vite 热更新提供，站内 API 则转发给 Rust；切换前先核对实际 Compose 服务和端口，不把 override 当生产配置。

若 4178 已占用，请用不同临时端口做隔离预览，不重启正在使用的容器。前端可直接从 `app/frontend/` 运行 `../../node_modules/.bin/vite --host 127.0.0.1 --port 4380 --strictPort`；根目录 `preview.mjs` 仍保留已有启动兼容。

现行 Compose 模板使用 `FACAI_APP_DATA_DIR=/var/lib/getrich/codex` 与专属 `codex_data` 命名卷。若仍使用旧本机私有 override，且只读应用数据目录时，先以运行应用的用户创建 `${FACAI_RUST_APPDATA}/ai/codex`（权限 `0700`），再将该子目录单独以读写方式挂载到 `/data/app/ai/codex`。Codex 在该目录保存各账号的授权状态和工作目录，重建容器后继续使用原授权。

`npm run format` 统一前端、脚本和文档格式；编辑器遵循根目录 `.editorconfig` 与 `.prettierrc.json`。

`npm run build` 仍输出根目录 `dist/`。根目录 `preview.mjs` 保留兼容路径，由 Cargo 启动 `getrich-app` 读取根目录 `dist/`。默认仅回环；不加载 `dev/` 的配置和数据库。旧 Node HTTP 服务已移除。

## GitHub 自动构建镜像

联调客户目录与详情时，用 `GETRICH_PRODUCTION_BUILD=1 FACAI_ACCOUNT_API_BUILD=1 npm run build` 构建账号版，再运行 `GETRICH_CRM_DIST="$PWD/dist" bash app/backend/tests/run-rust-postgres.sh --test contracts_and_protocol crm_file_download_returns_exact_bytes_and_rejects_cross_account_files_over_http`。隔离的 Chromium 登录本地 Axum 服务，核对窄屏、筛选、页签和编辑结果，再从临时 PostgreSQL 回读星标、备注及任务状态。此路径无需接入外部邮箱或社媒账号。

CRM 设置与搜索详情运行 `node scripts/browser/crm-settings.mjs`，聊天数据与图片预览运行 `node scripts/browser/focus-audit.mjs --chat-data-only`，邮件撤销与切换发件人运行 `node scripts/browser/focus-audit.mjs --mail-send-queue`。脚本使用隔离的 Chrome 配置及测试数据，不访问真实客户、邮箱或外部集成。

集成设置在隔离浏览器中拦截业务请求，不触发真实外部连接。启动 Vite 时设置 `GETRICH_PRODUCTION_BUILD=1 FACAI_ACCOUNT_API_BUILD=1`，将 `GETRICH_BROWSER_BASE_URL` 指向预览地址。按构建分别运行 `node scripts/browser/integration-settings.mjs`，每次选一组参数。

- 默认构建使用 `--official-channels-only`、`--threads-only`、`--wechat-bot`、`--whatsapp-cloud-only` 和 `--whatsapp-cloud-only --desktop`。
- 兼容构建在启动 Vite 时额外设置 `VITE_GETRICH_ZERNIO_SETTINGS=1`，分别执行无参数、`--channels-only`、`--dialog-loading-layout` 和 `--meta-scope-only`。配置与部署边界见 [Zernio 接入](zernio.md)。

Docker 和 Windows 只在 `main` 构建。PR、其他分支和标签推送均不触发构建。Docker 保留手动运行入口，选择其他分支或标签时跳过全部任务。

`.github/workflows/docker-image.yml` 在推送到 `main` 或手动选择 `main` 时执行 `npm run check`、`npm test` 和完整浏览器回归，并校验生产三服务编排（App、PostgreSQL、Redis）及一次性迁移、空 PostgreSQL 初始化与迁移兼容、生产镜像页面与资源、邮件模块是否打包，以及开发 API 是否保持关闭。Node 构建工具统一为 24（本机可用 `nvm use`），CI 使用 npm 11.12.1。Docker 基础镜像固定 digest。Rust 集成回归要求真实隔离 Redis 与 PostgreSQL。

校验通过后，推送 `main` 按根目录 `VERSION` 发布版本标签（如 `:1.2.3`）；正式版同时更新 `ghcr.io/kevinlaucn/getrich:main`，预发布版本不更新 `:main`。每次发布另带 `sha-<完整提交号>` 标签，运行摘要记录镜像 digest。手动运行默认只校验，在 `main` 显式勾选 `publish_image` 才发布。生产镜像只发布 `linux/amd64`，与生产服务器架构一致。ARM64 开发机可以从源码构建本机镜像。

发布通过内置 `GITHUB_TOKEN` 的 `packages: write` 权限，无需配置发布 PAT；仓库必须启用 GitHub Actions，已有同名 GHCR 包须允许本仓库 Actions 写入。包的可见性单独在 GitHub Packages 设置；私有包的服务器拉取需要具有 `read:packages` 权限的凭据。

服务端验证、生产镜像冒烟测试和浏览器回归在三个独立任务中并行运行。全部通过后才能进入镜像发布流程。Docker 先在临时工作区编译锁定的第三方 Rust 依赖，清除工作区产物后再用原始清单、锁文件、源码和迁移编译正式程序。仅临时依赖清单和缓存键忽略桌面应用自身版本号。

Windows 验证和发布各由 Tauri 构建一次桌面前端。构建前的安装器插件校验、打包前后的资源校验、无签名安装器窗口测试和签名包验收均保留。仅通过验证的 `main` 推送可保存第三方 Rust 发布依赖，签名任务只读取匹配的缓存，未命中时正常编译。

Windows 发布从 `CHANGELOG.md` 提取与 `VERSION` 精确匹配的完整更新说明，缺失或空白时阻止发布。`RELEASE_NOTES.md` 与安装包、签名及源代码/许可说明一起做 SHA256 校验；GitHub Release 的 latest.json 使用该版本真实说明及版本固定的授权链接，客户端分开展示。发布前校验草稿 Release 下载产物与本地 SHA256 清单一致。

仅发布服务端镜像时，在推送到 `main` 的最后一个提交消息中加 `[docker-only]`，并正常递增版本、写发布说明、推标签。服务端验证和镜像发布照常执行；Windows 安装包和 GitHub Latest Release 保持上次发布的客户端版本。若另建 GitHub Release 记录本次服务端发布，设为非 Latest，避免取代 Windows 下载入口。

Dockerfile 的 `production` 目标从当前源码在镜像构建阶段编译前端，只把生成的 `dist/` 和运行所需文件放进最终镜像；不读取主机现有的 `dist/`，不传入数据库、Gmail OAuth 或应用主密钥。运行检查只生成一次性测试密钥。工作流只发布镜像，不自动更新服务器或执行数据库迁移。

Web 镜像在构建阶段为带指纹的 JS/CSS 生成 Brotli/gzip 副本，按文本使用最高 Brotli 压缩级别，压缩耗时只发生在构建时。Rust 静态路由按客户端的 `Accept-Encoding` 返回压缩版本或原文件，保留 `Vary`、每种表示独立的 ETag 和指纹资源长缓存。HTML 和 API 不走这套压缩路径；桌面安装包不携带额外副本。普通本地前端构建后，可运行 `node scripts/build/compress-web-assets.mjs dist` 在 Rust 预览中复测。

本地可重复执行发布验收，无需真实密钥或连接现有数据库：

```sh
docker build --target production -t getrich:local .
node scripts/check-production-compose-image.mjs getrich:local
node scripts/check-release-image.mjs getrich:local
node scripts/check-admin-image.mjs getrich:local
node scripts/check-https-image.mjs getrich:local
node scripts/check-release-compose.mjs
cargo build --locked --bin getrich-bootstrap
# 与 CI 一致，传入已编译的 bootstrap 绝对路径（支持外置构建缓存）
TARGET_DIR="$(cargo metadata --locked --no-deps --format-version 1 | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).target_directory')"
bash scripts/check-db-migrations.sh "$TARGET_DIR/debug/getrich-bootstrap"
bash app/backend/tests/run-rust-postgres.sh
```

### 发件容器故障回归

在本地 Docker 引擎上构建候选镜像后运行：

```sh
docker pull node:22-bookworm
node scripts/check-mail-container-recovery.mjs getrich:local
```

脚本使用随机 Compose 项目、回环端口、临时 PostgreSQL、Redis、测试管理员和模拟 Gmail API，只允许发送到 `recipient@example.test`。发件覆盖 3 秒和 5 秒撤销窗口内暂停并恢复 App、重复请求、到期前撤销，以及停 Redis 后强杀和重建 App，同时核对数据库状态、尝试次数和模拟发送次数。收件覆盖补拉正文部分失败时保留上次成功时间、恢复后再更新时间。该检查不覆盖真实邮箱、服务商已经受理后强杀、在途历史同步或跨版本升级。

生产部署使用 [HTTPS 与数据库初始化](production-https.md) 的编排与按服务拆分的环境文件。提交不包含私有 `.env` 或实际的 `config/*.env`。服务器用不可变 `GETRICH_IMAGE` 拉取、启动应用和一次性迁移任务，不在服务器构建、克隆源码或人工执行 SQL。宿主机反代独立管理 HTTPS，应用、PostgreSQL 与 Redis 以外不默认新增常驻生产容器；可选邮件任务由 Rust 应用执行，不新增 Compose profile。

工作台统一以 `/app` 为入口（例如 `/app/mail`、`/app/settings/account`）。登录页保留 `/sign-in`，API 保留 `/api/`。打开 `/` 或 `/app` 时，登录后按个人落地页进入，默认是 `/app/home`。旧的无前缀页面链接会跳到新路径并保留查询参数；旧 Hash 路由不再解析。预览服务不对未知资源或 API 返回入口 HTML。

## 安装 ReUI 组件

```sh
cd app/frontend
# 将下面的组件 ID 替换为官方 registry 中实际需要的组件
npx shadcn@latest add @reui/accordion
```

`app/frontend/components.json` 保留已验证的 `registry.collectui.pro` 授权地址；`app/frontend/.env.local` 保存 `REUI_LICENSE_KEY`，不提交或共享。它只给 CLI 使用，不加 `VITE_` 前缀，以免进入浏览器构建。新环境可以从 `app/frontend/.env.example` 复制变量名后自行填入授权。

官方组件继续落在 `app/frontend/src/components/ui` 或 `components/blocks`，与 registry 默认结构一致，便于后续对比更新。不要直接覆盖带有中文事件和插槽的块，先用 CLI `--diff` 检查。

## 新功能放置

1. 页面入口放 `pages/<业务>/`，在 `config/navigation.tsx` 登记导航和页签。
2. 有独立状态和业务交互的能力放 `features/<功能>/`。
3. 只有两个以上业务复用的组件才提升到 `components/common`；基础组件优先复用 `components/ui`。
4. 数据访问放 `services`；接真实接口前先补 `contracts`。
5. 视觉变量改 `styles/theme.css`，局部布局留在功能或业务样式中。
6. 运行校验、构建，并检查浅色、深色、桌面和手机页面。

助手的模拟流式协议和验收项见 [助手说明](assistant.md)。ReUI 扩展状态色统一维护在 `theme.css`，后续执行初始化或更新主题时必须保留，校验脚本会阻止遗漏。

首页展示运营总览；日期、币种、模块和空状态口径见 [首页说明](dashboard.md)。首页数据统一经 `services/dashboard.ts` 读取。

页签保留公共滑动轨道；邮件、聊天、询价、客户等列表与导航使用统一即时 CSS 悬停/选中状态，不逐行测量或复用页签滑动层。具体规范见 [UI 交互](ui.md)。

## 邮件与聊天

- 在线通知回归使用 `bash app/backend/tests/run-rust-postgres.sh --test contracts_and_protocol notification_delivery`。设置 `GETRICH_NOTIFICATION_DIST` 为已启用账号 API 的 Web 构建绝对路径时，同一测试额外启动两个隔离 Chrome 会话，经本地 Axum 与临时 PostgreSQL 验证前后台交接、重复申领和浏览器展示回执。客户端 IPC 和窗口焦点为模拟，Windows 横幅需实机验收。用 `node scripts/browser/mail-web-push.mjs` 验证闭页 Worker，默认使用合成推送。

- 真实邮箱使用已授权的 Gmail，本地邮箱 UUID 与 Gmail 原始 Thread ID 标识线程，列表与正文按归档覆盖情况优先读取本地；外链图片、跟踪、附件和原文按[邮箱接入说明](gmail-mail.md)与[邮件归档契约](contracts/mail-archive.md)处理。演示模式不请求外部邮箱，不把示例资料当作真实数据。
- 写信、回复和转发复用共用编辑器和现有弹窗。真实草稿保存在本机，定时邮件由服务端队列执行，受理后按任务状态核对。演示模式仅在本机模拟。时间控件与窄窗预约运行 `node scripts/browser/mail-reader.mjs --scheduled-send-only`，可追加 `--desktop` 验证模拟桌面桥，追加 `--scheduled-response-loss` 验证受理后响应丢失。列表、管理和草稿恢复运行 `node scripts/browser/mail-local-drafts.mjs --scheduled`。
- 列表分页与滚动恢复参见[共享列表规范](architecture.md)。行菜单、键盘快捷键和详情操作共用已有配置，具体能力由真实账号权限和当前视图决定。
- 在开启账号 API 的隔离构建上设置 `GETRICH_PREVIEW_URL`，运行 `node scripts/browser/mail-reader.mjs --crm-link-on-demand`。模拟从邮件关联 Instagram、Facebook，验证折叠、筛选、独立详情和原会话双向跳转。测试不访问真实邮箱或社媒。
- Chat 通过 Chat Core 按连接接入独立站、Facebook、Instagram、WhatsApp Cloud、微信和 Zernio，按渠道能力展示会话、历史、回复和附件。联系人匹配与头像展示复用全局组件。运行 `node scripts/browser/chat-workspace-unified.mjs --chat-profiles` 检查跨连接身份隔离、按需读取头像和权限降级，使用 `--chat-sync` 检查消息与已读同步。脚本使用隔离浏览器与模拟接口，真实平台另行验收。详见[渠道能力](integrations/chat-core-review.md)、[会话契约](contracts/chat-conversations.md)与[通知边界](architecture.md#通知边界)。
- 用开启账号 API 的隔离构建（`FACAI_ACCOUNT_API_BUILD=1 GETRICH_PRODUCTION_BUILD=1`）及非 4178 的回环预览，设置 `GETRICH_PREVIEW_URL` 后运行 `node scripts/browser/mail-thread-preload.mjs`（深分页用 `--deep-list-only`）、`node scripts/browser/tasks-search.mjs`。这些脚本用模拟数据校验邮件只在打开后读取详情，以及待办快速输入、中文组词、取消旧请求和筛选隔离；不访问生产或真实邮箱。 同一预览运行 `node scripts/browser/settings-sections.mjs`，验证设置按子页拆包、慢加载时可继续导航、桌面只读取当前子项，以及首次打开招财 AI 前不请求其服务目录或历史。 同一用例验证设置不读取 CRM 快照，输入后才发起轻量客户搜索，并覆盖旧搜索取消、错误提示和公司详情跳转。

邮件界面专项回归：`mail-thread-preload.mjs --deep-list-only` 校验被动只拉首屏与手动刷新已加载深页，`--cursor-expiry-only` 校验过期只恢复一次，`--list-search-large` 校验 2,500 行只渲染视口且不在搜索时重复解析全量日期。 `mail-reader.mjs --async-compose-source` 验证原文慢或失败时仍能编辑、不能误发，以及可以中止转发附件；`--body-before-media` 与 `--visible-read-only` 验证媒体按槽更新及可见已读。草稿使用同一隔离构建，指定 `GETRICH_BROWSER_BASE_URL` 后运行 `mail-local-drafts.mjs --draft-index` 校验迁移、编辑与发送隔离。

## 首页运营总览

首页保留 App Shell，复用 ReUI Frame、Badge、Chart、Sheet 及现有分段切换。布局和数据口径见 [首页说明](dashboard.md)。仅模拟模式填充样本，不额外创建订单、库存、任务或访客独立路由。邮件、网站消息、询价和客户仍使用各自的业务页面。

## 应用内双栏

运行 `node scripts/browser/chat-workspace-unified.mjs --chat-layout` 检查会话单列与双列、列表拖拽、渠道滚动、星标隔离和窄窗口下的联系人面板。浏览器用隔离的接口数据。运行 `bash app/backend/tests/run-rust-postgres.sh --test zernio_settings_postgres` 验证真实 HTTP 处理、数据库事务和模拟供应商响应。

要连通浏览器、Axum 和 PostgreSQL，先执行 `GETRICH_PRODUCTION_BUILD=1 FACAI_ACCOUNT_API_BUILD=1 npm run build`，再执行 `GETRICH_CHAT_DIST="$PWD/dist" bash app/backend/tests/run-rust-postgres.sh --test contracts_and_protocol website_chat_guest_http_lifecycle_is_scoped_idempotent_and_revocable`。该用例只在独立站临时数据库和随机回环端口运行。隔离浏览器从工作台查看访客 B 的消息、标星、回复并重新加载，访客侧分别校验 A 和 B 收到的消息。

联系人/公司目录由 `features/crm/CrmDirectoryGrid.tsx` 维护，保留 ReUI Frame、Filters、Data Grid、多选操作条和详情 Sheet 的组合。设计来源：`@reui/solution-crm-3`；产品代码不保留 registry 演示页或模拟数据。`features/crm/ContactsDataGrid.tsx` 只提供中文字段、来源/等级选项、创建/编辑回调及本地批量保存；原有左侧客户类型、来源、搜索保留。表格顶部支持新建、字段显隐、排序与中文分页；高级条件通过 `features/crm/crm-filters.ts` 编译官方查询树，保留 AND/OR 和取反语义，未完成条件不隐藏数据，不模拟网络延迟。

批量负责人可选当前账号或未分配。来源和等级读取工作区 CRM 配置，通过稳定 ID 更新当前选中的联系人与公司，失败时保留选择。表格调用 `CrmGridSurface` 复用公共滑动背景及分隔线。交易字段在无数据时显示“—”。

在模拟数据模式勾选或打开邮件「Re: 纸张」，展开右侧联系人信息。ChnPrint Studio 关联了 5 个渠道，最近往来有 3 个线程，共 8 封邮件。可进入其他线程或客户详情，在「最近沟通」切换渠道，点「纸样配送」查看独立站访客路径。示例目录与真实档案分开存储。真实往来从共享 Gmail 归档读取，依赖迁移 `0166_contact_mail_threads.sql`。仅示例档案合并演示聊天记录，真实客户详情暂未聚合各平台的会话历史。

## 公共能力、性能预算与可观测性基线

- **文件与附件**：统一维护文件元数据（`fileId`、名称、MIME、大小、校验值、归属、用途与保留期），禁止仅凭扩展名判断文件类型、禁止无界 Base64 塞入 JSON/LocalStorage，邮件原件可选使用私有 R2 可回源缓存；不采用对象存储作为 Gmail 原件或未发送草稿的唯一数据源。
- **全站搜索**：小数据量使用本地即时过滤，大数据量优先使用 PostgreSQL 索引 / FTS / `pg_trgm` 并严格执行权限过滤、请求取消与最新结果优先，暂不引入独立搜索引擎。
- **缓存与运行预算**：所有进程内缓存必须有界（TTL + LRU + 并发去重 + 授权/启停失效），严禁无界 `HashMap`/数组、持锁等待网络与无界 `tokio::spawn`；后端保持连接池、HTTP Client 复用、优雅停止与重启恢复。
- **性能与可观测性验收目标（非当前实测值）**：乐观更新交互可见反馈 P95 ≤ 100ms、热缓存切换 P95 ≤ 100ms、INP P75 ≤ 200ms、LCP P75 ≤ 2.5s、CLS P75 ≤ 0.1、轻量本地 API P95 ≤ 100ms、异步任务受理 P95 ≤ 200ms；优先使用现有 `tracing` 与浏览器性能工具，不默认引入 Prometheus/Grafana 等常驻监控容器。

邮件和网站消息复用公共列表行 CSS 状态，选中与未读由业务层提供；不要新增悬浮位置测量或复制动画。

客户目录的来源/渠道行使用邮箱资料库的普通行距，类型分类保留紧凑行，分组标题共用 `workspace-nav-section`。客户表格不显示操作列：点击整行查看详情，客户名称菜单保留查看和编辑入口。表头通过官方 Data Grid 的样式插槽复用主题背景和圆角，表头排序仍使用官方控件；未修改官方表格渲染器。

「设置 → 联系人」只保留标签和来源。标签复用工作区标签服务，来源按平台合并已连接账号。集成来源只读，停用后保留历史关联。手动来源支持添加、改名、拖拽排序和删除未使用项，按打开弹窗时的列表校验并整批保存。联系人和公司仍按 `levelId` 读取既有等级。

客户 `/app/contacts` 使用 WorkspaceDirectory，内部组合邮箱的 WorkspaceSplit、WorkspaceNavigation 和 WorkspaceSearch，统一分类、渠道、搜索、计数、清除筛选及栏内间距。顶部各保留一个模块页签，原分类移入左侧。宽屏支持拖动与键盘调整分隔线，窄屏上下堆叠。

“客户”右侧使用官方 ReUI Data Grid（TanStack v9）和 DataGridColumnHeader，保留排序、中文分页与查看详情。联系人表包含联系人（附联系方式）、公司、来源、订单、销售额、客户等级、上次沟通、状态和备注；公司表将公司关系列改为联系人数。未接入的交易、等级和沟通数据显示“—”，不生成假统计。表格按官方固定列宽在栏内横向滚动，避免多字段挤压姓名。

客户侧栏分客户类型、快捷筛选和沟通渠道。星标和待跟进可分别与渠道、搜索和表格条件组合，待跟进取自当前账号下未完成且未取消的关联任务。新建菜单分别创建联系人和公司，联系人可关联已有公司。表格行的编辑复用新建表单，可调整名称、联系方式、公司、来源和备注，保留记录 ID 与原状态。搜索覆盖名称、公司、联系方式、编号、来源、状态与备注。工作区新增 `/app/settings/crm`，使用官方 Sortable 管理来源的新增、改名、删除与顺序；目录的“全部渠道”汇总关联的沟通身份，客户来源在资料和筛选字段中单独管理。来源通过稳定 ID 关联，改名/重排不丢关联；有客户引用的来源不可删除。初始“邮件”来源保留历史样例。CRM 数据由 `services/crm-browser-store.ts` 提供（features 中同名文件仅转导），在独立演示／浏览器模式保留浏览器存储；真实 Web 与桌面由 `services/crm.ts` 调用服务端 CRM API，PostgreSQL 为权威，旧浏览器数据按明确的导入流程处理，不作为服务端失败时的替代写入。写入失败不更新界面快照。全局搜索在真实模式使用服务端权限范围内的 CRM 搜索 API；招财 AI 从右侧全局工具栏打开。


DataGrid 使用公开样式插槽和统一 CSS 悬浮规则，不修改官方渲染器，不为表格复制或重新启用滑动动画。

双栏用 `app/frontend/src/components/common/WorkspaceSplit.tsx`，在 AppShell 的主工作区内部负责左栏宽度、分隔线、独立滚动与窄屏行为。左栏用 `WorkspaceSplitSidebar`，右栏用 `WorkspaceSplitMain`，独立滚动区使用 `workspace-split-scroll`。设置使用 `narrow="switch"` 和 `activePane`；其他页面按实际 List/Detail 关系选择堆叠或切换。页面自行处理选择、筛选及保存，不自动恢复焦点，不在布局内写邮箱或会话逻辑。

桌面双栏由 shadcn `Resizable` 封装驱动。WorkspaceSplitSidebar 默认使用邮箱的 `standard` 宽度，并自动提供 workspace-pane-inset 和 workspace-scroll-no-gutter。邮件、网站消息、设置、客户和询价均不再重复传入这些默认项。初始及最小/最大宽度以 WorkspaceSplit 的命名配置为准，内边距和分隔线尺寸在 theme.css 维护，分隔线颜色使用 color-line；右栏最小空间也会限制实际侧栏宽度。拖动或键盘调整后，当前宽度可偏离初始值。窄屏仍用同一组内容，不展示拖动线，也不重建业务状态；上下堆叠时用相同主题分隔线。

### 快捷键

工作台和邮件的按键定义、事件匹配统一放在 `app/frontend/src/lib/shortcuts/`。修改按键改 `bindings.ts`，说明弹窗、菜单提示和事件匹配都读取同一份绑定；实际的回复、归档等动作仍留在业务模块。Lexical 编辑器自己的按键只在帮助面板展示，不重复监听。

按键只在对应区域生效，输入、中文组字和菜单优先。邮件列表有选中项时，Ctrl+K 打开批量操作，其他情况下由全局搜索接管。

邮件列表支持 J/K 或上下方向键移动焦点，Enter 打开邮件，详情按 Esc 返回列表。问号打开快捷键说明；真实邮箱详情按当前工具栏的提示和操作是否可用执行。

弹窗、侧栏及确认框沿用 Base UI 的 Esc 关闭机制，关闭按钮与帮助共用按键配置。工作台默认不在打开、关闭、切页或异步加载后自动移动焦点，搜索和新建表单同样不自动聚焦。仅保险箱解锁页按 [UI 焦点规范](ui.md#3-保持已定下的交互) 自动聚焦解锁码输入框。用户点击、Tab 和方向键导航仍提供正常焦点；未聚焦的弹窗只在用户按 Tab 时进入最上层，Esc 仍只关闭最上层。

焦点审查、实测落点及浏览器回归入口见 [焦点审查与回归](focus-audit.md)。

## pstack 工程工作流

项目级自动触发和优先级只由 [AGENTS.md](../AGENTS.md#工程任务入口) 规定；[项目技能导航](../.agents/README.md) 继续负责 GetRich 业务知识。pstack 是通用执行框架而不是新的业务层。当前接入经核对的 [pstack standalone mirror 0.15.51](https://github.com/backnotprop/pstack/tree/8b6f0a1f7f2bb11009816b76701f03ed5ebb56c7)（MIT，原始 upstream 为 Cursor plugins/pstack）。根目录 `skills-lock.json` 记录 40 个必要 pstack 技能的同一完整 Commit SHA、固定 ref、路径及完整性 Hash；保留原有 shadcn 技能锁。不要按浮动分支、默认全量或独立 IDE 自动升级。

### 安装、检查、更新与回退

在任意 GetRich checkout 或 worktree 内使用现有 Node/npm 与 Git：

```sh
node scripts/setup-pstack.mjs
node scripts/setup-pstack.mjs --check
```

脚本通过已固定版本的官方 Skills CLI 从冻结锁恢复到一个临时隔离项目，核对后安装到当前仓库 `.agents/skills/`。Codex 和 Antigravity 共读这一份物理文件，不分别安装，避免 symlink 与 IDE 扫描差异；只安装任务需要的通用技能及原则，未选个人会话挖掘、自动化服务、形式验证工具等额外技能；高风险辅助技能 `setup-pstack`、`no-comments`、`no-prose`、`show-me-your-work` 不安装到发现目录。全部选中技能必须保持其原生隐式调用禁用标记。安装记录与临时目录不提交，已存在的自有技能或被本机编辑的 pstack 文件不覆盖。重跑相同版本是只读检查，不重新下载；`--check` 不联网、不写入、不安装。其他项目不受影响。受限的只读会话不能运行本地命令时仅核对锁与安装记录的提交并读取流程参考；不为核验开放命令权限。完整执行仍需通过本地检查。

更新时先在隔离目录审查上游新的精确提交、版本、依赖、权限冲突及原有保护；使用官方 CLI 从该提交生成候选锁（`npx --yes skills@1.12.2 add https://github.com/backnotprop/pstack/tree/<审查后的完整 SHA> --project --agent codex antigravity --skill <当前锁的 pstack 技能及经审查的新增依赖> --no-telemetry -y`）；只更新根锁的 pstack 条目及对应精确忽略规则，保留其他来源的条目，再运行安装脚本并重做双 IDE 新会话验收。禁止 `skills update` 浮动升级、IDE 独立安装或修改上游技能源文件。需要回滚时从上一已验收的锁恢复 pstack 条目（保留其他来源）、同步该版本的忽略规则并重跑安装；脚本仅替换它实际管理且未本机修改的 pstack 文件，不覆盖自有技能。若更新移除某个技能，暂保留该路径的精确忽略规则直至所有本机已完成迁移，再评估删除。中途进程异常保留本地安装互斥/暂存目录，先人工核对备份与安装记录，不清空整个技能目录。

### IDE 适配（不改变上游技能）

| 工具                    | 实际入口与限制                                                                                                                                                                                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex                   | 根 AGENTS.md 自动作为项目指令读取；共享目录为 `.agents/skills`。上游 `poteto-mode` 声明 `disable-model-invocation: true` 且 `agents/openai.yaml` 的 `allow_implicit_invocation: false`，因此不依赖原生隐式调用。按 AGENTS.md 主动读 skill 及对应 Playbook；显式专项仍可用 `$poteto-mode`。                       |
| Antigravity CLI/App/IDE | [上游固定版本适配说明](https://github.com/backnotprop/pstack/blob/8b6f0a1f7f2bb11009816b76701f03ed5ebb56c7/docs/harness/antigravity.md) 支持根 AGENTS.md 和项目 `.agents/skills/`。采用 standalone 模式而非另装插件；显式可用 `/poteto-mode`，`/swarm` 若被 IDE 原生命令占用，直接读项目内的 pstack skill 文件。 |
| 其他 IDE                | 保留其原有规则，支持 AGENTS.md/共享目录的工具按同一入口，若未识别则直接读取固定文件并遵守降级要求。不为每个 IDE 维护一套规则。                                                                                                                                                                                   |

未安装的 `setup-pstack` 上游写入用户级 `~/.agents/pstack-models.md`（或 Cursor/Claude 对应规则），会影响其他项目。GetRich 不自动执行此配置；按根 AGENTS.md 使用当前已确认模型/能力或 inherit-parent。Antigravity 子 Agent 接口只支持 inherit、flash_lite、flash、pro tier，不能把 `agy models` 的精确 CLI slug 当作子 Agent tier；没有不同模型的实证就不冒称跨模型复核。Codex 使用其当前可用 subagent 工具和推理级别，无模型支持时沿用父模型。使用现有测试/浏览器脚本而不是另建控制或长期服务；上游 Cursor-only 能力无法直接用时标注并运行实际等效验证。

上游部分 Playbook 默认执行 PR/合并、工作树清理、自动化、注释清理、安装脚本及会话审计，和 GetRich 安全/发布约束存在实质冲突（官方安装工具安全评估也对 `poteto-mode`、`no-comments`、`show-me-your-work` 给出 Critical 提示，不能视为无风险包）。具体风险来自 [poteto-mode 审计](https://www.skills.sh/backnotprop/pstack/poteto-mode/security/snyk) 的自动删除本地工作树/缓存、PR 评论注入及系统状态修改，[show-me-your-work 审计](https://www.skills.sh/backnotprop/pstack/show-me-your-work/security/snyk) 的完整会话向其他模型厂商披露，以及 [no-comments 审计](https://www.skills.sh/backnotprop/pstack/no-comments/security/snyk) 的删除未验证安全约束注释/抑制规则。不是安装即执行，但可由代理遵循不可信指令触发。GetRich 默认仅只读路由至受授权的本地工程方法，固定的辅助技能排除项与原生隐式调用禁用由安装器核对；危险步骤不自动调用，也不存在后台插件或脚本。宿主权限不能提供所需隔离时使用原有本地流程；AGENTS 是执行约束，不是操作系统强制沙箱。私密历史/密钥不能成为日志证据，用户授权不从上游技能自动产生。升级前重新审查实际内容；不把 pstack 放入任何业务依赖、CI 构建依赖、Docker 或 Windows 包。

### 日常使用及新会话验收

直接提出「检查邮件同步异常的原因」「开发一个新的业务功能」「审查现有缓存逻辑是否存在性能问题」「重构这个模块但不要改变现有功能」「检查 Windows 客户端内存占用」等；Agent 依据上游对应 Bug Fix/Feature/Investigation 或 Perf/Refactoring/Runtime Forensics 选择流程，并按实际范围加载业务技能。单纯文案修改不启用主流程。需要证明自动触发时，从两个 IDE 分别新建隔离会话，给这些普通需求和简单文案指令，不写手动技能名；用实际读取日志验证 AGENTS.md、pstack 主技能、相应流程、业务技能和验证计划，检查单次主流程及只读边界，不用模型自述替代证据。

pstack 的分级验证不替代本页既有命令、架构/Token/API 检查及 CI。性能比较使用实际工作负载、`perf-issue` / `hillclimb` 和 `benchmark-checklist`；重构先固定行为基线再验证真实等价性。CI 不需要下载任何 pstack 源码，原有门禁继续执行。

## CodeGraph

仓库根目录存在 `.codegraph/` 时，理解或定位代码先用 MCP 的 `codegraph_explore`，再按需使用 `rg` 或读取文件。无 MCP 时用 CLI 的 `codegraph explore`。没有索引就跳过，由用户决定是否初始化。索引仅保留在本地，不提交，也不作为构建依赖。

1. **定位实现。** 查询中写入页面、组件、函数名或文件路径。追踪调用链时把起点和终点放在同一次查询，例如 `NativeVaultPage indexVaultItems`。直接使用返回的带行号源码，遇到同名符号补充路径。
2. **判断影响。** 修改共享实现前查调用方，复查时从变更文件反查相关测试。以下命令以保险库为例。

   ```sh
   codegraph explore "NativeVaultPage indexVaultItems"
   codegraph callers indexVaultItems
   codegraph impact indexVaultItems
   codegraph affected --filter 'scripts/tests/*.test.mjs' app/frontend/src/features/vault/vault-category-index.ts
   ```

3. **补齐证据。** 索引提示过期时用 `codegraph status` 检查，必要时用 `codegraph sync` 增量同步。工具不可用、结果缺失或文件尚未同步时直接核对相关文件。动态分派、跨进程调用、SQL、配置和文档可能未完整收录。未找到调用方或测试时仍要检查真实入口，按项目门禁执行回归。性能结论需要可重复的实测数据。

### 生产镜像的单管理员登录

生产在私有 `config/app.env` 配置 `GETRICH_ADMIN_EMAIL` 和 `GETRICH_ADMIN_VERIFIER`（已有本机环境可继续使用旧变量）。
用 `node scripts/admin-password-verifier.mjs 管理员邮箱` 从标准输入读取密码并输出哈希（不要把密码放进命令参数、Git 或镜像）。更换邮箱或密码时重新生成哈希并重启应用；重启后旧会话失效。
生产模式只接受这一个帐号，使用服务端会话和 HttpOnly、Secure、SameSite=Strict 的 Cookie。公网单管理员部署按 [HTTPS 部署说明](production-https.md) 配置；回环/SSH 私用仍将公开 origin 留空。独立无数据库预览可使用进程内会话；托管 Docker 正式登录采用 PostgreSQL 持久会话，正常更换 App 不失效，凭据改变或过期会失效。配置数据库后，通过应用内集成管理保存 Google OAuth Client ID/Secret并授权邮箱。此模式要求有效管理员会话；授权回调只接受一次性状态，且发起会话必须仍有效。Google Cloud 需登记同一 Origin 加 `/api/integrations/gmail/callback`；本机模式可继续使用 `http://localhost:4178`。发信和邮件状态写入依实际会话及邮箱授权执行，不按开发或生产人为禁用；Webhook、后台归档及浏览器后台推送仍分别受各自能力和配置约束。

## Rust + TypeScript 常用开发与验证命令

- 重新生成 OpenAPI 规格与 `@hey-api/openapi-ts` 客户端：`npm run api:generate`
- 前端严格类型检查：`./node_modules/.bin/tsc -p app/frontend/tsconfig.json --noEmit`
- 架构、Token 与 OpenAPI 契约检查：`npm run check`
- 前端生产构建：`GETRICH_PRODUCTION_BUILD=1 FACAI_ACCOUNT_API_BUILD=1 npm run build --workspace @getrich/frontend`
- 公共工作区页签的 Chromium 回归：将 `GETRICH_PREVIEW_URL` 指向隔离的本地 Vite 预览，执行 `node scripts/browser/focus-audit.mjs --workspace-tabs`。脚本屏蔽业务网络，在七个入口和五档宽度验证点击区、SVG 轨道、页签高度与切换后尺寸。使用同一脚本的 `--workspace-dialogs` 检查代表性真实页面弹窗；`GETRICH_FOCUS_THEME=dark` 可验证深色。
- 长图文邮件展开：将 `GETRICH_PREVIEW_URL` 指向隔离 Vite 后，执行 `node scripts/browser/mail-reader.mjs --thread-motion-only`，检查冷加载卡片高度、第一目标与最终高度、正文缓存复用、有源尺寸变化时就地更新、窄屏键盘和减少动画偏好。`--thread-header-only` 检查标题不参与高度动画、悬浮不改变箭头槽位、键盘和触屏可操作，以及展开详情时直接显示完整时间。`--reader-image-policy` 独立验证图片授权、失败与追踪拦截。对生产构建的隔离预览运行 `node scripts/browser/mail-reader.mjs --reader-csp`，以真实 HTTP CSP 响应头回归隐藏预览文案、邮件原有边框与背景、媒体查询及外链图片拦截。
  同一隔离 Chromium 长图文样例：旧实现先展开到加载态 250px 再跳至 1,632px（1,382px 跳变）；新实现加载时卡片保持 50px，首次动画目标和结束高度均为 1,632px（240ms，二次跳变 0px）。样例重复打开的正文请求由 2 次降为 1 次。不把隔离样例结果等同于真实邮件、弱网或 Windows WebView 的性能。
- 前端与仓库工具测试：`npm test`。旧测试若直接启动 Node 后端，不再计入现行覆盖；以 Rust 实际接口和隔离数据库回归为准。
- Rust 格式、Lint 与测试：`cargo fmt --all --check`、`node scripts/release/rust-preflight.mjs server`、服务端 crate 测试命令见 [数据库测试](database-tests.md)；Windows 原生 Lint/构建使用 Windows 实机或 CI。数据库与 Redis 独立回归见 [测试说明](database-tests.md)。

## 发布前 Rust 检查

Rust 版本由根目录 `rust-toolchain.toml` 固定。运行 `node scripts/release/rust-preflight.mjs install` 安装并核对 Cargo、Rust 和 Clippy；即使 PATH 中已有 Homebrew Cargo，预检也使用指定的 Rustup 工具链。服务端用 `node scripts/release/rust-preflight.mjs server`；Windows 实机或 CI 用 `node scripts/release/rust-preflight.mjs desktop`。升级 Rust 时同时更新 Dockerfile 中对应版本的官方镜像摘要，再跑两端预检。
