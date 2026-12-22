# 后台任务

搞钱办当前以 PostgreSQL（`facai.background_jobs`、`facai.background_job_runs`）作为任务意图、状态、租约、执行历史与发件幂等的唯一权威来源，并通过 `getrich-infra` 公共基础设施模块按运行模式（`GETRICH_REDIS_MODE=disabled|cache_only|hybrid`）渐进接入 Redis 加速层。不是每种工作都塞进同一个队列：提醒、店铺报表、后续自动化步骤等各用自己的队列和任务类型，外部服务的专用投递链保留。新通用任务（包括通知）只存任务引用、执行时间、租约、去重键与轻量关联标识，不存客户资料、正文、附件、密钥或报表内容。现有 `mail_send` 是例外：发信前暂存服务商提交所需的正文、收件人和附件。终态只保留邮箱及发送编号、执行时间和可用的结果关联信息，不保留提交信封；`0056` 会清理此版本升级前的终态信封，不清理等待或运行中的发送，也不修改其他队列。此规则不删除用户草稿、邮件归档或数据库已有备份。

## 公共任务执行契约与存储边界

1. **抽象边界**：新业务模块应依赖 `getrich_core::contracts::job_queue`（`JobQueueStore`、`JobSubmission`、`JobDescriptor`、`JobOutcome`、`JobCorrelation`、`compute_backoff_secs`）提交和完成任务，不直接耦合 SQLx 或特定消息队列存储；PostgreSQL 实现由 `getrich_db::jobs::BackgroundJobQueue` 提供。不得在业务模块中各自实现独立的任务队列和通用重试基础设施。
2. **状态机**：任务状态严格限定为 `pending` → `running` → `succeeded` / `failed` / `blocked` / `cancelled`。其中 `failed` 配合 `retry_at`（通过 `compute_backoff_secs` 计算指数退避）回到 `pending`；达到 `max_attempts` 后进入终态 `failed`；上游应答不明确且不可安全自动重试时进入 `blocked`（待对账）；仅 `pending` 状态可被 `cancel` 取消，已开始执行的外部操作不得伪装为已取消。
3. **提交、去重与权限隔离**：通过 `JobSubmission` 提交经授权的工作区、队列名、任务类型、业务记录稳定 ID（`subject_ref`）、业务去重键（`dedupe_key`）、UTC 执行时间（`run_at`）和 `max_attempts`。需要与业务写入原子提交时，应实现共享事务入口或明确的补偿机制；现有单独入队调用不会自动加入其他业务写入事务。重复提交同一去重键返回已有任务，若 `subject_ref` 不一致则拒绝（`DedupeConflict`）。
4. **租约、续期与重启恢复**：Worker 通过 `claim`（`FOR UPDATE SKIP LOCKED`）领取到期任务或租约已过期的 `running` 任务（同时在 `background_job_runs` 记录 `lease_expired`），持 `lease_token` 执行并用 `renew` 续期，长任务必须响应续期失败取消信号。通用队列可在租约过期后重新领取；业务断点、恢复和防止副作用重复须由处理器明确实现并验收。
5. **唤醒与补偿扫描**：必要时可通过 `BackgroundJobQueue::notify_due()`（PostgreSQL `LISTEN / NOTIFY`）即时唤醒 Worker，同时必须保留低频补偿扫描机制与进程级错误退避，防止通知丢失导致任务饥饿。
6. **集成启停与作用域联动**：涉及第三方集成的任务在领取或执行前必须检查统一集成生命周期状态（`enabled == true`）及账号授权；集成停用后应暂停领取并保留断点，不得删除队列或历史记录。
7. **未来工作流预留**：`JobCorrelation` 预留 `workflow_instance_id`、`workflow_step_id`、`integration_provider` 与 `trace_id`，用于未来 Automation / Workflow 步骤关联、延迟调度与上下文追踪；**当前阶段 `facai.background_jobs` 尚未新增这些持久化列，`BackgroundJobQueue::enqueue` 会显式拒绝非空 `JobCorrelation` 字段**，不提前开发完整工作流引擎，也不静默丢弃未持久化字段。

### 发信任务的特殊规则

- 发送意图编号保持不变。Nylas 的同键幂等有时间限制；租约过期不等于上游未受理，原发送任务只能转为“待核实”，不由通用领取逻辑重发。明确的 HTTP 429 可按退避执行新一次上游尝试，不能把网络超时或结果未知当成 429。
- 取得 Nylas 返回的邮件 ID 后先保存受理凭据，跟踪、会话归并和“发送并归档”的归档部分单独报告。第三方准入结果不等于收件箱送达；“已发送”可用于后续核对，不能用收件人加时间猜测上游是否发送。
- 撤销以服务器允许取消的截止时间和服务端结果为准。客户端刷新应按同一发送意图恢复状态，不重新生成发送请求。作用域必须与当前邮箱授权一致。

## 发布边界与未来 Redis 评估准则

迁移 `0029_background_jobs.sql` 将预留的 `sync_jobs` / `sync_runs` 原地更名，保留既有数据；Nylas Webhook 仍使用自己的可靠队列。生产邮件同步由统一应用的 Tokio 任务运行，使用独立数据库角色、已有租约与恢复机制；将来接入新的后台业务时优先注册明确的处理器，不为每项任务新增容器。

只有当实际吞吐量、数据库负载与资源监控证明 PostgreSQL 队列成为瓶颈时，才允许评估引入 Redis 或独立消息系统，且必须先明确：持久化策略、与 PostgreSQL 业务数据的一致性方案、进行中任务与去重/历史记录的迁移路径以及故障回滚方案。Redis 永不替代 PostgreSQL 中的业务主数据与执行历史快照。

`bash scripts/check-db-migrations.sh` 使用一次性 PostgreSQL 验证迁移和任务行为，不会动已有数据库。


## 统一通知投递队列（`notifications`）

- 迁移 `0036_unified_notifications.sql` 新增 `facai.notification_events`（事件元数据与安全裁剪字段，严禁保存邮件/聊天原文、附件与密钥）及 `facai.notification_deliveries`（设备级投递状态与重试计数）。
- 业务模块通过 `UnifiedNotificationStore::enqueue_event_tx` 在单事务内幂等写入 `notification_events`（`ON CONFLICT (event_key) DO NOTHING`）并入队 `background_jobs`（`queue = 'notifications'`，`job_type = 'deliver_notification'`），消除事件落库与入队之间的静默丢失窗口。
- `getrich-server::notifications::start` 监听 PostgreSQL `NOTIFY` 并保留 30 秒补偿扫描，支持进程重启自动恢复、Web Push 失败退避重试与 `410/gone` 失效订阅自动清理。

### 发件已发送核对与退信

- 同一份草稿的发送占用与任务入队在同一个数据库事务提交。确定失败或撤销可重新提交；疑似已经发送的任务不能重新占用。浏览器如果只留下提交前检查点，由服务器原子封存该旧请求编号后才允许恢复编辑，不以 404 单独证明未进队列。确认受理或核对后只清除匹配的本机草稿；Nylas 不支持带版本条件的删除，不自动删除邮箱中的源草稿。搞钱办隐藏已发送的原版本，后续改过的邮箱版本以只读保留。
- Web 与 Windows 共用「发送记录」。新任务以已登录的提交者和当前绑定的邮箱为边界，从服务器读取；清除浏览器缓存或换设备不丢状态。历史未记录所有者的任务不进入可枚举的列表，仍可用原记录编号恢复。界面只读最小状态，不下发正文、主题、收件人或附件。撤销仍由服务器判定是否在允许的时间内。
- 「已发送」沿用同一时间列表。明确未发送的任务以只读编号显示，可点开对应的发送记录；没有伪造邮箱中的真实邮件，也没有单独待处理区。已匹配到单封发送回执的硬退信只标记对应会话；无法可靠定位会话时仍可在「发送记录」查看。侧栏感叹号是异常提示，不计入未读或邮件总数。旧客户端不主动申请本地会话引用时，响应保持原字段。
- 普通即时发送仅接受 Nylas 的 HTTP 200 和结构正确的邮件回执；提供邮箱授权编号时必须与本次邮箱一致。202、异常回执和语义矛盾都进入待核对，不自动重发。晚到的硬退信按本系统接收退信的时间重新入列，而不是按原邮件提交时间过滤。
- 发送接口回执、发件邮箱「已发送」副本、收件方投递是三件事。GetRich 只在同一 Nylas 应用、区域、邮箱下，读到与发件回执完全相同的邮件 ID 且实际属于已发送文件夹时，记录「已发送箱已核对」。Gmail 使用系统 `SENT` 标签，其他邮箱使用已识别的 `\Sent` 文件夹角色。不会根据主题、时间、发件人或同线程的其他邮件推断。
- 通过已验证 webhook 后的同步发现副本；常规同步也会补记。不开额外轮询，不依赖固定秒数。没看到副本、接口超时、查错或同步关停都不是未发送证据，不触发自动重发。核对后用户删除副本也不会让历史证据消失。
- Gmail 的新发信请求另携带 Nylas 可查询的非个人信息标识。回执丢失后，后台最多只读查询三次，不发送第二次；只有同一授权下查到唯一、完整、带相同标识且属于系统 `SENT` 的邮件，才恢复为已核对。空结果、多个匹配、分页缺失或连接失败保持待核对；服务商端发送与元数据写入不是 GetRich 可保证的同一个事务。补证据时不会迟到执行「发送并归档」，免得把这期间的新回复归档。既有失联任务没有该标识，不会按内容猜配。
- 「已发送箱已核对」目前仍是通过 Nylas 从邮箱回读，不是独立 Gmail 检查。若要独立验证，必须给该邮箱单独授权 Google OAuth；可用原生邮件 ID 做最小范围元数据查询并验证 `SENT`。不能用 Nylas grant 或 API 密钥充当 Gmail 凭据。
