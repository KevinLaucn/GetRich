# 开发与验证

在项目根目录操作，使用 Node.js 24、npm 11；仓库统一使用 npm workspaces 和一份 `package-lock.json`。

```sh
npm ci
npm run dev
npm run check
npm test
npm run format:check
npm run build
npm run serve
```

### Mac mini 本机运行入口

Mac mini 的本机测试部署位于源码根目录的 `dev/`（整目录忽略，不提交 Git）。应用和数据库由 `dev/docker-compose.yml` 与 `dev/.env` 管理。运行生产镜像，不挂载源码、不启用热更新。访问 `http://localhost:4178/app`，PostgreSQL 不发布端口，数据放在 `dev/data/postgres-rust`。

源码根目录只保留生产编排和环境变量的示例文件。不从源码目录启动 4178，也不要重启已停用的旧开发容器。需要改前端时，从源码目录运行 `npm run dev` 并使用 Vite 提示的开发地址；它不替代 4178 的单用户生产镜像。旧的根目录 `preview.mjs` 与 `dist/` 保留供兼容。

`npm run format` 统一前端、脚本和文档格式；编辑器遵循根目录 `.editorconfig` 与 `.prettierrc.json`。

`npm run build` 仍输出根目录 `dist/`。根目录 `preview.mjs` 是兼容入口，实际服务在 `app/backend/legacy-node/entries/preview.mjs`。旧的独立静态预览已停用。

## GitHub 自动构建镜像

CRM 设置与搜索详情运行 `node scripts/browser/crm-settings.mjs`，聊天数据与图片预览运行 `node scripts/browser/focus-audit.mjs --chat-data-only`，邮件撤销与切换发件人运行 `node scripts/browser/focus-audit.mjs --mail-send-queue`。脚本使用隔离的 Chrome 配置及测试数据，不访问真实客户、邮箱或外部集成。

Zernio 的本机配置、只读检测与部署边界见 [Zernio 接入](zernio.md)。集成设置用 `node scripts/browser/integration-settings.mjs` 验收；脚本隔离浏览器、拦截业务请求，不触发真实外部连接。

工作流在 `.github/workflows/docker-image.yml`。PR、推送 `main`、推送 `v*` 标签和手动运行都会执行 `npm run check`、`npm test`，并校验生产 Compose（含邮件 profiles）、空 PostgreSQL 迁移、生产镜像页面与资源、邮件模块是否打包，以及开发 API 是否保持关闭。Node 统一为 24（本机可用 `nvm use`），CI 使用 npm 11.12.1；Docker 基础镜像固定多架构 digest。

校验通过后，推送 `main` 发布 `ghcr.io/kevinlaucn/getrich:main`；推送 `v1.2.3` 发布 `:1.2.3`，预发布标签如 `v1.2.3-rc.1` 也支持。每次发布另带 `sha-<完整提交号>` 标签，运行摘要记录镜像 digest。PR 不发布；手动运行默认只校验，在 `main` 显式勾选 `publish_image` 才发布。镜像支持 `linux/amd64` 和 `linux/arm64`，启动检查在 amd64 执行。

发布通过内置 `GITHUB_TOKEN` 的 `packages: write` 权限，无需配置发布 PAT；仓库必须启用 GitHub Actions，已有同名 GHCR 包须允许本仓库 Actions 写入。包的可见性单独在 GitHub Packages 设置；私有包的服务器拉取需要具有 `read:packages` 权限的凭据。

Dockerfile 的 `production` 目标从当前源码在镜像构建阶段编译前端，只把生成的 `dist/` 和运行所需文件放进最终镜像；不读取主机现有的 `dist/`，不传入数据库、Nylas 或应用主密钥。运行检查只生成一次性测试密钥。工作流只发布镜像，不自动更新服务器或执行数据库迁移。

本地可重复执行发布验收，无需真实密钥或连接现有数据库：

```sh
docker build --target production -t getrich:local .
node scripts/check-release-image.mjs getrich:local
node scripts/check-admin-image.mjs getrich:local
node scripts/check-https-image.mjs getrich:local
node scripts/check-release-compose.mjs
bash scripts/check-db-migrations.sh
```

部署主机在已忽略的 `.env` 中，把 `GETRICH_IMAGE` 设置为私有 GHCR 的 `ghcr.io/kevinlaucn/getrich:sha-<完整提交号>`，优先使用 `ghcr.io/kevinlaucn/getrich@sha256:<摘要>`。生产 Compose 不负责构建；同一变量固定 `app`、`mail-webhook`、`mail-worker` 和 `mail-pixel` 的版本，沿用现有 secrets 和数据库卷。仅部署应用时运行：

```sh
docker compose config --images
docker compose pull --policy always app
docker compose up -d --no-build --no-deps app
```

使用中的邮件服务也要一起拉取并重建，避免应用和 worker 混用不同版。Webhook 部署用 `docker compose --profile mail-webhook pull --policy always app mail-webhook mail-worker`，然后 `docker compose --profile mail-webhook up -d --no-build --no-deps app mail-webhook mail-worker`。如已启用跟踪再加 `--profile mail-tracking` 和 `mail-pixel`。将拉取与启动分开，`up` 不会自行拉取应用镜像。具体启用、迁移和验收见 [Webhook 部署说明](nylas-webhook.md)。回滚时把 `GETRICH_IMAGE` 换回旧 digest 并执行同组命令；如变更含数据库迁移，先确认旧版兼容。

默认编排只绑定回环；公网 HTTPS 按[生产部署说明](production-https.md)配置。两种模式都不启用开发登录、邮件写入、开发归档或后台通知。本机 4178 在 `dev/` 运行目录管理，不使用旧源码挂载编排。若要在本机用生产模板验证自建镜像，运行 `docker build --target production -t getrich:local .`，无需预先生成主机 `dist/`。

工作台统一以 `/app` 为入口（例如 `/app/mail`、`/app/settings/account`）。登录页保留 `/sign-in`，API 保留 `/api/`。打开 `/` 或 `/app` 时，登录后按个人落地页进入，默认是 `/app/home`。旧的无前缀页面链接会跳到新路径并保留查询参数；旧 Hash 路由不再解析。预览服务不对未知资源或 API 返回入口 HTML。

## 安装 ReUI 组件

```sh
cd frontend
npx shadcn@latest add @reui/<组件名>
```

`app/frontend/components.json` 保留已验证的 `registry.collectui.pro` 授权地址；`app/frontend/.env.local` 保存 `REUI_LICENSE_KEY`，不提交或共享。它只给 CLI 使用，不加 `VITE_` 前缀，以免进入浏览器构建。新环境可以从 `.env.example` 复制变量名后自行填入授权。

官方组件继续落在 `app/frontend/src/components/ui` 或 `components/blocks`，与 registry 默认结构一致，便于后续对比更新。不要直接覆盖带有中文事件和插槽的块，先用 CLI `--diff` 检查。

## 新功能放置

1. 页面入口放 `pages/<业务>/`，在 `config/navigation.jsx` 登记导航和页签。
2. 有独立状态和业务交互的能力放 `features/<功能>/`。
3. 只有两个以上业务复用的组件才提升到 `components/common`；基础组件优先复用 `components/ui`。
4. 数据访问放 `services`；接真实接口前先补 `contracts`。
5. 视觉变量改 `styles/theme.css`，局部布局留在功能或业务样式中。
6. 运行校验、构建，并检查浅色、深色、桌面和手机页面。

助手的模拟流式协议和验收项见 [助手说明](assistant.md)。ReUI 扩展状态色统一维护在 `theme.css`，后续执行初始化或更新主题时必须保留，校验脚本会阻止遗漏。

首页展示运营总览；日期、币种、模块和空状态口径见 [首页说明](dashboard.md)。首页数据统一经 `services/dashboard.js` 读取。

订单与邮箱列表复用 `hooks/useListGlide.js`、`components/common/ListGlide.jsx` 和 `styles/records.css`：首次进入淡入，同一列表换行滑动 280ms，相邻分隔线随高亮隐藏。滚动、筛选和切换视图会清除旧位置；触屏不触发悬停，系统减少动态效果时关闭位移动画。邮件分组标题不参与高亮。

网站消息会话、全局搜索结果也复用同一动画；会话选中态继续保留。订单、询价、库存、客户列表本身共用 RecordList。图表、消息正文、设置行及含多个操作的助手建议卡不套用整行高亮。

邮箱文件夹导航、网站消息筛选导航也复用同一高亮。导航启用 `trackWidth`，同时跟踪横纵位置和宽度，支持横排及手机换行；保留独立选中背景，移出指针只隐藏悬停层。导航不显示列表分隔线。

邮箱移除重复的“邮件中心/收件箱”抬头和顶部“全部/未读/有附件”筛选，搜索和详情返回保留。“未读”侧栏查询收件箱未读消息；资料库及日程/提醒入口按各自文件夹筛选，当前无演示记录时显示空态。账号下拉显示现有演示账号，“连接其他账号”仅演示输入与反馈，不建立真实授权，不保存邮箱密码；不添加已保存视图区域。

邮件详情标题上方使用 ReUI 同款 Lucide 线框图标，依照 2／4／5 分组（回复、转发为首组），悬停只加深并轻微放大图标，提示即时显示，保留 shadcn 下拉菜单，不显示 Inbox 标签。快捷键只在邮件详情焦点内生效。删除仅移至本地废纸篓，可恢复，无自动清空；稍后处理及本地待办可在「提醒」找到。静音只是本地状态，不能处理未来回复。回复、全部回复及转发仅创建草稿；附件为模拟记录，不含真实文件。不接入 Nylas、Gmail 或 Google Tasks。

邮件列表单击打开邮件，右键或 Shift+F10 打开行菜单，行尾「更多操作」提供相同项目。列表快捷键仅在该邮件行拥有焦点时生效：U 切换已读、Shift+Enter 在新窗口打开、S 收藏、Ctrl+C 复制局域网预览链接、Delete 移至废纸篓。两种入口共用菜单项和本地演示状态，不含向外分享或真实邮箱屏蔽。菜单和子菜单通过 `MenuGlide` 复用列表高亮动画及主题文字色，删除仍保留危险操作色。

邮件日期由 `mail-time.js` 统一处理：列表右对齐，今天和昨天只显示时间，过去 7 天显示星期，更早显示月日；详情显示完整的中文月日、星期与时间。防追踪图标只在来信详情显示。正文保持纯文本，不请求远程图片或追踪像素；不展示虚构计数，也不提供放行按钮。未来接入真实 HTML 邮件时，需单独实现清洗与远程内容策略并验证无外部请求。

邮件列表的助手默认打开「对话」，详情默认打开「联系人信息」。可手动切换；收藏、标签等同一封邮件的状态变化不会重置所选页签。返回列表时保留该模块的对话和输入草稿。

邮件列表支持勾选和 Ctrl+A（Mac 也接受 Cmd+A），只选择当前文件夹与搜索结果中的邮件。进入多选后，Ctrl+K 打开底部的「操作」菜单，Esc 或「清除」退出多选。输入框保留原生全选行为；切换文件夹、视图或搜索条件会清除旧选择。批量删除仅移至废纸篓，能还原原文件夹。

线程用邮箱账号与显式线程 ID 分组，不按主题猜测。列表同一线程显示一行及封数；多选、批量操作只影响当前文件夹和搜索范围内匹配的邮件，不连带隐藏的历史邮件。详情按时间从旧到新排列，默认展示摘要；各封邮件可分别展开正文、附件和回复入口。没有线程 ID 的邮件保持独立，但详情用同一套邮件卡片；单封默认折叠，不显示历史折叠分组。原型使用模拟数据，未接 Nylas。

详情超过三封时保留首封和末两封，中间邮件可整体展开；直接打开历史邮件链接时自动显示目标，阅读期间新到的邮件保持可见。历史分组和单封正文共用 `AnimatedCollapsibleContent` 高度动效，并尊重系统的减少动态效果设置。

写信和回复共用居中弹窗，正文的 Lexical 编辑器在弹窗打开时才加载。回复默认收起主题行；抄送、密送和主题可分别展开。正文不显示格式工具栏，保留编辑器原生格式快捷键。草稿把纯文本、Lexical 编辑状态、签名和引用分别保存在本地，HTML 签名只渲染安全标记，不加载远程图片。

收件人、抄送和密送统一使用 `MailRecipientCombobox`；其键盘导航和胶囊删除来自 shadcn/Base UI Combobox，建议来自本地演示邮件，不访问外部通讯录。

「发送」只创建本地演示记录。「稍后发送」菜单可选预设、自选时间或保存草稿；自选时间复用 Calendar 和 Dialog，确认前显示日期、时分和当前设备的 UTC 偏移。邮件页打开时处理已到期的本地计划，关闭页面时不会后台运行。附件二进制保存在当前浏览器的 IndexedDB（每封合计 10 MB），不上传，也不连接外部邮箱。

线程每封展开后的回复和转发用日期前的小图标；回复默认保留相关收件人和抄送，不包含自己或密送人。邮件工具栏与逐封操作共用白底提示。线程标题下的卡片头复用列表滑动高亮，并保留独立展开状态。

邮件详情的翻译入口显示当前邮件的本地中文演示译文，不替换原文、不发送正文；没有对应译文时显示未接入。已发送邮件的打开跟踪入口仅说明未启用，不把没有跟踪数据误报为「未打开」。收件侧的防追踪提示不变。

## 首页运营总览

首页保留 App Shell，复用 ReUI Frame、Badge、Chart、Sheet 及现有分段切换。布局和数据口径见 [首页说明](dashboard.md)。仅模拟模式填充样本，不额外创建订单、库存、任务或访客独立路由。邮件、网站消息、询价和客户仍使用各自的业务页面。

## 应用内双栏

联系人/公司目录由 `features/crm/CrmDirectoryGrid.jsx` 维护，保留 ReUI Frame、Filters、Data Grid、多选操作条和详情 Sheet 的组合。设计来源：`@reui/solution-crm-3`；产品代码不保留 registry 演示页或模拟数据。`features/crm/ContactsDataGrid.jsx` 只提供中文字段、来源/等级选项、创建/编辑回调及本地批量保存；原有左侧客户类型、来源、搜索保留。表格顶部支持新建、字段显隐、排序与中文分页；高级条件通过 `features/crm/crm-filters.js` 编译官方查询树，保留 AND/OR 和取反语义，未完成条件不隐藏数据，不模拟网络延迟。

批量负责人可选当前账号或未分配；来源和等级读取工作区 CRM 配置，通过稳定 ID 更新当前选中的联系人/公司，失败不清除选择、不报成功。没有实现真实团队目录、外部邮件记录或名单服务，不沿用官方示例中的假成功 toast。表格调用 `CrmGridSurface` 复用公共滑动背景及分隔线，不复制一份动画。原有交易字段继续在无数据时显示“—”。

邮件、网站消息和询价记录统一调用 `useMessageListGlide`（位于 `hooks/useListGlide.js`），公共默认按实际行测量悬浮层的横纵坐标、宽高及滚动偏移。不要在业务 CSS 再补一份悬浮宽度或动画。悬浮背景、圆角、动画及分隔线淡出继续由 `ListGlide` 和 `styles/records.css` 管理；选中的会话、邮件和记录保留各自业务状态，同时隐藏相邻分隔线。

客户和询价目录的来源/渠道行使用邮箱资料库的普通行距，类型分类保留紧凑行，分组标题共用 `workspace-nav-section`。客户表格不显示操作列：点击整行查看详情，客户名称菜单保留查看和编辑入口。表头通过官方 Data Grid 的样式插槽复用 TAB 轨道的背景、圆角与公共 ListGlide，表头排序仍使用官方控件；未修改官方表格渲染器。

工作区 CRM 的“客户等级”与来源复用同一设置组件及官方 Sortable，支持添加、改名、拖拽排序和删除未使用项。等级通过稳定 `levelId` 关联联系人与公司；表格和详情读取当前名称，改名不丢关联，表单按设置顺序显示，可选择“未设置”。已有 `fcj-crm-v1` 数据没有等级配置时补空列表，不覆盖客户或来源数据，也不自动分配等级。

客户 `/app/contacts` 与询价报价 `/app/quotes` 共用 WorkspaceDirectory，内部组合邮箱的 WorkspaceSplit、WorkspaceNavigation 和 WorkspaceSearch，统一分类、渠道、搜索、计数、清除筛选及栏内间距。顶部各保留一个模块页签，原分类移入左侧。宽屏支持拖动与键盘调整分隔线，窄屏上下堆叠。

“客户”右侧使用官方 ReUI Data Grid（TanStack v9）和 DataGridColumnHeader，保留排序、中文分页与查看详情。联系人表包含联系人（附联系方式）、公司、来源、订单、销售额、客户等级、上次沟通、状态和备注；公司表将公司关系列改为联系人数。未接入的交易、等级和沟通数据显示“—”，不生成假统计。表格按官方固定列宽在栏内横向滚动，避免多字段挤压姓名。

客户侧栏分“客户类型”和“来源”，新建菜单分别创建联系人和公司，联系人可关联已有公司。表格行的编辑复用新建表单，可调整名称、联系方式、公司、来源和备注，保留记录 ID 与原状态。搜索覆盖名称、公司、联系方式、编号、来源、状态与备注。工作区新增 `/app/settings/crm`，使用官方 Sortable 管理来源的新增、改名、删除与顺序；客户侧栏读取同一来源列表，“所有来源”是固定聚合入口。来源通过稳定 ID 关联，改名/重排不丢关联；有客户引用的来源不可删除。初始“邮件”来源保留历史样例。CRM 数据由 `features/crm/crm-browser-store.js` 提供，当前保存在浏览器 `fcj-crm-v1`，不连接真实后端。写入失败不更新界面快照。全局搜索共用该数据入口，新增记录可直接打开。招财 AI 从工作台右下角打开。

询价页左侧保留全部询价、待报价、跟进中，并增加等设计稿和已报价的直接入口；渠道和搜索可组合。右侧复用 RecordList 和原详情，客户、需求、编号、渠道、时间、状态及备注仍可查看，不发送真实报价。空结果提供清除入口。

DataGrid 通过公开的 tableClassNames 配置取消重复的逐行悬浮背景，复用 ListGlide。useListGlide 的可选 rowSelector 识别官方表格的 data-row-id，不修改官方渲染器，也不复制一套表格动画。所有原有默认选择器及列表行为保留。

双栏用 `app/frontend/src/components/common/WorkspaceSplit.jsx`，在 AppShell 的主工作区内部负责左栏宽度、分隔线、独立滚动与窄屏行为。左栏用 `WorkspaceSplitSidebar`，右栏用 `WorkspaceSplitMain`，独立滚动区使用 `workspace-split-scroll`。邮件和设置用默认 `narrow="stack"`；客户会话用 `narrow="switch"`，传当前 `activePane`。页面自己处理选择、筛选、返回焦点及保存，不在布局内写邮箱或会话逻辑。

桌面双栏由 shadcn `Resizable` 封装驱动。WorkspaceSplitSidebar 默认使用邮箱的 `standard` 宽度，并自动提供 workspace-pane-inset 和 workspace-scroll-no-gutter。邮件、网站消息、设置、客户和询价均不再重复传入这些默认项。初始及最小/最大宽度以 WorkspaceSplit 的命名配置为准，内边距和分隔线尺寸在 theme.css 维护，分隔线颜色使用 color-line；右栏最小空间也会限制实际侧栏宽度。拖动或键盘调整后，当前宽度可偏离初始值。窄屏仍用同一组内容，不展示拖动线，也不重建业务状态；上下堆叠时用相同主题分隔线。

### 快捷键

工作台和邮件的按键定义、事件匹配统一放在 `app/frontend/src/lib/shortcuts/`。修改按键改 `bindings.js`，说明弹窗、菜单提示和事件匹配都读取同一份绑定；实际的回复、归档等动作仍留在业务模块。Lexical 编辑器自己的按键只在帮助面板展示，不重复监听。

按键只在对应区域生效，输入、中文组字和菜单优先。邮件列表有选中项时，Ctrl+K 打开批量操作，其他情况下由全局搜索接管。

邮件列表支持 J/K 或上下方向键移动焦点，Enter 打开邮件，详情按 Esc 返回列表。问号打开快捷键说明；真实邮箱详情按当前工具栏的提示和操作是否可用执行。

弹窗、侧栏及确认框沿用 Base UI 的 Esc 关闭机制，关闭按钮与帮助共用按键配置。工作台禁止在打开、关闭、切页或异步加载后自动移动焦点，搜索和新建表单同样不自动聚焦。用户点击、Tab 和方向键导航仍提供正常焦点；未聚焦的弹窗只在用户按 Tab 时进入最上层，Esc 仍只关闭最上层。

焦点审查、实测落点及浏览器回归入口见 [焦点审查与回归](focus-audit.md)。

## 可选：用 CodeGraph 辅助重构

已安装本机 CLI 时，在仓库执行 `codegraph init --local-only` 生成本地索引；不提交 `.codegraph/`，也不把工具作为构建依赖。变更后用 `codegraph sync`，用 `codegraph callers <符号>` 核对调用方，用 `codegraph affected --filter 'scripts/tests/*.test.mjs' <文件>` 找受影响的单测。图索引是线索，动态导入、配置与浏览器行为仍需核对源码和跑回归。

### 生产镜像的单管理员登录

在私有 `.env` 配置 `FACAI_SUPER_ADMIN_EMAIL` 和 `FACAI_SUPER_ADMIN_VERIFIER`。
用 `node scripts/admin-password-verifier.mjs 管理员邮箱` 从标准输入读取密码并输出哈希（不要把密码放进命令参数、Git 或镜像）。更换邮箱或密码时重新生成哈希并重启应用；重启后旧会话失效。
生产模式只接受这一个帐号，使用服务端会话和 HttpOnly、Secure、SameSite=Strict 的 Cookie。公网单管理员部署按 [HTTPS 部署说明](production-https.md) 配置；回环/SSH 私用仍将公开 origin 留空。账户登录本身不需要数据库；将 `FACAI_MAIL_PROVIDER=nylas` 与正确的数据库及 Nylas 密钥一起配置后，可以读取已绑定邮箱及保存邮件偏好。此模式要求有效管理员会话；授权回调只接受一次性状态，且发起会话必须仍有效。Nylas 需登记同一 origin 加固定回调路径；本机模式可继续使用 `http://localhost:4178`。发送、邮件状态写入和开发侧后台同步不因此启用。

## Rust + TypeScript 常用开发与验证命令

- 重新生成 OpenAPI 规格与 `@hey-api/openapi-ts` 客户端：`npm run api:generate`
- 前端严格类型检查：`./node_modules/.bin/tsc -p app/frontend/tsconfig.json --noEmit`
- 架构、Token 与 OpenAPI 契约检查：`npm run check`
- 前端生产构建：`FACAI_ACCOUNT_API_BUILD=1 npm run build --workspace @getrich/frontend`
- Node 兼容测试：`npm test`
- Rust 格式、Lint 与测试：`cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`
