# Gmail 邮箱接入与运行说明

适用于 GetRich MAIN（v0.1.53 起）。当前邮件连接器只支持 Gmail / Google Workspace 官方 REST API；不需要第三方邮箱代理。Web 与新版 Windows 客户端共用 `/api/mail/*` 契约。其他邮箱协议未接入，不作为可授权能力展示。

## 环境与授权

- 本机使用独立的 `dev/` PostgreSQL、Redis 和 Rust 应用；仅绑定回环地址，不复用生产配置、数据库或订阅。纯 Vite 示例模式不接真实邮箱。见 [开发与验证](development.md)。
- 生产使用 [HTTPS 部署说明](production-https.md)。Google Cloud 项目启用 Gmail API，在 OAuth Web application 客户端登记实际 Origin 加 `/api/integrations/gmail/callback`；例如本机回环与生产 HTTPS 分别登记各自的准确 URL。
- 在「设置 → 服务连接 → Gmail」保存 OAuth Client ID、Client Secret；「设置 → 邮件 → 添加账户」打开 Google 授权页面。OAuth 令牌在后端以当前邮箱身份与授权代次加密保存，浏览器不接触 Token。
- Pub/Sub 推送可分阶段配置；没有完整推送参数时仍可通过 History 轮询同步。测试使用当前已保存配置与活动邮箱的 getProfile；有推送配置时还检查 Watch 及近七天当前配置和授权代次的真实接收证据，不把结构或 Watch 注册当联通。交互测试最多探测 4 个活动邮箱且总预算 12 秒，所有活动账号都验证后才显示完整通过；未启用 Pub/Sub 时 API 通过不代表推送已启用。
- Pub/Sub Topic 和 OAuth 客户端在同一 Google Cloud 项目，授权 Gmail 系统发布者，建立带 OIDC 认证的 HTTPS Push Subscription。专用推送服务账号只用于签发 Push JWT，不需要下载服务账号私钥。完整步骤及权限见 [Gmail 验收指南](gmail-migration-acceptance.md)。

## 同步、状态和恢复

[例行任务的发送邮件动作](contracts/routines.md#动作与上一步输出)复用现有 Gmail 发件队列。发送前复核管理员、工作区、邮箱身份、授权和发信权限。该动作只创建单收件人纯文本新邮件，返回队列作业 ID。实际发送状态请核对发件记录。

启用[新邮件例行任务](contracts/routines.md#消息触发)后，History 增量首次归档符合条件的邮件时，在同一事务匹配来源邮箱及规则版本。同步角色仅通过受限数据库函数投递，不读取脚本和待办。已读邮件也可匹配，不会因此额外生成新邮件通知。

- Gmail 是外部邮件、标签、草稿和发送副本的权威；PostgreSQL 是本地归档、状态机、游标及队列的持久化权威。Redis 仅作缓存、加速与唤醒，不能替代持久化状态。
- 首次绑定先取得 Gmail `historyId` 基线，分页获取邮件（包括垃圾邮件及废纸篓），正文/元数据逐封幂等入库。历史回填与实时增量有各自断点，已入库资料立即可读。
- Push 通知不携带正文，只包含邮箱地址和变更位置；验签、校验订阅及身份后，先持久化再 ACK。后台读取 History API 按页应用变更。Push 缺失或断网时由 300 秒周期补偿；Watch 注册与续订独立于分页。单封异常进入受控修复，不跳过已处理游标或静默丢信。
- `history_id` 为已完整持久化的增量游标；`observed_latest_history_id` 为 Google 已观测目标；首次回填期间 `bootstrap_live_history_id` 记录独立实时进度。编号不连续、不代表邮件数量，也不按时间自动增加。只有已处理数据才允许推进相应游标；单封 404 不直接作为删除证据。History 通用 `messages` 独有 ID 也执行权威读取，具体变更优先、同版本删除优先，不将通用变更当作收件通知。
- 对持续返回 404 的未归档 History 引用执行独立低优先级 ID 对账：至少 8 次失败且首败超过 10 分钟，才从 Gmail 完整列举消息 ID（包含 Spam/Trash，不读取正文）。分页断点持久化；每个时间片最多 16 页、8 秒软预算、整个附加核对 12 秒硬预算（最终逐封确认也可断点恢复），恢复前后校验邮箱身份与同一 History ID，列表未完成或发生变更不得结案。完整清单未列出的候选还须经新一次单信 minimal 404 确认、数据库租约/授权代次/游标和未归档条件复核，才记录修复结束。只更新修复账本，不删除或修改现有邮件、不推进 History、不重建邮箱；仍存在的邮件继续正常重试。
- 已归档的普通邮件标签变化优先读取 Gmail minimal 快照，不重复下载正文；完整的 History ID、标签集、租约和归档版本均须满足保护条件。请求开始时间使用检查本地邮件是否存在时取得的 PostgreSQL 时钟，避免应用与数据库时钟偏差导致不必要的全文回退。快照不完整、草稿/SENT 状态变化或存在未修复正文异常时仍走权威全文读取。
- 首次历史回填 messages.list 每页 25 个 ID、每次一个分页时间片、最多并行 3 个详情请求；回填期间的独立实时 History 每页 25 条，普通 History 增量每页 100 条；按邮箱租约协调。同一回填页的已处理 ID 前缀、页内容摘要和近期分页令牌均持久化；慢页可分时间片续跑，页内容变化时重验，不把异常空令牌视为完整扫描。App 重启可保留分页及页内断点，正常恢复或等待旧租约到期（当前 180 秒）后续跑。不要人为清空租约、分页令牌或 History ID。
- 设置中的「同步中 已入库数 / Gmail 总数」分母取 `users.getProfile.messagesTotal` 的持久化观测值，不在每次浏览器轮询时请求 Gmail。总量未知、不大于零或小于已归档数量时不显示百分比；有效的较大总量可以显示正常进度。历史同步完成以完整分页、修复和游标证据为准，不以两个数量相等判定。
- Gmail 429、明确配额错误和本地请求准入等待走受控退避。按当前官方 6,000 单位/用户/项目/分钟限制，本地每邮箱每秒补充 80 单位、最多 600 单位突发，饱和一分钟至多 5,400 单位，保留交互与发送请求余量。目前 `provider_limit` 尚不能区分上游拒绝和应用主动限速；出现「限流，自动重试」并不代表邮箱解绑或邮件丢失。用入库数量、冷却截止时间和游标推进判断恢复，禁止随意重启或解除冷却。参见 [Gmail API 配额](https://developers.google.com/workspace/gmail/api/reference/quota)。

## 邮件状态操作

- GetRich 的归档及取消归档只操作 PostgreSQL 的内部会话工作流，不修改 Gmail 标签；原先未设置本地状态的历史邮件仍按 Gmail 的原始标签显示。新入站 INBOX 邮件自然恢复待处理。同一状态投影用于列表、数量和桌面增量。
- 「发送并归档」冻结提交时的实际本地邮件成员，发送确认后独立处理本地归档。后续新来信和更晚的手动恢复不受旧任务影响。
- 移入废纸篓、恢复、垃圾邮件、已读及星标等 Gmail 操作保留消息级授权和持久化重试；废纸篓恢复明确回收件箱，不仅依赖 Gmail 原标签。实际失败不能被当作成功。已确认的状态先更新本地投影，活跃视图分开核对，核对超时后按视图后台刷新，不阻塞其他邮件操作。

## 发件、草稿和照片

### 定时发送

夏令时回拨出现两个相同的本地时间时，改分钟沿用原预约所在的时段，确认前可核对 UTC 偏移。新预约优先使用仍在未来的首次匹配，跳过不存在的本地时间。其他窗口修改预约会触发列表刷新，恢复焦点或重新联网时也会复核。

断开 Gmail 会取消尚未领取且确认未提交的预约。重新连接后需重新提交，旧授权的暂存附件需要重新选择。已开始提交的邮件须先核对发送结果。

写信、回复和转发可在「稍后发送」按工作台时区预约。服务端受理后即使退出客户端也会按队列到期执行，实际提交仍取决于服务可用性和发件权限。请在发件邮箱的「定时发送」中查看、改期、立即发送或取消。编辑沿用本机草稿，须在保有原稿的设备上「取消并编辑」，确认取消后才开放修改，再次发送需重新提交。没有本机草稿时仍能在其他已授权设备管理预约。

- `POST /api/mail/send` 可传 `scheduledAt`（带偏移的 RFC 3339 时间，未来 365 天内），与普通撤销等待 `delaySeconds` 互斥。请求键绑定首次提交的完整内容与时间。预约前完成附件校验和 MIME 生成，预约后不会依赖客户端在线或本地文件。仅受理时显示「已安排」，到期后按现有发件记录及只读对账确认结果。
- `GET /api/mail/scheduled?account=…` 按发件邮箱和当前授权返回未到期摘要，每页 50 条，后续请求携带 `cursor`。只返回主题、主送地址、附件数量、类型、时间和操作标识。不得持久化到普通离线查询缓存。
- `POST /api/mail/scheduled?account=…` 使用 `jobId`、`revision` 和 `action`（`cancel`、`sendNow` 或 `reschedule`，仅改期传 `scheduledAt`）。过期版本、任务已到期或已被领取返回 409，先刷新核对，不另发新信。公共队列管理规则见[后台任务](background-jobs.md#公共定时发送)。

### 正文、草稿和照片

- 点击回复时按当前账号、邮箱、原始线程和原邮件查找本机正式草稿，唯一匹配时继续编辑，合并会话保持当前阅读位置。多份匹配时请在草稿箱选择。转发、临时编辑和发送中的记录不会自动作为可编辑回复打开。
- 合并会话按当前原始线程成员汇总草稿，查看单个原始线程时只显示该线程的草稿。合并、解绑和拆分不改写草稿的回复目标。
- 生成引用时单独清洗原文，保留最多 128 层 DOM 嵌套，阅读视图仍限制为 48 层。原文大小、节点数、表格或嵌套超过导出上限时，禁止发送残缺引用或转发，回复可以手动选择“不附加原文”。阅读视图的截断提示不会拼入原文。
- 附带历史的回复将新正文与本次签名放在前面，分隔后用一个顶层引用容器包含归属行、完整上一封和嵌套历史。归属行按发送方配置的时区显示英文日期与时间。跟踪像素留在本次正文内。纯文本备选按引用深度加 `>`；超过 1 MiB 或格式化预算时沿用普通文本回退，不裁剪 HTML。是否折叠由收件端决定，Gmail API 的会话归组与阅读界面的折叠相互独立。

- 发信、回复和转发统一通过持久化发送意图及 MIME、RFC Message-ID、请求键、授权代次和 SENT 只读核对。已知 Gmail 接收回执独立持久化，迟到回执不受旧任务载荷覆盖；最多额外一次恢复只读核对。Gmail 可能改写 RFC Message-ID，已知 Gmail ID 与 SENT 归属是发送确认依据，实际 RFC ID 用于匹配退信。结果不明确时禁止盲目重发；详见 [后台任务](background-jobs.md)。
- 服务端提供 Gmail Drafts API 及版本校验；当前写信界面以本地草稿即时保存和提交检查点为主，并不自动将所有草稿同步到 Gmail 或其他设备。旧授权本地草稿保持原身份边界，不自动跨账号合并。页面退出时的应急草稿按服务、所有者、邮箱、草稿与原信精确匹配，未恢复的附件不得悄悄省略后发送。
- 发件人名称、Reply-To 和签名是 GetRich 发件偏好；别名列表从 Gmail SendAs 获取已验证的别名，主邮箱不是别名。选定的别名核验失败则阻止提交，不静默退回主邮箱。连接详情显示实际 OAuth scopes、授权时间、History 状态，并使用真实 getProfile 和单条 ID 列表只读测试，不发信。
- 邮箱本人头像使用现有 Google UserInfo 授权，核验 Google Subject 与邮箱；默认请求两个可拒绝的只读头像权限 `contacts.readonly`、`contacts.other.readonly`，须先在同一 Google Cloud 项目启用 People API 并登记权限，已有邮箱重新授权即可，无须解除连接。仅在邮箱实际授予相应权限时查询：先 [正式联系人搜索](https://developers.google.com/people/api/rest/v1/people/searchContacts)，再 [其他联系人列表](https://developers.google.com/people/api/rest/v1/otherContacts/list)。其他联系人只读取邮箱、照片及分页需要的元数据，按邮箱授权版本内存缓存，15 分钟按需更新，增量游标过期完整分页重建；不写入通讯录、不要求联系人写权限。联系人没有可用照片时，按公开发件域查询 DNS 的默认 BIMI 标志（子域无记录时查询公共后缀表识别的注册域），兼容此前 Google 官方公开图标。仅显示为普通品牌示意图，未验证邮件 DMARC 对齐或证书，不属于认证标识。品牌解析仅发送域名，不发送完整地址，也不使用第三方联系人头像服务；标志经服务端 HTTPS 公网 IP 固定解析、有限跳转、字节与渲染限制后转成 PNG，拒绝外部/嵌入资源及主动内容；不渲染包含滤镜、剪裁路径、嵌入字体、样式表等复杂特性的 SVG。若系统代理返回内网、保留或 Clash Fake-IP（198.18.0.0/15）等合成地址，出站保护会拒绝下载，回退首字母；不放宽校验或自行绕过本地 DNS。没有照片/品牌图则使用首字母。个人头像 URL 仅允许 Google 官方图片域。启用邮件 R2 后，头像按需下载并转为 96×96 WebP 私有缓存，通过原有受授权查询返回图片 data URL；不批量转储通讯录，旧授权失去访问资格，文件按 mail/ 30 天生命周期回收。R2 未启用时保留原有 Google URL 直连。头像缓存按工作区、邮箱、授权代次、凭据版本及地址隔离，上游错误不记作无头像；邮箱授权回调会刷新头像查询，不重载邮件历史。邮件实时提醒只复用已有头像缓存，未命中使用首字母，不等待图片网络请求。

## 图片与邮件打开跟踪

邮件 HTML 隔离渲染，正文优先，CID 和外链图按需加载，摘要不提前下载正文或图片。跟踪和外链图片相关设置遵循 [邮件归档契约](contracts/mail-archive.md)、[CID 处理](mail-cid.md) 及 [生产像素域名配置](production-https.md)。打开跟踪仅代表图片加载，不证明收件人已阅读。Gmail API 不提供对方真实已读回执。

已发送列表和阅读区使用服务端记录的最后打开时间，按用户时区显示。通知只触发回执核对，静音、关闭通知、设备申领失败均不阻止数据更新。可见且待打开的项目通过 `GET /api/mail/tracking` 按邮箱分批核对，每次最多 50 条，只查归档数据库。首次核对后间隔从 10 秒逐步增至 60 秒，页面隐藏或离线时暂停，回到前台或重新联网时补查。仅在当前账号会话内存中合并较新的记录，不触发 Gmail 同步、重读正文或写入草稿。

新版客户端请求列表时发送 `X-GetRich-Mail-Identity: 1`，获得 `originalThreadIds` 和已跟踪邮件的 `trackingMessageId`。旧客户端沿用原响应。列表及阅读区按登录会话、邮箱和归档邮件 ID 共用回执，不能根据会话时间或邮件数量推断。SQLite 只提供已发送邮件的候选 ID，恢复网络后按可见范围核对。服务端返回 `pending` 或 `opened` 才显示标记，未跟踪的邮件不持续轮询。

## 运维只读核对

在已授权的部署目录使用 PostgreSQL 容器客户端，按邮箱核对同步、冷却、游标和通知状态。另可按当前版本核对与界面同口径的已归档正文数量。以下查询不读取正文、OAuth 凭据或通知原始载荷。

```sql
BEGIN READ ONLY;
SELECT a.address,
       (SELECT count(*) FROM facai.mail_message_bodies b
        JOIN facai.mail_messages m
          ON (m.workspace_id,m.account_id,m.id)=(b.workspace_id,b.account_id,b.message_id)
        WHERE (b.workspace_id,b.account_id)=(a.workspace_id,a.id) AND m.deleted_at IS NULL
       ) AS archived_body_count,
       s.sync_status, s.history_id,
       s.observed_latest_history_id, s.bootstrap_live_history_id,
       s.last_history_sync_at, s.watch_expiration, s.cooldown_until
FROM facai.gmail_mailbox_sync s
JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(s.workspace_id,s.account_id)
WHERE a.connector='gmail' AND a.disconnected_at IS NULL;
SELECT email_address, status, count(*), max(received_at), max(processed_at)
FROM facai.gmail_pubsub_notifications GROUP BY email_address,status;
ROLLBACK;
```

0129 及之后的数据库还可以读取 `gmail_mailbox_sync.provider_messages_total` 和 `provider_total_checked_at` 作为 Gmail 总量及观测时间。正文入库计数使用同工作区和邮箱下的 `mail_message_bodies` 联接未删除的 `mail_messages`；参考 0121 批量状态 SQL（非消息行总数）。旧版本先确认迁移列存在。

旧邮件服务的历史数据、旧 SQL 与版本记录保留在 Git 历史及迁移账本中；不再部署旧连接器或旧 API。升级、独立回归和真实环境验收见 [验收指南](gmail-migration-acceptance.md)。

### 邮箱同步时间展示

每个账号的 `lastSyncedAt` 是该邮箱最近一次成功提交的 History 同步时间，即使检查没有新邮件也可能更新。连接详情的 `lastReceivedAt` 是本地已完整保存且尚未被删除的最新入站邮件的 Gmail 收件日期（不含发件、草稿或只有元数据的邮件）；不是本地入库时钟，也不是推送时间。两者与已处理 History ID 独立。批量状态沿用账号范围及已有收件日期索引，不增加 Google API 调用或客户端轮询。
