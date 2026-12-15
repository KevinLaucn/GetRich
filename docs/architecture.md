# 项目架构与目录约定

## 当前状态

前端是 React + Vite 的中文运营工作台，使用官方 ReUI app-shell-31 和 shadcn/Base UI。助手和部分业务仍仅有演示适配；CRM 可保存浏览器资料。本机 Nylas 邮箱绑定、归档及账号邮件偏好使用 [PostgreSQL](postgresql.md)。

## 目录

```text
搞钱办/
├── app/
│   ├── frontend/                  React + TypeScript + ReUI
│   │   └── src/                   app、pages、features、components、services 等分层
│   ├── backend/
│   │   ├── crates/                getrich-core、getrich-db、getrich-integrations、getrich-server
│   │   ├── migrations/            原编号 SQL，内容与校验和不变
│   │   ├── tests/                 数据库回归与邮件对账测试入口
│   │   ├── config/                可提交的配套文件，无真实凭据
│   │   └── legacy-node/           兼容入口、迁移工具及回归仍使用的 Node 实现
│   │       ├── entries/           旧预览、Webhook、worker、pixel 等运行入口
│   │       └── src/               原 core、modules、integrations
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
└── Dockerfile / docker-compose.example.yml  根目录构建与编排示例
```

`.preview/` 是原有本机预览日志、导出及历史备份，已忽略，不属于代码目录，也不被构建引用。不要把新源码或功能放进去。

## 分层规则

- `app` 负责组装页面、骨架和 Provider，不承载每个页面的完整实现。
- `pages` 是页面入口，组合功能组件；页面专用的小组件放在该页面的 `components/`。
- `features` 保存业务交互、业务 Hook 和局部样式；功能之间共享的内容提升到 `components/common`、`hooks` 或 `lib`。
- `components/ui` 不放业务请求或业务数据。保留官方组件 API；骨架只做必要的中文配置、事件和内容插槽接入。
- `config/navigation.jsx` 是导航和页面 TAB 的唯一配置，侧栏和应用共同使用。
- 页面和功能通过 `services` 获取业务数据，不直接绑定 mock 文件路径。邮件种子数据暂存于邮件功能内部。
- 网站消息的样例、旧会话状态兼容和浏览器持久化由 `services/chat-example-store.js` 负责，真实模式不读取样例消息或访客状态。
- 颜色和字体值只在 `styles/theme.css` 编辑。功能 CSS 可以定义局部布局变量、引用主题变量，不能另建一套配色。
- 前端源码不引用后端源码；运行时请求使用 OpenAPI 生成的 SDK，经共享 HTTP 层调用。旧 `app/contracts/http` 仅作兼容检查；后端 `getrich-core` 不导入具体业务模块。

- CRM 的业务表单、表格字段、筛选规则及浏览器存储统一在 `app/frontend/src/features/crm/`。联系人页和设置页组合这些能力；`CrmDirectoryGrid` 从业务插槽接收数据、筛选与操作，不直接读取 CRM 状态。产品组件按实际职责命名；Registry 编号只记录来源，不作为业务组件名或目录名。
- `app/frontend/src/components/editor/` 保持通用。邮件表格排版、引用专用处理和追踪像素规则由 `features/mail/` 提供；通用编辑器和聊天不加载它们。保留已有 Lexical 草稿的节点类型 `mail-image`。


## 当前运行流程

```mermaid
flowchart LR
  Entry[main.tsx] --> Providers[app / Provider]
  Providers --> App[App / 导航和状态]
  Config[config / 导航与 TAB] --> App
  App --> Shell[ReUI 官方骨架]
  Shell --> Pages[pages / 中文页面]
  Pages --> Features[features / 业务功能]
  Features --> UI[components / 公共组件]
  Pages --> Services[services / 数据入口]
  Features --> Services
  Services --> Mock[本地演示数据]
  Theme[styles/theme.css] --> Shell
  Theme --> UI
```

## 后续接后端的流程

1. 在 [共享契约目录](contracts/README.md) 登记请求与响应，用统一客户端并补兼容性测试。
2. 后端实现 `modules → 业务服务 → 持久化或 integrations`；配置从后端环境读取。
3. 前端在 `services` 新建真实接口适配器，替换当前 mock 入口，页面和基础组件不直接调用平台 API。
4. 页面和功能显式处理加载、空结果、错误和权限；完成接口验证后才移除对应演示数据。

生产使用 Rust/Axum 与 PostgreSQL；原 Node 服务仅用于对照和旧本地预览。

## 系统设置与外部服务

- “安全”显示登录信息与当前会话退出，保留密码修改、两步验证和其他设备管理的界面，未接入时不执行这些操作。邮件未读数和会话未读圆点默认显示，可在「通知」关闭；邮箱偏好按稳定账号 ID 单独保存，只影响未读数字，不改变邮件的未读状态或列表；免打扰仍按设备时间临时隐藏提示，不改变未读状态；桌面通知在 HTTPS 或浏览器信任的本机地址上，由用户打开开关时请求浏览器授权；保存设备内偏好，测试通知走原生 API 并遵守免打扰。已配置 Web Push 的本机服务支持站内与系统通知的互斥投递，详见 [邮件 Web Push](mail-web-push.md)。账号邮件偏好读取服务器；设备实际授权和演示偏好仍留在浏览器。

- `app/frontend/src/pages/settings/SettingsPage.jsx` 负责双栏骨架和设置导航。分组、条目、搜索关键字及子路由统一由 `settings-sections.js` 定义。每项使用 `/app/settings/<id>`，地址决定选中项，支持直达、刷新和浏览器前进/后退。`/app/settings` 保留桌面默认内容，窄屏显示设置目录；子路由在窄屏直接打开详情。
- 账号页在 `sections/AccountSettings.jsx`。登录邮箱只读，退出复用现有会话；全名停止输入后自动保存，失焦时立即写入；头像、时区、字体和着陆页变更时保存。偏好按账号保存在当前浏览器，不参与登录或邮件身份。邮箱所有权未经服务端确认时，账号页只显示登录邮箱图标。时区目前是个人资料字段，不改变邮件与聊天的现有日期口径。着陆页只影响无指定页面的打开或登录，直达链接优先。主题沿用浏览器的主题偏好。
- 字体、光暗模式与掌柜助手入口集中在「账号 → 个人资料偏好」 (`sections/AccountSettings.jsx`)；不设独立外观页，也不展示主题色样板。邮件设置是邮箱账号和邮件偏好的唯一设置入口；邮件和网站消息共用的业务标签归「工作区 → 标签」。「应用」只收录已有的业务模块设置，目前为邮件、渠道；日历、任务、库存等实际有设置需求时再加入。没有内容的分类暂不实现设置操作。
- 集成目录读取 `app/frontend/src/config/integrations/index.js`，分类保留在查询参数中。静态卡片不收凭据；真实配置复用现有 Dialog/Frame。连接结果由 `services/integrations/connection-state.js` 按会话共享。Frankfurter 支持配置、只读探测和启停，目前没有定时同步。生产管理员可用 `GETRICH_FRANKFURTER_ENABLED=1` 开放账户配置；其余 `GETRICH_FRANKFURTER_*` 提供未保存账户的初始值，数据库中已保存的设置优先；Zernio 只开放本机管理员检测，外部授权和管理在服务商端。Nylas 只在「应用 → 邮件」授权管理。

前端目录、连接状态和真实操作分别维护，不再为目录卡片提供空表单。后端厂商客户端与业务持久化分开，见 [外部集成接入约定](contracts/integrations.md)。本机预览的账号路由不是生产认证入口。

## Rust Workspace 与契约生成链路

- 服务端采用 Rust + Axum + PostgreSQL（`app/backend/crates/`）：
  - `app/backend/crates/getrich-core`：纯业务规则、稳定 ID（HMAC-SHA256）、AES-256-GCM 加解密、scrypt 校验、路由规范与请求/响应 DTO（不含数据库连接、密钥或桌面 UI）。
  - `app/backend/crates/getrich-db`：PostgreSQL 存储和四个隔离的最小权限角色。迁移沿用已有 SQL 与账本，首次建表和升级都由镜像中的一次性初始化任务处理。
  - `app/backend/crates/getrich-integrations`：Nylas v3、Frankfurter、Zernio、Web Push（VAPID）外部适配器。
  - `app/backend/crates/getrich-server`：Axum HTTP 服务端（`getrich-app`），独立的签名 webhook、像素路由和 Tokio 同步任务。各模块继续使用不同数据库角色；部署共用镜像和进程不等于授予共享权限。镜像内一次性数据库入口为 `getrich-bootstrap`，OpenAPI 生成入口为 `getrich-openapi`。
- **生产部署边界**：长期只运行应用与 PostgreSQL；Compose 只管基础设施和启动依赖，宿主机现有反代负责域名和 TLS，数据库不对公网开放。生产业务配置由应用环境配置和数据库管理。见[生产部署](production-https.md)。
- 单一契约链路：`utoipa-axum`（`OpenApiRouter` 同一次注册运行路由与 OpenAPI）→ `app/contracts/openapi.json` → `@hey-api/openapi-ts` → `app/frontend/src/generated/api/`（禁止手改生成目录）。
- 桌面端隔离边界：未来 Tauri / SQLite 桌面端只复用纯规则或客户端接口，不直连 PostgreSQL，也不持有服务端主密钥或第三方 API 密钥。
