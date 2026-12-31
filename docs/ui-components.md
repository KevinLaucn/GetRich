# 工作台组件索引

按场景找到公共组件，读取源码中的导出和属性，再对照实际业务调用。视觉、交互与新增组件的规则见 [UI 开发规范](ui.md)。

| 场景 | 公共入口与主要用法 | 项目调用示例 |
| --- | --- | --- |
| 居中弹窗 | [Dialog](../app/frontend/src/components/ui/dialog.jsx) 管理开关，[WorkspaceDialogContent](../app/frontend/src/components/common/WorkspaceDialogContent.tsx) 提供共享内容布局和宽度。组合 `DialogHeader`、`DialogTitle`、`DialogFooter`。 | [待办编辑](../app/frontend/src/features/tasks/components/TaskEditor.tsx) 用 `width="wide"` 放置表单和底部操作。 |
| 确认与危险操作 | [AlertDialog](../app/frontend/src/components/ui/alert-dialog.jsx)，组合标题、说明和取消／确认操作。 | [邮件线程关系](../app/frontend/src/features/mail/MailConversationPopover.tsx) 在解除关联和拆分前确认。 |
| 侧滑面板 | [Sheet](../app/frontend/src/components/ui/sheet.jsx)，通过 `SheetContent` 提供面板内容。 | [首页布局编辑](../app/frontend/src/pages/dashboard/components/DashboardLayoutSheet.tsx) 在侧滑面板中编辑布局。 |
| 页面内页签与单选分段 | [WorkspaceTabs](../app/frontend/src/components/common/WorkspaceTabs.tsx) 组合 `WorkspaceTabList`、`WorkspaceTab`、`WorkspaceTabPanel`。单选筛选复用 [SegmentedControl](../app/frontend/src/components/common/SegmentedControl.tsx)。 | [物流报价](../app/frontend/src/features/tools/ShippingRatePage.tsx) 切换服务商，[工作区数据设置](../app/frontend/src/pages/settings/sections/DataSourceSettings.tsx) 切换数据来源。 |
| 纯日期输入 | [WorkspaceDatePicker](../app/frontend/src/components/common/WorkspaceDatePicker.tsx) 接收 `value` 和 `onValueChange`，值使用本地 `YYYY-MM-DD`。 | [待办编辑](../app/frontend/src/features/tasks/components/TaskEditor.tsx) 选择截止日期，[物流报价](../app/frontend/src/features/tools/ShippingRatePage.tsx) 选择发货日期。 |
| 日期和时刻 | 组合 [Calendar](../app/frontend/src/components/ui/calendar.jsx) 与 [TimePicker](../app/frontend/src/components/reui/time-picker.jsx)。 | [公共定时发送](../app/frontend/src/components/common/ScheduleSendDialog.tsx) 按工作台时区选择日期和时刻。 |
| 固定选项单选 | [Select](../app/frontend/src/components/ui/select.jsx) 组合 `SelectTrigger`、`SelectValue`、`SelectContent`、`SelectItem`。用 `items` 为 `SelectValue` 提供选项名称，用 `value` 和 `onValueChange` 接入业务状态。 | [桌面本地同步](../app/frontend/src/pages/settings/sections/DesktopSettings.tsx) 选择同步模式和历史范围。 |
| 可搜索的选择 | [Combobox](../app/frontend/src/components/ui/combobox.jsx)，国家或地区优先用 [CountryCombobox](../app/frontend/src/components/common/CountryCombobox.tsx)。 | [物流报价](../app/frontend/src/features/tools/ShippingRatePage.tsx) 搜索国家、州省及城市。 |
| 操作菜单 | 通过 [DropdownMenu](../app/frontend/src/components/ui/dropdown-menu.jsx) 或 [ContextMenu](../app/frontend/src/components/ui/context-menu.jsx) 提供触发语义，复用 [WorkspaceMenu](../app/frontend/src/components/common/WorkspaceMenu.tsx) 的内容和菜单项。 | [邮箱账号选择](../app/frontend/src/pages/settings/components/AccountChoice.tsx) 复用菜单浮层和账号选项。 |
| 表单与异步加载 | 从 [WorkspaceField](../app/frontend/src/components/common/WorkspaceField.tsx) 选用字段、搜索和文本域组件。加载中用 [Skeleton](../app/frontend/src/components/ui/skeleton.jsx) 占住对应位置。 | [设置页](../app/frontend/src/pages/settings/SettingsPage.tsx) 复用搜索输入，[待办编辑](../app/frontend/src/features/tasks/components/TaskEditor.tsx) 组合字段、单选和日期。 |
| 加载指示 | [Spinner 与 PageLoading](../app/frontend/src/components/ui/spinner.jsx)，统一灰色三点，整页用 PageLoading，局部用 Spinner；布局骨架保留 Skeleton。 | [页面切换](../app/frontend/src/pages/WorkspacePage.tsx)、[工作台启动](../app/frontend/src/app/AppEntry.tsx)。 |
| 操作反馈 | [统一通知模块](../app/frontend/src/components/common/notifications/index.ts) 提供 `notify` 和 `NotificationHost`。 | [桌面设置](../app/frontend/src/pages/settings/sections/DesktopSettings.tsx) 通过 `notify` 反馈操作结果。 |
