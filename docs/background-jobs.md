# 后台任务

搞钱办当前统一使用现有 PostgreSQL（`facai.background_jobs`、`facai.background_job_runs`）持久化任务和每次执行结果，严禁提前引入 Redis、Redis 容器、Redis 客户端或无实际用途的 Redis 驱动。不是每种工作都塞进同一个队列：提醒、店铺报表、后续自动化步骤等各用自己的队列和任务类型，外部服务的专用投递链保留。新通用任务（包括通知）只存任务引用、执行时间、租约、去重键与轻量关联标识，不存客户资料、正文、附件、密钥或报表内容。现有 `mail_send` 是例外：迁移 `0035_mail_send_jobs.sql` 为耐久发信引入了 `payload`，其中可能有正文和随信附件。不可照搬到通知；后续须明确发信载荷最小权限、保留期和终态清理，未验收前不声称这些清理已上线。

## 公共任务执行契约与存储边界

1. **抽象边界**：新业务模块应依赖 `getrich_core::contracts::job_queue`（`JobQueueStore`、`JobSubmission`、`JobDescriptor`、`JobOutcome`、`JobCorrelation`、`compute_backoff_secs`）提交和完成任务，不直接耦合 SQLx 或特定消息队列存储；PostgreSQL 实现由 `getrich_db::jobs::BackgroundJobQueue` 提供。不得在业务模块中各自实现独立的任务队列和通用重试基础设施。
2. **状态机**：任务状态严格限定为 `pending` → `running` → `succeeded` / `failed` / `blocked` / `cancelled`。其中 `failed` 配合 `retry_at`（通过 `compute_backoff_secs` 计算指数退避）回到 `pending`；达到 `max_attempts` 后进入终态 `failed`；上游应答不明确且不可安全自动重试时进入 `blocked`（待对账）；仅 `pending` 状态可被 `cancel` 取消，已开始执行的外部操作不得伪装为已取消。
3. **提交、去重与权限隔离**：通过 `JobSubmission` 提交经授权的工作区、队列名、任务类型、业务记录稳定 ID（`subject_ref`）、业务去重键（`dedupe_key`）、UTC 执行时间（`run_at`）和 `max_attempts`。需要与业务写入原子提交时，应实现共享事务入口或明确的补偿机制；现有单独入队调用不会自动加入其他业务写入事务。重复提交同一去重键返回已有任务，若 `subject_ref` 不一致则拒绝（`DedupeConflict`）。
4. **租约、续期与重启恢复**：Worker 通过 `claim`（`FOR UPDATE SKIP LOCKED`）领取到期任务或租约已过期的 `running` 任务（同时在 `background_job_runs` 记录 `lease_expired`），持 `lease_token` 执行并用 `renew` 续期，长任务必须响应续期失败取消信号。通用队列可在租约过期后重新领取；业务断点、恢复和防止副作用重复须由处理器明确实现并验收。
5. **唤醒与补偿扫描**：必要时可通过 `BackgroundJobQueue::notify_due()`（PostgreSQL `LISTEN / NOTIFY`）即时唤醒 Worker，同时必须保留低频补偿扫描机制与进程级错误退避，防止通知丢失导致任务饥饿。
6. **集成启停与作用域联动**：涉及第三方集成的任务在领取或执行前必须检查统一集成生命周期状态（`enabled == true`）及账号授权；集成停用后应暂停领取并保留断点，不得删除队列或历史记录。
7. **未来工作流预留**：`JobCorrelation` 预留 `workflow_instance_id`、`workflow_step_id`、`integration_provider` 与 `trace_id`，用于未来 Automation / Workflow 步骤关联、延迟调度与上下文追踪；**当前阶段 `facai.background_jobs` 尚未新增这些持久化列，`BackgroundJobQueue::enqueue` 会显式拒绝非空 `JobCorrelation` 字段**，不提前开发完整工作流引擎，也不静默丢弃未持久化字段。

## 发布边界与未来 Redis 评估准则

迁移 `0029_background_jobs.sql` 将预留的 `sync_jobs` / `sync_runs` 原地更名，保留既有数据；Nylas Webhook 仍使用自己的可靠队列。生产邮件同步由统一应用的 Tokio 任务运行，使用独立数据库角色、已有租约与恢复机制；将来接入新的后台业务时优先注册明确的处理器，不为每项任务新增容器。

只有当实际吞吐量、数据库负载与资源监控证明 PostgreSQL 队列成为瓶颈时，才允许评估引入 Redis 或独立消息系统，且必须先明确：持久化策略、与 PostgreSQL 业务数据的一致性方案、进行中任务与去重/历史记录的迁移路径以及故障回滚方案。Redis 永不替代 PostgreSQL 中的业务主数据与执行历史快照。

`bash scripts/check-db-migrations.sh` 使用一次性 PostgreSQL 验证迁移和任务行为，不会动已有数据库。


## 统一通知投递队列（`notifications`）

- 迁移 `0036_unified_notifications.sql` 新增 `facai.notification_events`（事件元数据与安全裁剪字段，严禁保存邮件/聊天原文、附件与密钥）及 `facai.notification_deliveries`（设备级投递状态与重试计数）。
- 业务模块通过 `UnifiedNotificationStore::enqueue_event_tx` 在单事务内幂等写入 `notification_events`（`ON CONFLICT (event_key) DO NOTHING`）并入队 `background_jobs`（`queue = 'notifications'`，`job_type = 'deliver_notification'`），消除事件落库与入队之间的静默丢失窗口。
- `getrich-server::notifications::start` 监听 PostgreSQL `NOTIFY` 并保留 30 秒补偿扫描，支持进程重启自动恢复、Web Push 失败退避重试与 `410/gone` 失效订阅自动清理。
