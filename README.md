# 搞钱办 · 全域运营工作台

React + Vite 中文运营工作台。应用骨架使用官方 ReUI `@reui/app-shell-31`。目前并存本地演示、浏览器保存的数据和本机真实邮箱；右侧掌柜助手尚未连接外部 AI。第三方许可证及署名见 [docs/notices/](docs/notices/)。

## ReUI 组件

组件源码位于 `app/frontend/src/components/blocks/app-shell-31/`，基础组件位于 `app/frontend/src/components/ui/`。`app/frontend/components.json` 使用已验证的 `registry.collectui.pro` 授权 registry。授权 key 放在 `app/frontend/.env.local`，该文件已被 `.gitignore` 忽略，不要提交或共享。

导航、渐变背景、页签、菜单、内容卡片和右侧面板沿用官方骨架，仅增加中文业务数据、事件和内容插槽。宽屏的邮件和网站消息右侧保留联系人栏，窄屏从联系人按钮打开 `Sheet`。招财 AI 从右下角打开非模态 Dialog，与通知错开。本次页面会话内，收起或切换模块不会清空助手对话；刷新页面会重置演示对话。搜索与详情弹窗使用 shadcn `Dialog`。

顶部文件夹 TAB 直接显示当前模块的视图，例如邮件文件夹和网站消息渠道，沿用官方 SVG 曲线。

安装其他组件：在 `app/frontend/` 运行 `npx shadcn@latest add @reui/<组件名>`。应用组合在 `app/frontend/src/app/App.tsx`，业务页面在 `pages/`，独立功能在 `features/`。

## 目录与架构

- `app/frontend/`：前端应用，按应用、页面、功能、组件、服务、资源和样式分层。
- `app/backend/`：四个 Rust crate、PostgreSQL 迁移和数据库回归测试；`legacy-node/` 保留兼容入口、迁移工具及回归仍使用的 Node 实现。
- `app/contracts/`：前后端共用的 API 契约和校验。
- `docs/`：架构和开发说明；`scripts/`：校验与预览运维脚本。

详细目录和数据流程见 [架构说明](docs/architecture.md)，新功能放置及命令见 [开发说明](docs/development.md)。做界面先读 [UI 开发规范](docs/ui.md)；Codex 技能见 [项目技能入口](.agents/README.md)。统一使用 npm workspaces 和根目录一份依赖锁文件。

## 本机启动

需要 Node.js 24。在项目目录运行：

```sh
npm ci
npm run dev
# 或用构建产物：
npm run build
npm run check
node preview.mjs
```

静态预览与下方 Docker 开发入口不能同时占用 4178；Mac mini 平时直接使用 Docker 开发入口。`.preview/` 中的历史离线导出不会随当前源码自动更新。

## 预览范围

- 运营总览：四项指标、销售与订单图表、待办和业务快照；支持模拟预览与自定义布局。
- 询价和客户：筛选、搜索、详情；客户可保存在当前浏览器。
- 邮件：演示模式不发信；本机 Docker 在已连接 Nylas 且显式启用写操作时，才支持真实发信等写入。网站消息暂为演示，不联系访客。
- 掌柜助手：按页面独立的模拟流式问答、停止/重试、附件、模拟听写和建议；不调用外部 AI。详见 [助手说明](docs/assistant.md)。
- 本机开发账号接口不是生产认证入口，开发模式不应向公网开放。

入口 `app/frontend/src/main.tsx` 只负责挂载；全局颜色和字体统一在 `app/frontend/src/styles/theme.css`。业务数据按模块由 `app/frontend/src/services/` 提供。构建结果保留在根目录 `dist/`，已有后台预览路径不变。

## Mac mini 本机开发

当前 Docker 开发预览使用 [http://localhost:4178/](http://localhost:4178/)，支持热更新并与本机 Nylas API 共用端口。旧静态 LaunchAgent 已停用。Windows 若使用 PuTTY 隧道，本地端口和 Mac 目标端口均设为 4178。不要把开发端口绑定到所有地址或开放公网。

- 生产部署：在 `/opt/GetRich/` 放编排与按服务拆分的私有环境文件，只长期运行应用与 PostgreSQL。[启动、HTTPS 与数据备份](docs/production-https.md)
- 本机开发说明：[开发与验证](docs/development.md)
- 邮箱、回调与 Docker 配置：[Nylas 本机 Docker 部署](docs/nylas-docker.md)

## 全局设计变量

唯一入口：[app/frontend/src/styles/theme.css](app/frontend/src/styles/theme.css)。官方 shadcn 主题、ReUI 玻璃和菜单、业务状态色及鸿蒙字体都由这一个文件管理；保留原有视觉数值，浅色与深色在同一文件中定义。详见 [主题说明](docs/theme.md)。

- 颜色：`--palette-*` 为基础色；组件使用 `--color-*` 语义变量。浅色和深色换变量，不为每个页面另写配色。
- 文字：鸿蒙字体；辅助 12 px、控件 13 px、正文 14 px，标题 16／18／20／23 px。邮件列表的发件人、主题和预览用正文 14 px，时间和日期分组用辅助 12 px。
- 圆角：小控件 8 px、按钮 10 px、输入框 12 px、卡片 16 px、悬浮行 18 px、内容面板接缝 22 px、外框 26 px。改内容面板圆角时，需一并核对顶部页签 SVG 的曲线。
- 修改后运行 `npm run check` 检查变量入口、依赖方向和文件引用，再构建并检查浏览器中的浅色和深色。
