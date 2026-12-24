# 首页运营总览

`/app/home` 使用现有 App Shell 和 ReUI Frame。首页顶层依次展示四项指标、销售趋势与渠道、询价和工作队列。按内容栏宽度排成四列、两列或单列，不限制页面最大宽度。双列卡片在单列布局下自动占满。

## 数据与周期

- 首页通过 `services/dashboard.ts` 读取模型。模拟订单和业务快照统一放在 `services/mock/dashboard-fixtures.ts`；不连接平台，不写数据库。未接入真实数据的销售等模块在真实和空状态模式显示空态，不回退到样本。真实模式首页待办使用服务端任务摘要并支持状态修改（`HomePage.tsx` / `LiveDashboardTasks`）。
- 时间切换使用北京时间的今天、近 7 天（含今天）和本月至今。比较期为相邻且等长的上期。四张 KPI、销售趋势和订单渠道使用同一时间范围；任务、待回复、待报价、客户分类等当前积压或存量不随周期筛选。
- 销售额和订单数只统计原币为 USD 的订单，不换汇。圆环面积按 USD 销售额、圆心及渠道行显示订单数。销售趋势按天汇总，合计与销售总额一致。
- 模块自定义使用现有 Sheet、Item 和 Switch，默认启用 10 个，共 15 个选项。布局跟随当前浏览器内的登录账号；恢复默认可复原，复制只输出模块 ID，不带业务数据。未提供导入或跨设备同步。

## 组件来源

区块布局仍参考 ReUI [Stats 1](https://reui.io/blocks/application/stats/stats-1)、[Stats 4](https://reui.io/blocks/application/stats/stats-4) 和 [Dashboard 1](https://reui.io/blocks/application/dashboard/dashboard-1)。销售趋势和渠道圆环分别接入授权 CollectUI registry 下发的 ReUI Pro [Chart 18](https://reui.io/blocks/chart/area-chart/chart-18) 绘图区和 [Chart 13](https://reui.io/blocks/chart/pie-chart/chart-13) 圆环，保留项目已有 Frame、统一时段和模拟数据，不安装演示页、模板工具栏或覆盖基础组件。顶部指标使用已有 IconTile，询价、沟通和客户明细使用轻量行首图标。所有颜色沿用全局主题变量。

`scripts/tests/dashboard.test.mjs` 与 `scripts/tests/dashboard-usd.test.mjs` 覆盖模式隔离、时区、等长对比、USD 过滤、合计和布局归一化。
