# 搞钱办例行任务开发方案

原始规划基于 main 的 `ccee351c`。前五阶段的本地实现、实际路由和剩余范围见[例行任务与待办](contracts/routines.md)。以下为设计记录，示例路径以实际契约为准。

## 决策

沿用 `/app/tasks` 下的「待办」和「例行任务」。例行任务定义什么时候做什么，运行记录负责解释每次发生了什么，需要人处理的结果才进入现有待办。一个规则可多次运行，一次运行可产生零条或多条待办。规则执行成功不会把待办改为已完成。

**Rust 采用现有 `BackgroundJobQueue` + PostgreSQL，补一个轻量的 `RoutineRunner`。** 队列负责什么时候执行、谁执行和失败重试，Runner 只负责校验规则、解析输入和决定下一步。同一个 getrich-server 进程启动 Tokio worker，浏览器关闭后照常运行。不新增常驻服务或 Redis 依赖。依据见[后台任务约束](background-jobs.md)和[队列契约](../app/backend/crates/getrich-core/src/contracts.rs)。

| 候选 | 用途与取舍 |
| --- | --- |
| [petgraph](https://docs.rs/petgraph/latest/petgraph/algo/fn.toposort.html) | 作为 getrich-core 直接依赖，用 toposort 检测环。执行时只走命中的出口，禁止按拓扑序把两个分支都跑完。 |
| [Apalis Workflow](https://docs.rs/apalis-workflow/latest/apalis_workflow/) | 支持步骤编排和有向无环图。当前引入还需适配项目队列、业务事务和用户动态编辑的节点，首版不引入。 |
| [Restate Workflows](https://docs.restate.dev/tour/workflows) | 如果以后需要跨服务持久编排、长时间等待人工回调，再评估引入独立 Restate Server 的收益。 |

## 第一条要跑通的规则

独立站发来签名 Webhook → 提取表单正文并清理 HTML → 判断是否包含报价需求 → 命中则创建「跟进 {{customerName}} 的报价」待办，24 小时内到期。未命中直接结束，历史显示「未满足条件」。重复投递同一事件仍返回原运行编号。

用户在「例行任务」点开记录能看到输入摘要、所走分支和「查看待办」。从待办详情点「由例行任务生成」可回到当次运行和当时的规则版本。仅在成功关联到已授权的客户、订单、邮件或会话后提供对应业务跳转。

## 前端与编辑体验

- 保留 [TasksPage](../app/frontend/src/pages/tasks/TasksPage.tsx) 的分类、筛选、列表、看板和详情。[useRoutinePreview](../app/frontend/src/features/routines/useRoutinePreview.ts) 当前在正式页面仍用内存模拟运行。正式模式改用 `useRoutines` / `useRoutineRuns`，示例数据只留在预览入口。没有真实规则时展示空态。
- 在 [features/routines](../app/frontend/src/features/routines) 复用 `RoutineList`、`RoutineEditor` 和 `RoutineRunHistory`。列表只展示名称、触发方式、最近结果、下次执行时间或「等待事件」、启停开关。行内提供编辑、立即运行、记录。
- 新建先选「发生什么」，再点「下一步」。默认顺序排列，点节点配置，条件显示「是 / 否」两个出口。采用 @xyflow/react 做连线、选择和定位，正式工程按依赖管理接入，沿用项目 UI 组件。由服务端能力列表控制可用节点。
- 「试运行」用样本和当前草稿走 Rust 相同判断逻辑，仅返回路径和待办预览，不入队、不写业务数据、不发送请求。「立即运行」明确提示会生成真实待办，只执行已发布版本。保存草稿不改正在生效的规则。
- 新增 `services/routines.ts`，经共享 HTTP 层调用生成的 SDK。页面可见时低频查询当前账号的运行变更，执行中短轮询，恢复焦点补查。发现新 `taskId` 时调用 [invalidateTaskQueries(scope)](../app/frontend/src/lib/task-cache.ts)，同步待办、CRM 计数与跨标签页缓存。待办页同样检查变更，切号丢弃旧响应。浏览器不补发创建待办请求。

## 后端分工与规则格式

| 位置 | 新增职责 |
| --- | --- |
| `getrich-core/src/routines` | Rust 枚举定义事件、节点、输入输出和错误。纯函数校验定义、渲染模板、计算分支和生成动作意图。 |
| `getrich-db/src/routines` | SQLx 保存规则、版本、运行和步骤，封装事件去重、事务内入队及创建待办。 |
| `getrich-server/src/routes/routines.rs` | 登录态管理接口、授权、试运行。外部 Webhook 使用独立的签名入口。 |
| `getrich-server/src/routines` | 调度到期规则，消费 `routines` 逻辑队列，按步骤执行并记录结果。启动方式参考 [task_reminders.rs](../app/backend/crates/getrich-server/src/task_reminders.rs)。 |

规则包含 `schemaVersion`、一个 `trigger`、`nodes`、`edges` 和独立的 `layout`。节点用稳定 UUID 和类型化配置，连线用 `from`、`port`、`to` 表示，出口限定 `next`、`yes`、`no`。只引用当前路径上已产生的字段。发布时校验类型、可达性、缺失引用、环、出口完整性与节点上限。首版每个出口最多一条线，分支可显式结束，暂不支持循环、并行汇合和任意脚本。

优先内置字段提取、HTML 转纯文本、等于 / 包含 / 非空等条件、延时和创建待办。HTML 解析不加载外部资源。JS 脚本放到后续阶段，须有独立执行隔离、超时、内存限额和默认禁用网络及文件访问。预览中的自然语言判断不能直接作为可执行条件发布。

## 存储与调度

新增迁移，保留现有 `tasks` 和 `background_jobs` 的职责。所有读取、写入和外键关系校验 `workspace_id` 和所属账号。

| 表 | 关键字段与约束 |
| --- | --- |
| `routines` | 所属账号、名称、草稿、`revision`、`published_version_id`、enabled、timezone、`next_fire_at`。用 `revision` 防止多窗口覆盖。 |
| `routine_versions` | `routine_id`、version、不可变的 definition 与布局。发布后新事件使用新版本，已入队的运行仍走旧版本。 |
| `routine_runs` | `routine_id`、`version_id`、`event_source`、`event_key`、必要输入快照或业务引用、状态、起止时间。工作区、账号、规则、来源和事件键联合唯一，版本不参与去重。 |
| `routine_step_runs` | `run_id`、`node_id`、状态、所选出口、可恢复的最小输出、错误摘要、`task_id`。每次运行每个节点唯一，按工作区和 `task_id` 建反查索引。队列尝试明细复用 `background_job_runs`。 |

1. 事件入口锁定已发布版本，在一个事务内写运行、首个步骤及首个作业。只有提交后才确认接收。重复事件只查回已有运行。队列仅存引用，业务快照按必要字段保存，日志脱敏并设置保留期。
2. 用 `JobQueueStore` 和 [BackgroundJobQueue](../app/backend/crates/getrich-db/src/jobs.rs)，按工作区消费 `routines` 队列，覆盖有未完成作业的工作区。`kind` 为 `routine.step`，`subject_ref` 为步骤运行 UUID，去重键为 `step:{stepRunId}`。当前提交实现会拒绝非空 `JobCorrelation`，使用默认值，通过步骤表找回运行及账号。
3. 在 getrich-db 复用 `insert_job` 封装事务版 `enqueue_tx`，共享参数校验和去重语义。每步提交前锁定并检查租约令牌、有效期和步骤状态，在同一事务落动作结果、当前步骤状态及后继步骤与作业，或写运行终态。提交后再唤醒队列及完成当前作业。崩溃重领时已完成的步骤只补确认。
4. 延时通过后继作业的 `run_at` 实现，固定首次计算的唤醒时刻，不占线程。临时失败复用队列退避，耗尽重试同步标记步骤及运行失败。人工重试沿用 `runId` 和步骤 ID，为新一轮调度分配 `step:{stepRunId}:{retryGeneration}` 作业去重键。显式重新运行分配新 `runId`，提示可能再建待办。
5. 关闭自动运行仅停止新事件，包括定时触发。已有运行继续使用原版本。执行前重新校验所有者权限，失权则停止并记录原因。关闭或删除规则均不删除已产生的待办。

## 接入正式 Tasks

[TaskOriginType 和 CreateTaskRequest](../app/backend/crates/getrich-core/src/task_contracts.rs) 已支持 `routine` 和 `idempotency_key`。[0044_tasks_center.sql](../app/backend/migrations/0044_tasks_center.sql) 已有对应来源和按工作区、账号、幂等键建立的唯一索引。

- 由服务端从规则所有者还原账号，构造 `CreateTaskRequest`。`origin_type` 固定 `routine`，初始状态 `not_started`，复用标题、优先级、动作类型、负责人、截止时间、提醒和关联对象。负责人不授予数据权限，外部输入不能指定工作区或账号。审核现有调用后为服务端保留 `routine` 来源和幂等键前缀。
- 从 [TaskStore::create_task](../app/backend/crates/getrich-db/src/tasks.rs) 提取内部 `create_task_tx`。现有 [Tasks 路由](../app/backend/crates/getrich-server/src/routes/tasks.rs) 保持原契约，手工与自动创建共享校验、关联、活动和提醒逻辑。自动创建与步骤结果共用事务，提交后通知提醒队列。
- 使用 `routine:{runId}:{nodeId}` 作为幂等键，重试不改变。现有先查后插在并发下可能撞唯一索引。插入采用匹配部分唯一索引的 `ON CONFLICT DO NOTHING RETURNING id`，冲突后按同一作用域重新查询。复用已有记录时不重复写活动、提醒或关联。
- `task_links` 仅存现有业务实体。`routine_step_runs` 通过 `(workspace_id, task_id)` 外键关联 `tasks`，反查时再验证账号。任务详情查来源，运行详情查结果。待办的进行中、待确认、完成、取消继续由 Tasks 管理。后续增加待办事件时默认排除同规则生成的任务，防止递归。

## 入口与契约

遵循 [Rust OpenAPI 与 SDK 规范](contracts/README.md)。以下为拟议路由，管理接口沿用 Tasks 登录态和数据范围。

| 入口 | 行为 |
| --- | --- |
| `GET /api/routines/capabilities`，`GET/POST /api/routines`，`GET/PATCH /api/routines/{id}` | 节点能力、列表、新建、读写草稿和启停。启用必须已有发布版本。 |
| `POST /api/routines/{id}/publish`，`POST /api/routines/{id}/dry-run` | 校验并发布，或按样本试运行，错误定位到节点和字段。 |
| `POST/GET /api/routines/{id}/runs`，`GET /api/routine-runs/{runId}` | 手动运行、分页历史和步骤结果。手动请求携带稳定请求 UUID，网络重试复用。 |
| `POST /api/routine-runs/{runId}/retry` | 仅恢复可重试的失败步骤，拒绝已成功、正在执行或重复提交的重试。 |
| `POST /hooks/routines/{endpointId}` | 端点绑定规则和账号，用原始请求体校验签名，限制体积和时间窗口，按签名事件 ID 去重，持久化后返回 202。签名设计参考 [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)。 |

定时首版支持每天、每周和时区。按 `next_fire_at` 加锁领取，计划时刻转 UTC 作为事件键，推进下一时刻与创建运行同事务。建议宕机恢复仅补最近一次，暂停期间不补跑。邮件、Instagram、WhatsApp 后续在已有入站数据落库时同事务写事件发件箱，提交后由现有队列分发。以来源账号和原始消息 ID 去重，不另起供应商同步链路。

## 开发顺序与验收

| 阶段 | 交付与验收 |
| --- | --- |
| 1. 先打通待办 | 规则草稿与发布、手动试跑、立即运行、创建待办、历史双向跳转、SDK 和正式页。试跑写入零条，真实运行一条，重复提交同一请求仍一条，手工待办和提醒回归通过。 |
| 2. 开启自动执行 | 定时、签名 Webhook、字段提取、HTML 清理、分支及延迟。验证同一事件并发投递、错误签名、跨账号访问、延时重启、换版、租约过期、提交后崩溃和重试。首条示例端到端通过即可用于个人自动任务。 |
| 3. 接更多来源 | 按需求逐个接网站、邮件和聊天事件，验证来源跳转及 CRM 计数。JS、外部写操作和人工等待单独评估。外部执行结果不明时进入待核对状态，禁止盲重试。 |

实现时补 Rust 规则单测、真实 PostgreSQL 并发与事务回归、OpenAPI/SDK 一致性检查和前端关键路径验证，执行 `npm run check` 与 `npm run build`。分账号开放自动触发，出现异常先停止新事件并暂停消费，保留运行记录和已生成的待办用于核对。
