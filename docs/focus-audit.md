# 工作台焦点审查与回归

> 历史界面审查记录，仅反映当次验收样本；现行规则见 [UI 规范](ui.md) 与 [开发回归](development.md)。旧源码行号不代表现版本。

## 发现与修复（按影响排序）

| 复现 | 修复前的落点或代码路径 | 修复后 |
| --- | --- | --- |
| 在聊天、设置等页签里点非交互内容或按 Tab | 邮件此前单独取消了面板焦点；其他页签仍由 Base UI 生成 `role=tabpanel tabindex=0`，聊天编辑区甚至有两层。浏览器实测两层均为 0。 | 共用 [TabsContent](../app/frontend/src/components/ui/tabs.jsx#L58) 不再给内容容器制造额外焦点；键盘仍可进入里面真实的按钮、表单和编辑器。 |
| 打开邮件，按 R，再用 Esc 或 × 关闭，立刻再按 R；右键邮件后按 ↓ | 焦点可以自然落回 `BODY`，不能因此失去线程快捷键。右键后未主动聚焦菜单，原先 ↓ 被邮件行拿走。还有窗口级监听只看元素是否存在，把退出动画中的弹层也算作打开。 | [邮件键盘入口](../app/frontend/src/features/mail/useMailNavigationKeys.ts#L11) 按当前列表／线程决定作用范围；[共用焦点入口](../app/frontend/src/lib/focus/modalTabEntry.ts#L3) 只判断打开的弹层，用户主动按 ↑／↓ 才从外面进入菜单，主动按 Tab 才进入未聚焦的弹窗。 |
| 客户表格打开「每页条数」再按 Esc | 实测 Select 从选项自动回到「每页条数」按钮。筛选值编辑器另有 `autoFocus`，高级筛选／列取消固定还存在数据更新后恢复焦点的路径。 | [Select](../app/frontend/src/components/ui/select.jsx#L77)、[Combobox](../app/frontend/src/components/ui/combobox.jsx#L104) 使用 Base UI 的焦点选项；[筛选值](../app/frontend/src/components/reui/filters/filters-chip.jsx#L309)、[高级筛选](../app/frontend/src/components/reui/filters/filters-advanced.jsx#L1359)、[列取消固定](../app/frontend/src/components/reui/data-grid/data-grid-column-header.jsx#L369) 不再主动抢焦点。关闭 Select 后，选项退出时焦点自然落回页面，不补到触发按钮。 |
| 富文本浮动工具关闭、编辑链接后，或打开直接使用原语的弹出面板 | 代码中富文本会调用 `editor.focus()`；更新 Lexical 选区也可能带动 DOM 焦点。邮件防护提示和 Cascader 弹出原语没有统一的关闭策略。 | [富文本](../app/frontend/src/components/editor/RichTextFormatting.tsx#L255) 保留选区逻辑，不把焦点从用户当前控件拉回编辑器；[邮件提示](../app/frontend/src/features/mail/MailMessageMeta.tsx#L116) 和 [Cascader](../app/frontend/src/components/reui/cascader/cascader.jsx#L2272) 用 Base UI 支持的开关，关闭时不回送焦点。 |

## 保留的焦点行为

- 点真正的按钮、编辑器或链接，用户按 Tab／Shift+Tab、箭头、J／K 时，仍可移动焦点，并保留控件的键盘提示。没有加全局 `outline:none` 或通用 `blur()`。
- Base UI Select 在用户主动打开控件后，仍由库把键盘定位到选项；这是 Select 自己的选项导航，不是页面或弹窗抢焦点。当前公开 API 可关闭关掉后的恢复，未替换或修改依赖来拦截库内部入场行为。数据表明确发起的单元格编辑仍允许把焦点放到编辑输入框。
- 对 `data-open` 已移除但仍在播放退场动画的控件，以最终 `activeElement` 判断是否发生恢复；不能只看关闭的一帧。

## 验收

- Chrome 抽查首页、询价、邮箱、聊天、联系人、设置直接进入都停留在 `BODY`，不自动把焦点放进内容区域。
- 浏览器实测邮件列表 J、右键菜单的箭头和 Esc、写信／回复／转发、两种关闭回复后再按 R、搜索、客户筛选 Popover、新建联系人、Select、聊天切到私人便签和中文组合键不误提交；弹窗手动 Tab／Shift+Tab，嵌套定时发送的 Esc 只关闭一层；窄屏设置及导航 Sheet。
- 浏览器测试用合成账号与模拟业务数据，拦截应用 API，不发送邮件。用 Chrome 的 IME 组合事件核对行为；未在 Windows 原生输入法、Safari 或屏幕阅读器上验收。第三方组件未接入的示例和数据表低频编辑分支做了源码检查，未逐套交互实测。

复跑：项目根目录运行 `node scripts/browser/focus-audit.mjs`（本机需安装 Chrome，Linux 可用 `CHROME_BINARY` 指定），默认只连 4178。设置 `GETRICH_FOCUS_THEME=dark` 可跑深色。脚本会输出各阶段的 `document.activeElement`，并清理临时浏览器资料。
