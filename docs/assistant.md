# 掌柜助手：模板吸收与模拟流式交互

## 来源与保留范围

参考用户提供的 Robot Fleet v1.0.0 完整模板：`beacon-panel`、`beacon-thread`、`composer`、`thread-parts`、`beacon-start`、`beacon-feed` 和右侧抽屉。移植了对话/建议双视图、页面独立会话、36px 标题条、空态双气泡、连线消息、平面回复卡片、附件胶囊和距窗口 12px 的抽屉。

继续使用当前 React/Vite 项目、鸿蒙字体、Lucide 图标、中文业务和规范目录。没有引入 Next.js、机器人样例业务、第三方头像或真实平台连接。模板许可见 [ReUI 模板许可证](notices/REUI-TEMPLATE-LICENSE.md)。

原模板在展示处理步骤后一次插入整条回答，并不是 token 流。本项目在保留其视觉结构的基础上，通过本地异步生成器补上逐段输出、取消和重试。

## 分层

- `app/frontend/src/services/assistant-demo.js`：无 UI 的演示数据适配，输出 `step → start → delta → result`。未来真实 AI/SSE/WebSocket 只替换这一层。
- `app/frontend/src/features/assistant/useWorkbenchAssistant.js`：每页的对话、输入草稿、附件、建议视图和独立 AbortController。切页不会把结果写到另一页，清空或卸载会取消对应请求。
- `app/frontend/src/features/assistant/components/`：组合模板视觉和现有 MessageScroller、Message、Bubble、Trace 与 ReUI Badge。

## 当前行为

参考 [Golf Robot Fleet](https://reui.io/template/golf-robot-fleet) 的 Beacon 入口，以及 ReUI [Corner Chat Popup](https://reui.io/preview/base/ai-chat-13)。右下角按钮默认收起，通过现有 Base UI Dialog 打开非模态对话，不使用遮罩、不占业务内容宽度，也不自动移动或恢复焦点。未复制模板里的自动聚焦、独立动效或模拟业务数据。

入口按 Beacon 的横条布局展示：左侧使用搞钱办现有 Logo，中间放名称和说明，右侧放展开箭头。入口与对话窗使用同一个响应式宽度，窄屏保留两边留白。对话窗上沿贴近视口顶部，仅有站内通知时向下让出顶部空间。

邮件及网站消息的宽屏右栏独立显示联系人资料，窄屏使用已有 Sheet。联系人与招财 AI 不再共享页签。站内 Sonner 通知在助手入口上方排列；弹窗打开后改在弹窗上方排列，系统通知行为不变。角落尺寸及通知间距由现有主题入口统一定义。

1. 发送问题后，展示三个本地数据处理步骤，随后每次追加一小段文字。
2. 输出中可以继续编辑下一条问题；发送按钮变为“停止生成”，不会重复提交。停止保留已有文字，可重试。
3. 完成后才出现可跳转的中文业务记录卡和复制按钮；可展开处理记录。
4. 每个页面有自己的对话和草稿；收起弹窗或改变窗口尺寸不会丢失。刷新页面会重置演示会话。
5. 附件只记录文件名与大小，不读取或上传内容；支持移除，最多 5 个，单个不超过 10 MB。
6. 麦克风按钮明确标为“模拟语音输入”，逐步填入本页示例问题；不申请麦克风权限，也不调用浏览器语音服务。手动编辑、收起或切页会终止模拟听写。
7. Enter 发送、Shift+Enter 换行；中文输入法组词时的 Enter 不发送。
8. “稍后处理”只隐藏当前会话中的建议，不修改业务数据或创建外部待办；“查看记录”打开现有页面。

## 验证

`npm test` 覆盖分段序列、取消与计时器清理、故障重试、页面语义优先级和附件模式。输入“模拟失败”可以触发一次本地错误，再点击“重试回答”恢复；此过程没有网络请求。

已通过浏览器验证：逐段增长、停止与重试、输出中切页并发、草稿及附件保留、文件移除、模拟听写中断、关闭重开、清空后不回流、处理记录、建议隐藏、移动端联系人抽屉、深浅主题颜色与通知错位。验证过程未发现浏览器错误，也未产生数据写入请求。

使用 `node scripts/browser/focus-audit.mjs --assistant-layout-only` 验证悬浮对话、通知避让、联系人栏及键盘行为。
