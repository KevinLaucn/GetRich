# 项目架构与目录约定

## 当前状态

前端是 React + Vite 的中文运营工作台，使用官方 ReUI app-shell-31 和 shadcn/Base UI。默认业务页面和助手是本地演示。存在独立的 Nylas 回环预览以及 [PostgreSQL 初始化库](postgresql.md)，但 CRM 和其他业务页面还未接入该库。

## 目录

```text
搞钱办/
├── frontend/                     前端应用和独立配置
│   ├── index.html
│   ├── components.json           shadcn/ReUI registry 配置
│   ├── .env.local                本机授权，已忽略
│   ├── vite.config.js
│   └── src/
│       ├── main.jsx              仅挂载应用和全局样式
│       ├── app/                  应用组合、Provider、应用级状态
│       ├── config/               导航、页面 TAB 与公共配置
│       ├── pages/                dashboard/orders/quotes/inventory/
│       │                         contacts/mail/chat/traffic/settings
│       ├── features/             assistant/mail/chat/records/search
│       ├── components/
│       │   ├── ui/               shadcn 官方基础组件
│       │   ├── blocks/           ReUI 官方骨架与插槽适配
│       │   ├── common/           多个业务复用的组件
│       │   └── charts/           共用图表组件
│       ├── hooks/                跨功能通用 Hook
│       ├── lib/                  无界面的公共工具
│       ├── services/             数据访问入口；当前是 mock 适配
│       ├── assets/fonts/         鸿蒙字体及许可证
│       └── styles/
│           ├── theme.css         颜色、字体、字号、圆角的唯一编辑入口
│           ├── index.css         CSS 导入与框架基础规则
│           ├── business.css      跨业务的内容布局
│           ├── records.css       记录列表交互样式
│           └── integration.css   内容与官方骨架的插槽衔接
├── backend/                      迁移和后端模块，详见 backend/README.md
├── contracts/                    未来的接口契约
├── docs/                         架构、开发和主题说明
├── scripts/                      校验和本机预览脚本
├── notices/                      第三方许可证
├── dist/                         构建产物，继续供既有后台预览读取
├── preview.mjs                   已安装后台服务的兼容入口
├── package.json                  npm workspace 和统一命令
└── package-lock.json             唯一依赖锁文件
```

`.preview/` 是原有本机预览日志、导出及历史备份，已忽略，不属于代码目录，也不被构建引用。不要把新源码或功能放进去。

## 分层规则

- `app` 负责组装页面、骨架和 Provider，不承载每个页面的完整实现。
- `pages` 是页面入口，组合功能组件；页面专用的小组件放在该页面的 `components/`。
- `features` 保存业务交互、业务 Hook 和局部样式；功能之间共享的内容提升到 `components/common`、`hooks` 或 `lib`。
- `components/ui` 不放业务请求或业务数据。保留官方组件 API；骨架只做必要的中文配置、事件和内容插槽接入。
- `config/navigation.jsx` 是导航和页面 TAB 的唯一配置，侧栏和应用共同使用。
- 页面和功能通过 `services` 获取业务数据，不直接绑定 mock 文件路径。邮件种子数据暂存于邮件功能内部。
- 颜色和字体值只在 `styles/theme.css` 编辑。功能 CSS 可以定义局部布局变量、引用主题变量，不能另建一套配色。
- 前端源码不引用后端源码；共享的接口格式将来放 `contracts`。后端的 `core` 不导入具体业务模块。

## 当前运行流程

```mermaid
flowchart LR
  Entry[main.jsx] --> Providers[app / Provider]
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

1. 在 `contracts` 约定接口、分页、错误、认证和字段含义。
2. 后端实现 `modules → 业务服务 → 持久化或 integrations`；配置从后端环境读取。
3. 前端在 `services` 新建真实接口适配器，替换当前 mock 入口，页面和基础组件不直接调用平台 API。
4. 页面和功能显式处理加载、空结果、错误和权限；完成接口验证后才移除对应演示数据。

目前不指定后端语言、框架、数据库或部署服务，避免在尚无需求时绑定技术栈。

## 系统设置与外部服务

- “安全”显示登录信息与当前会话退出，保留密码修改、两步验证和其他设备管理的界面，未接入时不执行这些操作。邮件未读数和会话未读圆点默认显示，可在「通知」关闭；邮箱偏好按稳定账号 ID 单独保存，只影响未读数字，不改变邮件的未读状态或列表；免打扰仍按设备时间临时隐藏提示，不改变未读状态；桌面通知在 HTTPS 或浏览器信任的本机地址上，由用户打开开关时请求浏览器授权；保存设备内偏好，测试通知走原生 API 并遵守免打扰。不含新消息事件订阅、关闭页面后的 Web Push 或邮件摘要。

- `frontend/src/pages/settings/SettingsPage.jsx` 负责双栏骨架和设置导航。分组、条目、搜索关键字及子路由统一由 `settings-sections.js` 定义。每项使用 `/settings/<id>`，地址决定选中项，支持直达、刷新和浏览器前进/后退。`/settings` 保留桌面默认内容，窄屏显示设置目录；子路由在窄屏直接打开详情。
- 账号页在 `sections/AccountSettings.jsx`。登录邮箱只读，退出复用现有会话；全名停止输入后自动保存，失焦时立即写入；头像、时区、字体和着陆页变更时保存。偏好按账号保存在当前浏览器，不参与登录或邮件身份。邮箱所有权未经服务端确认时，账号页只显示登录邮箱图标。时区目前是个人资料字段，不改变邮件与聊天的现有日期口径。着陆页只影响无指定页面的打开或登录，直达链接优先。主题沿用浏览器的主题偏好。
- 字体、光暗模式与掌柜助手入口集中在「账号 → 个人资料偏好」 (`sections/AccountSettings.jsx`)；不设独立外观页，也不展示主题色样板。邮件设置是邮箱账号和邮件偏好的唯一设置入口；邮件和网站消息共用的业务标签归「工作区 → 标签」。「应用」只收录已有的业务模块设置，目前为邮件、网站消息；日历、任务、库存等实际有设置需求时再加入。没有内容的分类暂不实现设置操作。
- 集成目录使用 `sections/ConnectionsSettings.jsx` 与从 ReUI Settings 13 吸收的 `features/integrations/IntegrationCard.jsx`，采用与邮件详情相同的阅读宽度。目录与分类读取 `frontend/src/services/integrations/index.js`；分类保留在查询参数中，物流入口可直达相应分类。「应用 → 邮件」独立保留邮件功能偏好；邮箱服务连接只放在集成目录。卡片连接入口共用来自 ReUI Sheet 23 的配置向导，使用与邮件回复同宽的居中弹窗，视图在 `features/integrations`，按厂商区分字段；本地字段检查不代表厂商通过，业务开关不可用。实际对接按提供方落在 [后端连接器目录](../backend/src/integrations/README.md)，不把厂商接口或凭据写进设置页。

服务目录和表单共用 `config/integrations/providers/<id>.js` 中的描述，后端启用时按相同 ID 建连接器。文件职责和操作边界见 [外部集成接入约定](../contracts/integrations.md)。
