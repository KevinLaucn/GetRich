import { LayoutDashboardIcon, FolderIcon, SquareCheckIcon, CircleDotIcon, UsersIcon, BarChart3Icon } from "lucide-react"

// ── Nav Main ──

export const NAV_MAIN = [
  {
    id: "dashboard",
    label: "Dashboard",
    icon: (
      <LayoutDashboardIcon aria-hidden="true" />
    ),
    isActive: true,
  },
  {
    id: "projects",
    label: "Projects",
    icon: (
      <FolderIcon aria-hidden="true" />
    ),
  },
  {
    id: "tasks",
    label: "My Tasks",
    icon: (
      <SquareCheckIcon aria-hidden="true" />
    ),
  },
  {
    id: "issues",
    label: "Issues",
    icon: (
      <CircleDotIcon aria-hidden="true" />
    ),
    children: [
      { id: "backlog", label: "Backlog" },
      { id: "in-progress", label: "In Progress" },
      { id: "resolved", label: "Resolved" },
    ],
  },
  {
    id: "team",
    label: "Team",
    icon: (
      <UsersIcon aria-hidden="true" />
    ),
    children: [
      { id: "members", label: "Members" },
      { id: "workload", label: "Workload" },
      { id: "permissions", label: "Permissions" },
    ],
  },
  {
    id: "reports",
    label: "Reports",
    icon: (
      <BarChart3Icon aria-hidden="true" />
    ),
  },
]

// ── Notifications Data ──

export const NOTIFICATIONS = [
  {
    id: "n1",
    type: "mention",
    title: "在以下内容中提到了你",
    body: '"可以审查一下这些更改吗？"',
    time: "2 分钟前",
    unread: false,
    avatar: {
      src: "https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=96&h=96&dpr=2&q=80",
      fallback: "SR",
    },
    username: "@sarah_smith",
    link: "#PR-1024",
  },
  {
    id: "n2",
    type: "approval",
    variant: "warning",
    title: "待审批",
    body: "设计系统 v2.0 发布前需要你审批。",
    time: "5 分钟前",
    unread: true,
    actions: [
      { label: "批准", variant: "default" },
      { label: "查看", variant: "outline" },
    ],
    meta: { label: "优先级", value: "高", color: "text-warning" },
  },
  {
    id: "n3",
    type: "share",
    title: "分享了",
    body: "项目时间表",
    time: "15 分钟前",
    unread: true,
    avatar: {
      src: "https://images.unsplash.com/photo-1485206412256-701ccc5b93ca?w=96&h=96&dpr=2&q=80",
      fallback: "MA",
    },
    username: "@maverick",
    attachment: {
      name: "项目计划.pdf",
      size: "2 MB",
    },
  },
  {
    id: "n4",
    type: "task",
    variant: "info",
    title: "有新任务分配给你",
    body: "实现移动应用的用户身份验证流程。",
    time: "30 分钟前",
    unread: true,
    meta: { label: "截止日期", value: "明天", color: "text-destructive" },
  },
  {
    id: "n4b",
    type: "team_join",
    variant: "success",
    title: "4 位成员加入了工作区",
    body: "Sarah、Mike、Emma 和 James 加入了工作区。",
    time: "45 分钟前",
    unread: true,
    avatarGroup: [
      {
        src: "https://images.unsplash.com/photo-1519699047748-de8e457a634e?w=96&h=96&dpr=2&q=80",
        fallback: "SC",
        online: true,
      },
      {
        src: "https://images.unsplash.com/photo-1584308972272-9e4e7685e80f?w=96&h=96&dpr=2&q=80",
        fallback: "MR",
      },
      {
        src: "https://images.unsplash.com/photo-1485893086445-ed75865251e0?w=96&h=96&dpr=2&q=80",
        fallback: "EW",
      },
    ],
    avatarGroupCount: 1,
  },
  {
    id: "n4c",
    type: "reaction",
    variant: "info",
    title: "有人回应了你的评论",
    body: "Sarah 等 3 人回应了你在 #design-system 中的评论。",
    time: "1 小时前",
    avatarGroup: [
      {
        src: "https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=96&h=96&dpr=2&q=80",
        fallback: "SR",
        online: true,
      },
      {
        src: "https://images.unsplash.com/photo-1485206412256-701ccc5b93ca?w=96&h=96&dpr=2&q=80",
        fallback: "MA",
      },
    ],
    avatarGroupCount: 1,
    badge: "👍 5",
  },
  {
    id: "n4d",
    type: "review",
    variant: "success",
    title: "收到新评价",
    body: "Emma 对设计系统 v2.0 提交了评价。",
    time: "2 小时前",
    avatar: {
      src: "https://images.unsplash.com/photo-1485893086445-ed75865251e0?w=96&h=96&dpr=2&q=80",
      fallback: "EW",
    },
    username: "@emma",
    rating: 4,
  },
  {
    id: "n4e",
    type: "event",
    variant: "info",
    title: "即将开始的活动",
    body: "与产品团队一起评审设计系统。",
    time: "3 小时前",
    unread: true,
    eventDate: "2026 年 3 月 3 日",
    eventTime: "10:00–11:00",
    meta: { label: "地点", value: "Google Meet", color: "text-info" },
    actions: [
      { label: "加入", variant: "default" },
      { label: "拒绝", variant: "outline" },
    ],
  },
  {
    id: "n5",
    type: "invite",
    variant: "info",
    title: "团队邀请",
    body: "Alex 邀请你加入工作区。",
    time: "1 小时前",
    unread: false,
    actions: [
      { label: "接受", variant: "default" },
      { label: "拒绝", variant: "outline" },
    ],
  },
  {
    id: "n6",
    type: "integration",
    variant: "success",
    title: "Slack 已连接",
    body: "Slack 工作区通知已同步。",
    time: "2 小时前",
  },
  {
    id: "n7",
    type: "billing",
    variant: "info",
    title: "支付成功",
    body: "你的月度订阅已续费。",
    time: "3 小时前",
    badge: "$49.00",
  },
  {
    id: "n8",
    type: "achievement",
    variant: "success",
    title: "本月目标已达成！",
    body: "本月 100 项任务已全部完成。",
    time: "4 小时前",
    progress: 100,
    progressVariant: "success",
    meta: { label: "目标", value: "100 项任务", color: "text-success" },
  },
  {
    id: "n9",
    type: "security",
    variant: "destructive",
    title: "检测到新登录",
    body: "检测到来自 macOS 的 Chrome 新登录。",
    time: "昨天",
  },
  {
    id: "n10",
    type: "feedback",
    variant: "info",
    title: "邀请反馈",
    body: "你觉得新工作台的使用体验如何？",
    time: "昨天",
    actions: [
      { label: "评价", variant: "default" },
      { label: "稍后", variant: "outline" },
    ],
  },
  {
    id: "n11",
    type: "feature",
    variant: "warning",
    title: "AI 助手上线",
    body: "使用 AI 助手更高效地生成代码、修复问题及编写测试。",
    time: "2 天前",
  },
  {
    id: "n12",
    type: "comment",
    variant: "info",
    title: "问题 #84 收到新评论",
    body: '"我认为下一轮迭代应优先处理此项……"',
    time: "3 天前",
  },
  {
    id: "n13",
    type: "deployment",
    variant: "success",
    title: "部署成功",
    body: "生产分支已部署至 Vercel。",
    time: "4 天前",
    meta: { label: "环境", value: "生产", color: "text-success" },
  },
  {
    id: "n14",
    type: "usage",
    variant: "warning",
    title: "API 用量已达 80%",
    body: "本月 API 配额已使用 80%。",
    time: "5 天前",
    progress: 80,
  },
  {
    id: "n15",
    type: "system",
    variant: "info",
    title: "计划维护",
    body: "计划于 2026 年 2 月 28 日 02:00（UTC）进行维护。",
    time: "1 周前",
  },
]