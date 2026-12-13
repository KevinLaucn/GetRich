# 搞钱办 · 项目技能入口

项目通用约定以 [根目录 AGENTS.md](../AGENTS.md) 为准。按任务选择相应技能，非 UI 任务不必加载 UI 技能。

页面、组件和动画任务统一遵循 [UI 规范的固定执行流程](../UI.md#固定执行流程)：先查现有实现，再问 ReUI MCP 推荐，读取官方 API 与示例后复用接入；不要自行手搓替代组件或动画。

| 技能                    | 什么时候用                                    | 入口                                                     |
| ----------------------- | --------------------------------------------- | -------------------------------------------------------- |
| `facai-ui`              | 修改搞钱办 UI、修复样式、引入组件或验收交互 | [SKILL.md](skills/facai-ui/SKILL.md) → [UI.md](../UI.md) |
| `shadcn`                | 查找、安装、组合或更新 shadcn/ReUI 组件       | [SKILL.md](skills/shadcn/SKILL.md)                       |
| `migrate-radix-to-base` | 只有明确需要把 Radix 组件改为 Base UI 时      | [SKILL.md](skills/migrate-radix-to-base/SKILL.md)        |
| `nylas-api` | 开发 Nylas v3 邮件集成：OAuth、收发、线程、附件、同步与通知 | [SKILL.md](skills/nylas-api/SKILL.md) |
| `nylas-cli` | 仅在任务明确涉及 Nylas CLI 时，查阅命令和诊断说明 | [SKILL.md](skills/nylas-cli/SKILL.md) |
| `nylas-email-templates` | 开发和测试 Nylas 邮件模板与工作流 | [SKILL.md](skills/nylas-email-templates/SKILL.md) |

**Nylas 来源：** [官方技能仓库固定版本](https://github.com/nylas/skills/tree/59f2c3616cf0fdc077d04b4ead7b04fb9d3a1993/skills)。技能文件是开发参考，不是访问真实邮箱的授权。默认使用模拟数据；安装技能不安装 Nylas CLI、不配置密钥，也不运行技能里的示例命令。连接邮箱、访问真实数据或实发邮件须在相应任务中另行授权。

**维护规则：** 项目视觉和交互规则只在 [UI.md](../UI.md) 维护；技能文件写触发条件、执行步骤和验收，不复抄规范。新增技能放在 `skills/<技能名>/SKILL.md`，再登记到本页。保留现有第三方技能目录，项目特例不要写进第三方技能。
