# 搞钱办 · 全域运营工作台

React + Vite 中文可交互界面原型。应用骨架使用官方 ReUI `@reui/app-shell-31`：悬浮胶囊导航、SVG 文件夹页签、彩色渐变背景、账户菜单和主题切换；内容区接入原有中文业务页面和本地掌柜助手。业务数据均为演示。原有内容样式的许可见 notices/。

## ReUI 组件

组件源码位于 `frontend/src/components/blocks/app-shell-31/`，基础组件位于 `frontend/src/components/ui/`。`frontend/components.json` 使用已验证的 `registry.collectui.pro` 授权 registry。授权 key 放在 `frontend/.env.local`，该文件已被 `.gitignore` 忽略，不要提交或共享。

导航、渐变背景、页签、菜单、内容卡片和右侧面板沿用官方骨架，仅增加中文业务数据、事件和内容插槽。右侧助手使用官方 `AssistantPanel`、shadcn 消息与输入组件；手机端使用 `Sheet`。本次页面会话内，收起或切换模块不会清空助手对话；刷新页面会重置演示对话。搜索与详情弹窗使用 shadcn `Dialog`。

顶部文件夹 TAB 直接显示当前模块的中文业务页签（如「全部订单／生产队列／发货队列」），不再保留额外一层切换条。沿用官方 SVG 曲线和单个页签宽度，两页签模块只缩短轨道。

安装其他组件：在 `frontend/` 运行 `npx shadcn@latest add @reui/<组件名>`。应用组合在 `frontend/src/app/App.jsx`，业务页面在 `pages/`，独立功能在 `features/`。

## 目录与架构

- `frontend/`：前端应用，按应用、页面、功能、组件、服务、资源和样式分层。
- `backend/`：后端结构预留，尚未开发，也未选择框架或数据库。
- `contracts/`：未来的前后端接口契约。
- `docs/`：架构和开发说明；`scripts/`：校验与预览运维脚本。

详细目录和数据流程见 [架构说明](docs/architecture.md)，新功能放置及命令见 [开发说明](docs/development.md)。做界面先读 [UI 开发规范](UI.md)；Codex 技能见 [项目技能入口](.agents/README.md)。统一使用 npm workspaces 和根目录一份依赖锁文件。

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

访问 http://127.0.0.1:4178/。开发服务器默认仅监听本机；静态预览保留下面记录的已授权局域网限制。开发服务器和预览服务器不能同时占用 4178。`.preview/` 中的历史离线导出不会随当前源码自动更新。

## 预览范围

- 经营总览：7 / 28 天切换、按日期选图、订单履约、访客统计。
- 订单、询价、库存、联系人：状态筛选、搜索、详情。
- 邮件与网站消息：文件夹、正文和模拟草稿／回复。不会发送邮件或联系任何访客。
- 掌柜助手：按页面独立的模拟流式问答、停止/重试、附件、模拟听写和建议；不调用外部 AI。详见 [助手说明](docs/assistant.md)。
- 状态、列表、趋势均是模拟数据；没有连接 Ops、Directus、Etsy、Amazon、Nylas 或真实数据库。

入口 `frontend/src/main.jsx` 只负责挂载；全局颜色和字体统一在 `frontend/src/styles/theme.css`。当前业务数据入口是 `frontend/src/services/commerce.js`，仍使用本地演示数据。构建结果保留在根目录 `dist/`，已有后台预览路径不变。

## Mac mini 后台服务

已经安装为当前用户的 LaunchAgent。用户登录后自动启动，进程退出会自动重新拉起；不用保持终端开启。公网不开放；局域网按下方限制。

更新界面后：`npm run build`。后台会继续使用同目录的新版静态产物。手动管理：

```sh
# 重启
launchctl kickstart -k "gui/$(id -u)/local.facai-zongju.preview"
# 暂停当前会话的服务
launchctl bootout "gui/$(id -u)/local.facai-zongju.preview"
# 重新加载
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.facai-zongju.preview.plist"
```

### 局域网预览

用户授权后，当前服务也在 http://192.168.1.12:4178/ 提供模拟数据预览，仅当 Mac 的 en1 仍使用该地址和相同网段时启用。不开放公网，不与现有 Ops 共用服务。不要在这个未登录保护的预览中接真实数据。

## 全局设计变量

唯一入口：[frontend/src/styles/theme.css](frontend/src/styles/theme.css)。官方 shadcn 主题、ReUI 玻璃和菜单、业务状态色及鸿蒙字体都由这一个文件管理；保留原有视觉数值，浅色与深色在同一文件中定义。详见 [主题说明](docs/theme.md)。

- 颜色：`--palette-*` 为基础色；组件使用 `--color-*` 语义变量。浅色和深色换变量，不为每个页面另写配色。
- 文字：鸿蒙字体；辅助 12 px、控件 13 px、正文 14 px，标题 16／18／20／23 px。邮件列表的发件人、主题和预览用正文 14 px，时间和日期分组用辅助 12 px。
- 圆角：小控件 8 px、按钮 10 px、输入框 12 px、卡片 16 px、悬浮行 18 px、内容面板接缝 22 px、外框 26 px。改内容面板圆角时，需一并核对顶部页签 SVG 的曲线。
- 修改后运行 `npm run check` 检查变量入口、依赖方向和文件引用，再构建并检查浏览器中的浅色和深色。
