# 项目架构与目录约定

## 当前状态

前端是 React + Vite 的中文运营工作台，采用本项目维护的工作台布局（GetRich Workspace Shell）及 shadcn/Base UI 等基础组件。第三方源码来源与许可单独记录于 [第三方声明](notices/BRICKLANE-THIRD-PARTY.md)。真实模式已接入 CRM、待办、Gmail、Zernio 与 Codex 助手的服务端契约；首页销售与独立站表单统计等尚未完成真实业务接入的部分保持演示或空态，不能把示例当真实业务。CRM 浏览器模式与服务器模式隔离。Gmail OAuth 邮箱绑定、归档及账号邮件偏好使用 [PostgreSQL](postgresql.md)；邮件接入见 [Gmail](gmail-mail.md)。

## 目录

```text
搞钱办/
├── app/
│   ├── frontend/                  React + TypeScript + ReUI
│   │   └── src/                   app、pages、features、components、services 等分层
│   ├── backend/
│   │   ├── crates/                getrich-core、getrich-db、getrich-infra、getrich-agent、getrich-integrations、getrich-server
│   │   ├── migrations/            原编号 SQL，内容与校验和不变
│   │   ├── tests/                 数据库回归与邮件对账测试入口
│   │   └── config/                可提交的配套文件，无真实凭据
│   ├── desktop/                   Tauri Windows、共享 SQLite 核心及更新模块
│   └── contracts/                 OpenAPI 产物及可执行共享契约
├── docs/                          架构、开发、部署、数据库、UI、资源和接口说明
├── scripts/                       仓库级生成、检查、测试和运维工具
├── .agents/                       技能与配套材料，原位保留
├── .github/                       GitHub Actions，原位保留
├── dev/                           本机私有配置和数据，忽略且不搬动
├── dist/                          构建产物，忽略；既有预览读取路径不变
├── preview.mjs                    已安装后台服务的兼容入口
├── AGENTS.md                      工具和技能入口
├── README.md                      项目简介和文档导航
├── Cargo.toml / Cargo.lock        Rust workspace 及锁文件
├── package.json / package-lock.json  npm workspace 及唯一依赖锁文件
└── Dockerfile / docker-compose.example.yml  根目录构建与编排示例；`config/` 含生产环境文件模板
```

`.preview/` 是原有本机预览日志、导出及历史备份，已忽略，不属于代码目录，也不被构建引用。不要把新源码或功能放进去。

## 分层规则

- `app` 负责组装页面、骨架和 Provider，不承载每个页面的完整实现。
- `pages` 是页面入口，组合功能组件；页面专用的小组件放在该页面的 `components/`。
- `features` 保存业务交互、业务 Hook 和局部样式；功能之间共享的内容提升到 `components/common`、`hooks` 或 `lib`。
- `components/ui` 不放业务请求或业务数据。保留官方组件 API；骨架只做必要的中文配置、事件和内容插槽接入。
- 全局右侧固定工具栏与上下文面板基础设施位于 `app/frontend/src/components/common/context-panel/`（`RightContextToolbar`、`ContextPanel`、`ContextPanelProvider`），由业务模块按需注册工具。
- 全局日期时间基础设施位于 `app/frontend/src/lib/datetime/`（带 `Intl` 缓存与单一全局时钟），统一公共组件位于 `app/frontend/src/components/common/datetime/`（`DateTimeText`、`DateGroupHeader`），禁止各业务模块自行拼接或重复实例化格式化器。
- `config/navigation.tsx` 是导航和页面 TAB 的唯一配置，侧栏和应用共同使用。
- 页面和功能通过 `services` 获取业务数据，不直接绑定 mock 文件路径。邮件种子数据暂存于邮件功能内部。
- [聊天互动](contracts/chat-conversations.md#引用快捷回复与已读)沿用 Chat Core 发送记录和状态表。Core 校验目标作用域、按钮、幂等内容、回复时限和已读游标。适配器负责各平台的引用字段、快捷回复、回显和回执协议。前端按连接能力及消息状态渲染，禁止用其他连接代发。
- [聊天附件](contracts/chat-conversations.md#聊天附件)复用 Chat Core、连接权限、原消息事务和私有 R2 的 `chat/{渠道}/` 前缀，按 `avatars/`、`attachments/`、`media/` 分类。独立站保留原件，社媒按账号归档已保存的附件，读取时核验当前授权，单独缓存会话对方头像。工作台按连接能力选择文件，经共享二进制接口上传和预览。真实附件不写入示例库、会话存储或持久化查询缓存。
- 网站消息的样例、旧会话状态兼容和浏览器持久化由 `services/chat-example-store.ts` 负责，真实模式不读取样例消息或访客状态。
- 颜色和字体值只在 `styles/theme.css` 编辑。功能 CSS 可以定义局部布局变量、引用主题变量，不能另建一套配色。
- 前端源码不引用后端源码；运行时请求使用 OpenAPI 生成的 SDK，经共享 HTTP 层调用。旧 `app/contracts/http` 仅作兼容检查；后端 `getrich-core` 不导入具体业务模块。

- CRM 的业务表单、表格字段、筛选规则位于 `app/frontend/src/features/crm/`；浏览器存储实现位于 `services/crm-browser-store.ts`，真实模式访问 `services/crm.ts`。联系人页和设置页组合这些能力；`CrmDirectoryGrid` 从业务插槽接收数据、筛选与操作，不直接读取 CRM 状态。产品组件按实际职责命名；Registry 编号只记录来源，不作为业务组件名或目录名。
- 邮件和聊天通过 `RecordContactPanel` 注册全局联系人工具。邮件单选和阅读器共用 `useMailContact`，只传外部联系人、主题与线程标识。聊天只传当前对话所需的参与者与渠道字段。右栏和独立客户详情共用 `ContactIdentityHeader`。CRM 负责关联关系和备注，渠道提供上下文。唯一命中时读取档案，多条命中时列出候选，不按昵称合并。联系人查询沿用会话内存作用域，模拟数据只读写示例目录。
- `app/frontend/src/components/editor/` 保持通用。邮件表格排版、引用专用处理和追踪像素规则由 `features/mail/` 提供；通用编辑器和聊天不加载它们。保留已有 Lexical 草稿的节点类型 `mail-image`。


## 当前运行流程

```mermaid
flowchart LR
  Entry[main.tsx] --> Providers[app / Provider]
  Providers --> App[App / 导航和状态]
  Config[config / 导航与 TAB] --> App
  App --> Shell[GetRich Workspace Shell]
  Shell --> Pages[pages / 中文页面]
  Pages --> Features[features / 业务功能]
  Features --> UI[components / 公共组件]
  Pages --> Services[services / 数据入口]
  Features --> Services
  Services --> API[共享 HTTP 层 / 生成 SDK]
  API --> Axum[Rust / Axum]
  Axum --> Storage[PostgreSQL 权威存储]
  Axum --> Cache[Redis 可降级加速]
  Axum --> Agent[getrich-agent AI 运行时]
  Axum --> ProvidersAPI[厂商适配器]
  Services --> Mock[演示模式数据]
  Theme[styles/theme.css] --> Shell
  Theme --> UI
```

## 新功能接入后端

1. 在 Rust 路由与 DTO 定义请求和响应，按[共享契约规范](contracts/README.md)生成客户端并补回归。
2. `getrich-server` 编排业务，`getrich-db` 持久化，`getrich-integrations` 封装厂商请求。部署参数由运行环境注入，业务集成配置由数据库保存。
3. 前端在 `services` 新建真实接口适配器，替换当前 mock 入口，页面和基础组件不直接调用平台 API。
4. 页面和功能显式处理加载、空结果、错误和权限；完成接口验证后才移除对应演示数据。

本机源码预览和生产使用同一 Rust/Axum 服务；Node 仅用于前端构建、测试和仓库工具。

## 系统设置与外部服务

- [微信 Bot](wechat-ilink.md) 作为独立聊天 Provider 接入。服务端长轮询，聊天历史、命令任务和游标由 PostgreSQL 同事务保存，授权通过超级管理员本人扫码绑定。

- “安全”显示登录信息与当前会话退出，保留密码修改、两步验证和其他设备管理的界面，未接入时不执行这些操作。邮件未读数和会话未读圆点默认显示，可在「通知」关闭；邮箱偏好按稳定账号 ID 单独保存，只影响未读数字，不改变邮件的未读状态或列表；免打扰仍按设备时间临时隐藏提示，不改变未读状态；桌面通知在 HTTPS 或浏览器信任的本机地址上，由用户打开开关时请求浏览器授权；保存设备内偏好，测试通知走原生 API 并遵守免打扰。已配置 Web Push 的本机服务支持站内与系统通知的互斥投递，详见 [邮件 Web Push](mail-web-push.md)。账号邮件偏好读取服务器；设备实际授权和演示偏好仍留在浏览器。

- 工具目录 `/app/tools` 与独立页面 `/app/tools/shipping-rates`、`/app/tools/webdav`、`/app/tools/vault` 共用主导航「工具」。任一工具可用即显示入口，各页面独立检查对应配置或会话权限并按需加载。新增工具时同步登记 `app/contracts/navigation/page-paths.mjs` 的 `toolPaths` 和 Rust `getrich-core/src/navigation.rs` 的页面路径。WebDAV 同步客户端仍使用 `/dav/`。
- `app/frontend/src/pages/settings/SettingsPage.tsx` 负责双栏骨架和设置导航。分组、条目、搜索关键字及子路由统一由 `settings-sections.ts` 定义。每项使用 `/app/settings/<id>`，地址决定选中项，支持直达、刷新和浏览器前进/后退。`/app/settings` 保留桌面默认内容，窄屏显示设置目录；子路由在窄屏直接打开详情。
- 账号页在 `sections/AccountSettings.tsx`。登录邮箱只读，退出复用现有会话；全名停止输入后自动保存，失焦时立即写入；头像、时区、字体和着陆页变更时保存。偏好按账号保存在当前浏览器，不参与登录或邮件身份。邮箱所有权未经服务端确认时，账号页只显示登录邮箱图标。时区偏好用于工作台邮件和聊天日期格式，不改变服务端原始时间戳。着陆页只影响无指定页面的打开或登录，直达链接优先。主题沿用浏览器的主题偏好。
- 字体、光暗模式与掌柜助手入口集中在「账号 → 个人资料偏好」 (`sections/AccountSettings.tsx`)；不设独立外观页，也不展示主题色样板。邮件设置是邮箱账号和邮件偏好的唯一设置入口；邮件和网站消息共用的业务标签归「工作区 → 标签」。「应用」只收录已有的业务模块设置，目前为邮件、渠道；日历、任务、库存等实际有设置需求时再加入。没有内容的分类暂不实现设置操作。
- 工作区标签归档与实体标签替换使用同一工作区的 PostgreSQL 事务锁。两者在取得锁后检查引用或标签状态，再提交写入；已有引用的标签不能归档，已归档的标签不能分配。
- 集成目录读取 `app/frontend/src/config/integrations/index.ts`。连接状态按会话共享，静态目录不代替配置。管理员在「服务连接」配置 Gmail、Frankfurter 及其他已实现连接器，在「渠道」配置 [Meta 官方渠道](integrations/meta.md)。[Zernio](zernio.md) 设置默认隐藏，保留旧连接和服务商路由。Gmail、Zernio 凭据经服务端加密后写入 PostgreSQL，普通状态/配置接口只返回元数据，管理员按需回显受[专门权限约束](contracts/integrations.md)。Frankfurter 预填官方公开 URL，启停、币种和验证状态按账户保存在数据库，当前没有定时汇率同步。
- 凭据有效、OAuth 回调登记及具体账号授权分别显示。邮箱设置和渠道设置可跳到相应服务配置，不把已保存的 API Key 当作已绑定邮箱或已接通社媒同步。部署密钥和公开 Origin 仍由服务器提供。OAuth 协议公共工具、一次性意图和凭据安全分别属于集成协议层、站内授权编排与加密存储，详见[外部集成契约](contracts/integrations.md#oauth-公共基础层)。

前端目录、连接状态和真实操作分别维护，不再为目录卡片提供空表单。后端厂商客户端与业务持久化分开，见 [外部集成接入约定](contracts/integrations.md)。演示会话不授予生产权限；生产使用[服务端管理员会话](admin-auth.md)。

## 通知边界

工作台在 `app/useWorkspaceNotifications.ts` 按登录会话组装接收、偏好和页面刷新。业务页面通过统一通知组件报告本地操作。跨端事件由 `services/notification-delivery.ts` 等待和申领，`services/notification-output.ts` 统一选择浏览器或客户端、处理失败补显与点击。新业务复用这条通道，避免每个页面各自监听和弹窗。偏好读取遇到临时故障时按退避间隔自动恢复，未确认偏好前不展示。服务端首次建立或恢复 PostgreSQL 监听后立即补扫队列。

支持 Web Locks 的浏览器在同源、同账号和同数据模式下共用一个后台长轮询。前台独立接收，浏览器页面冻结或离开时释放等待和变更流。Windows 的主窗口换焦点时由原生桥取消旧等待。服务端为端点重新注册保留 350 毫秒，已确认领取的事件继续由该端处理。普通事件和重要告警各有两个消费任务，慢设备不会占用全部消费任务。

领取成功后按最新焦点和偏好选择展示位置。原生桥明确拒绝展示或浏览器报告展示错误时，当前会话最多暂存 128 条脱敏提醒，回到前台时补显一次，最长保留 2 分钟。首次打开提醒仅限前台，服务端以原始打开时间为准，超过 45 秒不再派发。网络结果不明时不猜测是否已展示。发送和批量操作的明确失败按任务 ID 在内存内去重 2 分钟，最多保留 512 条，处理中和结果待核对均不登记为失败。

管理员的渠道健康检查只读现有连接目录与 Threads 配置。已停用和待验签的渠道不作为断连。持续限流或暂不可用需连续两次独立检查确认，恢复即撤下。未授权用户不发起管理员探测。邮箱健康检查和服务端投递使用相同的邮箱范围，系统级发件核对不归属单一邮箱。

邮件、私信和任务提醒共用[通知投递契约](contracts/README.md#在线通知)。队列消费者在当前服务进程内优先寻找聚焦的窗口，兼容旧版订阅的前台流。没有前台接收时依次尝试后台 Windows 客户端、可用的 Web Push、已授权的后台浏览器。各端的账号、来源、时区和预览设置都需要匹配。领取成功才展示或播放提示音。历史回填、已打开的目标和免打扰时段不补发提醒。

聊天列表继续通过[聊天同步契约](contracts/chat-conversations.md#工作台同步与消息状态)接收变更提示，浏览器用 `signalsOnly=true` 区分变更流与旧版通知流。同步提示不触发第二次弹窗。Windows 通过平台层使用同一 HTTP 契约和原生系统通知，进程退出后无法继续在线接收。关闭所有标签页后的 Web Push 仍受[本机开发配置](mail-web-push.md)限制。

邮件打开记录只在启用跟踪的邮箱前台提示。迁移 `0174` 按授权代次、发送账号、任务和已发送记录匹配最近 45 秒内的首次打开时间，按任务去重。图片加载不等于本人已读，多个收件人共用像素时隐藏地址。发送失败、操作失败、同步异常和断连有独立类型，收件箱恢复批次的临时发件地址随摘要一起清空。

## Rust Workspace 与契约生成链路

- 服务端采用 Rust + Axum + PostgreSQL（`app/backend/crates/`）：
  - `app/backend/crates/getrich-core`：纯业务规则、稳定 ID（HMAC-SHA256）、AES-256-GCM 加解密、scrypt 校验、路由规范与请求/响应 DTO（不含数据库连接、密钥或桌面 UI）。
  - `app/backend/crates/getrich-db`：PostgreSQL 存储和四个隔离的最小权限角色。迁移沿用已有 SQL 与账本，首次建表和升级都由镜像中的一次性初始化任务处理。
  - `app/backend/crates/getrich-infra`：公共 Redis 基础设施实现（连接管理与熔断降级、`CacheStore` 版本化缓存与防击穿、ZSET 延迟唤醒与 Pub/Sub 事件总线（独立分布式锁工具仅保留已有验证，不装配进运行时））；通过 `GETRICH_REDIS_MODE=disabled|cache_only|hybrid` 控制运行模式。Redis 不阻塞 App 启动，缓存不可用时回源。缓存值按 App 运行实例隔离，共享作用域 Epoch：App 冷启动不会重新采用上个实例留在 Redis 的旧值，旧实例的值由 TTL 回收。此机制面向当前单 App 部署，不承诺多 App 并发写入时的故障一致性。 Redis 调度器只负责唤醒，任务优先级由 PostgreSQL 权威调度层决定；无实际业务消费者的通用 Redis 限流器不进入运行时。AI 运行恢复同样以单 App 实例为前提：启动时统一结束上一个进程遗留的运行中任务。禁止新旧 App 同时执行 AI 任务；如需滚动升级或多实例，先引入有所有权的运行恢复机制。
  - `app/backend/crates/getrich-agent`：Agent 运行时、模型与 Provider 注册，独立于数据库及 HTTP 服务端。
  - `app/backend/crates/getrich-integrations`：Gmail、Frankfurter、Zernio、Codex 协议、Google Translate、Amazon、Etsy、Medusa、物流及 Web Push 等适配器；具体功能以 [集成约定](contracts/integrations.md) 和已注册路由为准。
  - `app/backend/crates/getrich-server`：Axum HTTP 服务端（`getrich-app`），独立的签名 webhook、像素路由和 Tokio 同步任务。各模块继续使用不同数据库角色；部署共用镜像和进程不等于授予共享权限。镜像内一次性数据库入口为 `getrich-bootstrap`，OpenAPI 生成入口为 `getrich-openapi`。
- **生产部署边界**：长期运行应用、PostgreSQL 与内部 Redis（`app`、`migrate`、`postgres`、`redis`）；Compose 只管基础设施和启动依赖，宿主机现有反代负责域名和 TLS，PostgreSQL 与 Redis 均不对公网开放。生产业务配置由应用环境配置和数据库管理。见[生产部署](production-https.md)。
- **Web 登录会话**：有 PostgreSQL 的部署只持久化会话摘要，浏览器仍用 HttpOnly/Secure/SameSite Cookie，最长 8 小时且不滑动续期。更换 App 不丢会话，退出、重新登录和凭据变更都使旧会话失效；Redis 不承担鉴权。没有数据库的独立预览仍使用进程内会话，桌面端保留独立的设备授权。
- 单一契约链路：`utoipa-axum`（`OpenApiRouter` 同一次注册运行路由与 OpenAPI）→ `app/contracts/openapi.json` → `@hey-api/openapi-ts`（生成 `types.gen.ts`、`sdk.gen.ts` 与 `zod.gen.ts`）→ `app/frontend/src/services/http-client.ts`（禁止手改生成目录）。
- 集成与头像公共约定：新增第三方集成必须接入统一生命周期契约（`GET /api/account/integrations/lifecycle`、`PATCH /api/account/integrations/{provider}/enabled`）并在后端执行停用门禁；全站联系人头像统一复用 `ContactAvatar`（`app/frontend/src/components/common/ContactAvatar.tsx`）与 `resolveContactAvatar`。
- 后台任务与异步队列：统一复用 `getrich_core::contracts::job_queue::JobQueueStore` 契约与 `getrich_db::jobs::BackgroundJobQueue`（PostgreSQL 持久化权威来源），在 `hybrid` 模式下结合 `getrich-infra`（Redis ZSET 延迟唤醒与 Pub/Sub 提示）加快到期任务唤醒，故障时自动回退至 `LISTEN / NOTIFY` 与补偿扫描，禁止业务模块直接引入 `redis` 客户端或自建独立队列，详见 [后台任务](background-jobs.md)。
- 桌面端隔离边界：当前 Tauri / SQLite 桌面端只复用纯规则或客户端接口，不直连 PostgreSQL，也不持有服务端主密钥或第三方 API 密钥。

## Rust Crate 依赖方向与前端数据层

- **后端 Crate 依赖方向**：`getrich-core` 不依赖数据库、Redis、HTTP 服务或厂商适配器；`getrich-db` 仅依赖 `getrich-core`；`getrich-infra` 仅依赖 `getrich-core` 与 `redis`（不依赖 `sqlx`、`axum` 或业务实现）；`getrich-agent` 不依赖数据库、服务端或具体供应商；`getrich-integrations` 不依赖 `server`、UI 或具体持久化实现；`getrich-server` 负责应用组装、权限校验、路由编排与后台调度。严禁循环依赖与跨层访问内部实现。
- **前端数据层边界**：服务端权威状态以 TanStack Query 为统一查询缓存基础，按账号/工作区隔离 Query Key、精确失效并支持乐观回滚；弹窗开关、表单草稿等纯 UI 状态保留在 React 原生状态；严禁在业务组件直接访问第三方 API 或绕过 `services/http-client.ts`。

## 全局业务实体与跨平台身份关联

- **核心领域实体**：`Account`（系统登录账号）、`Workspace`（工作区归属）、`Member`（工作区成员）、`Contact`（自然人身份）、`Customer`（客户业务关系）、`Company`（组织主体）、`Integration` / `IntegrationAccount`（集成与授权账号）、`Channel` / `Conversation` / `Message`（通讯渠道与消息）、`Order` / `OrderItem` / `Product` / `SKU` / `Inventory` / `Transaction`（商流与财务，待接入）、`File`（文件资源）、`Job` / `Workflow`（后台任务与自动化）、`AuditEvent`（业务审计）。禁止不同模块定义互相冲突的实体，也不将异构业务塞入单一万能 JSON 表。
- **统一 ID 与外部身份关联**：保留内部 UUID、HMAC 稳定 ID、临时句柄（`HandleStore`）与外部平台 ID 的作用域边界；外部实体唯一性必须由 `workspace + provider + integrationAccount + externalId` 共同限定。跨平台联系人合并仅限已验证邮箱、标准化电话、平台用户 ID 或显式人工关联，严禁仅凭姓名、相似用户名或相同头像自动合并；联系人身份与客户业务关系保持分离且支持可审计的解除关联。

### 联系人、头像与 Chat Core 边界

| 归属 | 负责的能力 | 实现入口 |
| --- | --- | --- |
| 全局技术服务 | 认证、工作区与会话隔离、OpenAPI 与 HTTP、任务、事件、缓存、私有 R2、列表与分页控件 | `getrich-infra`、`lib/query-client.ts`、`services/http-client`、`lib/list` |
| 全局联系人与 CRM | 身份映射、唯一匹配、冲突、人工关联和解除、备注、客户资料 | `getrich-db/src/crm.rs`、`services/contact-identity.ts`、`hooks/useContactProfiles.ts` |
| 全局头像和资料面板 | 统一头像来源优先级、失败回退和身份色，邮件与聊天共用联系人面板。各来源独立授权 | `getrich-integrations/src/contact_avatar.rs`、`components/common/ContactAvatar.tsx`、`features/records/ContactProfile.tsx` |
| Chat Core | 按连接路由会话、参与者、历史、收发、附件、已读与未读、实时变更。每个连接和会话独立维护游标 | `getrich-server/src/chat`、`services/chat`、`hooks/useSocialInbox.ts`、`hooks/useContactConversations.ts` |
| 各渠道适配器 | 平台授权、会话归属核验、参与者字段、媒体地址和平台限制。独立站以本地会话为准 | `getrich-integrations/src/meta`、`getrich-integrations/src/zernio`、独立站适配器 |
| Chat 页面 | 会话选择、筛选、消息展示、编辑器、把选中参与者和会话上下文交给右栏 | `ChatWorkspace.tsx`、`useChatParticipants.ts` |

全局共享联系人 ID 与头像展示规则。平台照片受原连接授权限制，不写进 CRM 正式资料，也不复制到其他渠道。邮箱照片沿用邮箱授权与私有缓存。联系人关联变化不改变聊天路由、消息翻译键、原会话或发送目标。详见[联系人名片](contracts/chat-conversations.md#联系人名片)。

## 架构决策记录（ADR 摘要）与依赖治理

| 决策项 | 当前选择 | 依据与重新评估条件 |
| --- | --- | --- |
| 运行架构 | 模块化单体（`app` + `postgres` + `redis` + 一次性 `migrate`） | 低部署成本与强事务一致性；仅当单机资源与业务隔离确有实测瓶颈时再评估拆分 |
| 异步队列 | PostgreSQL `BackgroundJobQueue` + `LISTEN/NOTIFY`，Redis hybrid 加速唤醒 | 复用数据库事务、租约及补偿扫描；Redis 不可用时降级，不引入第二套权威队列 |
| 契约体系 | Rust `utoipa` → OpenAPI → Hey API（TS/SDK/Zod） | 单一权威源消除三份手写契约漂移 |
| 全站搜索 | 优先 PostgreSQL 索引 / FTS / `pg_trgm` | 满足权限过滤与中小规模检索；仅当实测不足时再评估独立搜索引擎 |
| 依赖管理 | 单一 `package-lock.json` 与 `Cargo.lock` | 严禁提前安装无实际使用者的依赖或引入竞争框架 |

## 新业务模块接入检查清单（20 项）

新增模块前须逐项核对：1) 是否已有相同能力；2) 复用已有实体；3) 明确数据所有权；4) 明确权威来源；5) 走统一 Rust/OpenAPI 契约；6) 复用统一前端数据层；7) 遵守业务状态机；8) 按需使用后台任务；9) 复用 `JobQueueStore`；10) 明确第三方同步策略；11) 接入统一集成生命周期；12) 服务端权限与作用域边界；13) 精确金额与 UTC/业务时区；14) 文件元数据与权限隔离；15) 有界缓存与失效策略；16) 错误处理与待对账路径；17) 关键变更审计；18) 数据保留与删除规则；19) 性能与资源预算；20) 隔离回归测试。

## 前端首屏与按需加载

- 工作台仅在使用时加载右侧助手、全局搜索、记录详情及相关面板。桌面更新界面不进入 Web 首屏；模块工具按钮先注册，具体面板在展开时载入。
- 生成的 Zod 校验按账号、邮件、聊天、客户、待办、助手与集成分组，由 `npm run api:generate` 派生，不维护第二套手写规则。同步缓存检查和前台通知仍在启动路径；只读 HTTP 请求和其校验代码可以并行，任何响应在返回业务前仍要完成校验。写请求继续先验证再发送，等待分包时如果账号上下文改变则取消。
- 衡量首屏时以实际请求的 JS 总量为准，并另记 HTTP 压缩后的传输量。分包不得以仅换文件名或提前加载全部子包来通过。

## 前端服务端状态基础设施（Phase 2.1）

- **唯一 `QueryClient`**：全局仅在 `app/frontend/src/lib/query-client.ts` 创建 `appQueryClient`，通过 `AppEntry.tsx` 注入 `QueryClientProvider`；`scripts/check-architecture.mjs` 禁止在其他前端文件实例化 `QueryClient`。
- **作用域隔离 `queryKeys` 与分层 `cachePolicies`**：所有查询键集中定义在 `queryKeys`，按账户/邮箱/工作区隔离；按数据特性配置有界 `staleTime` 与 `gcTime`，防止长期运行无界增长。
- **邮件列表与详情读取：** 首屏优先读取当前邮件视图，不抢跑其他列表；成功显示后可空闲预热其他视图的摘要。悬停、聚焦、滚动和空闲均不读取线程或正文；只有打开线程才查详情。线程和正文按会话、应用入口、账号、消息和版本隔离；正文只保留在内存，摘要快照不得取消进行中的权威请求。见 [邮件归档契约](contracts/mail-archive.md#列表与详情正文)。
- **跨标签页缓存与会话边界**：会话变化时清当前标签缓存，主动登出另广播 `clear` 清其他标签的查询和滚动状态。当前广播不是认证事件，不保证其他标签立即切走。查询失效只广播必要的键，不传凭据或业务正文。接入落盘缓存前须另做跨标签退出、旧会话迟到读写拦截及数据隔离，不清除独立草稿。

## 全局共享列表基础设施（Phase 2.8）

- **分层落位**：遵循 `scripts/check-architecture.mjs` 分层约束，纯核心算法位于 `app/frontend/src/lib/list/`（`types.ts`、`pagination.ts`、`cache.ts`、`scroll.ts`、`selection.ts`），状态与控制 Hooks 位于 `app/frontend/src/hooks/list/`（`useInfiniteList.ts`、`useListVirtualizer.ts`、`useListScrollRestoration.ts`、`useListSelection.ts`、`useListKeyboard.ts`、`useListController.ts`），UI 状态与虚拟列表渲染位于 `app/frontend/src/components/list/`（`VirtualList.tsx`、`InfiniteList.tsx`、`ListSkeleton.tsx`、`ListEmpty.tsx`、`ListError.tsx`、`ListLoadingMore.tsx`）。
- **列表默认参数**：预取、虚拟化缓冲、预估行高和阈值以 `app/frontend/src/lib/list/types.ts` 的 `LIST_DEFAULTS` 为准；缓存策略以共享数据层及业务调用为准。前端目标页大小不是后端接口承诺，不在文档重复维护数值。
- **强制规范**：今后新增业务列表默认复用共享列表基础设施与 `@tanstack/react-virtual`，禁止各业务模块重复实现游标分页状态、滚动恢复或自行引入其他虚拟列表库；表格型业务继续复用 ReUI `DataGrid`，聊天正文反向分页独立扩展。

### 新业务列表接入模式

- **最简 / 无限滚动 / 虚拟列表**：业务层提供 `queryKey`、`queryFn`、`getNextPageParam`、`getItems`、`setItems`、`getItemKey` 与 `renderItem`，调用 `useListController` 并将返回值传入 `<InfiniteList />`（按需开启 `groupBy`、`stickyHeaders`、`enableKeyboard`、`selection`）。
- **搜索与筛选列表**：将搜索词、筛选条件、排序字段纳入 `queryKey` 与 `scopeKey`，切换条件时自动隔离缓存与滚动锚点。
- **深分页后台刷新**：邮件和聊天列表已展开的后续页不应被首屏刷新、通知和重连串行重拉。请求一次首屏；其下页游标未变才复用后续页，边界变化则从新游标续读。失败保留旧列表；账号切换或更新后的快照不被迟到请求覆盖。
- **实时与乐观更新**：使用 `useInfiniteList` 返回的 `prependItem`、`upsertItem`、`updateItem`、`batchUpdateItems`、`removeItems`、`restoreItem` 直接更新分页缓存；并发操作须配合操作序号防旧失败回滚覆盖新状态。
- **DataGrid 集成**：保留 `DataGrid` 列管理与表格渲染，通过 `useQuery` / `useInfiniteList` 与 `useListSelection` 复用查询缓存与多选状态。


## 统一业务通知底座规范

- **公共前端通知模块（`components/common/notifications/`）**：站内所有 Toast 反馈、邮件/私信前台卡片、同步进度、授权/健康告警与桌面更新提醒均统一收敛至 `app/frontend/src/components/common/notifications/`（对外暴露 `notify` 与 `NotificationHost`），复用 `Sonner` 作为唯一调度宿主、`theme.css` 语义令牌与公共 `Button` / `ContactAvatar`；架构门禁禁止业务层直接引入 `sonner`。
- **事件与反馈分离**：保存成功、同步完成、操作失败等界面反馈仅通过 `notify` 在本地展示，不入库、不发系统通知；新邮件、新私信、系统健康告警与任务提醒等业务事件统一写入 `facai.notification_events` 并在同一 PostgreSQL 事务内入队至 `facai.background_jobs`（`queue = 'notifications'`），业务模块禁止自建通知卡片、直接调用系统通知或另建队列。
- **契约、安全裁剪与去重**沿用 `getrich-core`、OpenAPI、生成的 SDK 和类型化站内目标。关闭预览后，前台、浏览器和原生桥均不得带入发件人、主题或正文。服务端以 PostgreSQL 事件行锁选定唯一接收端，客户端提交回执后须等肯定答复。Web Push 沿用 Service Worker 账本，结果不明时只重试同一端点。旧版 SSE 仍支持原 2 秒回执。展示权已提交后设备崩溃可能漏显，系统实际显示与用户阅读均无法通过申领结果确认。

## 页面状态与持久化缓存规范

- **权威源与加载原则**：服务器是所有远程业务数据与权限的唯一权威源。回到页面或切换左侧/设置侧边栏时，有有效缓存先立即显示真实内容，不闪骨架屏也不只渲染空壳；仅当无任何可用缓存时才展示骨架屏；超期后在后台静默向服务端校准，服务端与本地不一致时以服务端为准。
- **三类时钟分离**：每个持久化查询必须明确区分 `staleTimeMs`（新鲜期）、`gcTimeMs`（内存保留期）与 `diskTtlMs`（磁盘保留期）。绝不把 `gcTime` 当作磁盘有效期，也不使用 `initialDataUpdatedAt: 0` 掩盖实际落盘时间。
- **作用域隔离与迟到写回拦截**：所有持久化缓存键必须显式包含 `serverOrigin::accountEmail::dataSource`（按服务端、登录身份与数据模式隔离）。有效会话恢复时保留当前账号的既有缓存；退出登录、401 失权或切换账号时递增 `sessionGeneration` 并丢弃在途迟到响应，严禁将上一账号数据写回缓存或提前渲染。
- **默认禁止落盘与正式记录隔离**：默认所有新查询禁止落盘，确需持久化的查询必须登记在 `app/frontend/src/lib/query-client.ts` 的 `PERSISTENT_CACHE_POLICIES` 中并经 `Zod` / 结构校验恢复（旧版本或损坏快照自动安全丢弃）。密钥、令牌、密码及隐私正文严禁落盘。CRM（`fcj-crm:*`）、本地草稿（`fcj-mail-drafts:*`）及账号偏好（`fcj-account-profile:*`）属于本地正式记录，与可丢弃缓存严格分离，不随 `clearSessionQueryCache()` 误删。

| 策略 ID | 所有者 | 存储与作用域 | 允许落盘字段 | 新鲜期 / 内存保留 / 磁盘 TTL | 失效与清理条件 |
| --- | --- | --- | --- | --- | --- |
| `integrationStatuses` | 集成连接与生命周期 | `localStorage`（`server::email::mode`） | `lifecycle`、`zernio`、`gmail`、`frankfurter` 非敏感状态摘要 | `5m` / `15m` / `30m` | 登出、401、切换账号、集成配置保存/启停 |
| `socialInboxConfig` | 社媒渠道设置 | `localStorage`（`server::email::mode`） | `configured`、`serviceEnabled`、`accountsUnavailable`、`revision`、`accounts`、`selectedAccountIds`、`channelSettings` | `1m` / `15m` / `30m` | 登出、401、切换账号、渠道开关/账号保存 |
| `mailConnection` | 邮箱连接设置 | `localStorage`（`server::email::mode`） | `callbackUrl`、`configured`、`managed`、`trackingAvailable` | `1m` / `15m` / `30m` | 登出、401、切换账号、Gmail 配置变更 |
| `mailAccounts` | 邮件工作区 / 邮箱设置 / 通知设置 | `localStorage`（`server::email::mode`） | `id`、`email`、`provider`、`canWrite`、`canTrack`、`aliases`、`senderName`、`signature`、`authStatus`、`reauthReason` | `1m` / `15m` / `30m` | 登出、401、切换账号、授权回调/断连；目录 schema v2 防止旧快照复用 |
| `mailSentReceipts` | 发件确认日志 | localStorage | `requestKey`、`accountId`、`timestamp`、`subject`、`recipient`、`jobId`、`threadId`；包括标题和收件人，不存正文/附件 | 0 / 15m / 7d，最多 200 条 | 登出、失权、解绑、正式发送记录到达 |
| `mailLists` | 邮件列表 | IndexedDB v2 | 邮件摘要和分页游标 | 3m / 10m / 12h，最多 40 项 | 邮箱与会话切换；发件、归档、已读等相关变更 |
| `mailThreads` | 线程快照 | IndexedDB v2 | 线程摘要、分页游标；正文裁剪为空并标记缺失 | 1m / 15m / 24h，最多 200 项 | 邮箱与会话切换；邮件相关变更 |

Gmail History 游标与本地内容修订号是不同概念：上游观测目标不能推进已处理游标；本地内容有实际提交后推进 `dataRevision`，客户端按当前活跃查询精确刷新。服务器端 Redis 缓存失效与 PostgreSQL 修订号协调；Redis 不可用时回源。详见 [Gmail 邮箱运行说明](gmail-mail.md)。
