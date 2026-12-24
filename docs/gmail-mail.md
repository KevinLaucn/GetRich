# Gmail 邮箱接入与运行说明

适用于 GetRich MAIN（v0.1.53 起）。当前邮件连接器只支持 Gmail / Google Workspace 官方 REST API；不需要第三方邮箱代理。Web 与新版 Windows 客户端共用 `/api/mail/*` 契约。其他邮箱协议未接入，不作为可授权能力展示。

## 环境与授权

- 本机使用独立的 `dev/` PostgreSQL、Redis 和 Rust 应用；仅绑定回环地址，不复用生产配置、数据库或订阅。纯 Vite 示例模式不接真实邮箱。见 [开发与验证](development.md)。
- 生产使用 [HTTPS 部署说明](production-https.md)。Google Cloud 项目启用 Gmail API，在 OAuth Web application 客户端登记实际 Origin 加 `/api/integrations/gmail/callback`；例如本机回环与生产 HTTPS 分别登记各自的准确 URL。
- 在「设置 → 服务连接 → Gmail」保存 OAuth Client ID、Client Secret；「设置 → 邮件 → 添加账户」打开 Google 授权页面。OAuth 令牌在后端以当前邮箱身份与授权代次加密保存，浏览器不接触 Token。
- Pub/Sub 推送可分阶段配置；没有完整推送参数时仍可通过 History 轮询同步。测试配置的结果分别显示实际 API 联通、Watch 注册和已验证推送，不能将结构校验视为真实连通。
- Pub/Sub Topic 和 OAuth 客户端在同一 Google Cloud 项目，授权 Gmail 系统发布者，建立带 OIDC 认证的 HTTPS Push Subscription。专用推送服务账号只用于签发 Push JWT，不需要下载服务账号私钥。完整步骤及权限见 [Gmail 验收指南](gmail-migration-acceptance.md)。

## 同步、状态和恢复

- Gmail 是外部邮件、标签、草稿和发送副本的权威；PostgreSQL 是本地归档、状态机、游标及队列的持久化权威。Redis 仅作缓存、加速与唤醒，不能替代持久化状态。
- 首次绑定先取得 Gmail `historyId` 基线，分页获取邮件（包括垃圾邮件及废纸篓），正文/元数据逐封幂等入库。历史回填与实时增量有各自断点，已入库资料立即可读。
- Push 通知不携带正文，只包含邮箱地址和变更位置；验签、校验订阅及身份后，先持久化再 ACK。后台读取 History API 按页应用变更。Push 缺失或断网时由 300 秒周期补偿；Watch 注册与续订独立于分页。单封异常进入受控修复，不跳过已处理游标或静默丢信。
- `history_id` 为已完整持久化的增量游标；`observed_latest_history_id` 为 Google 已观测目标；首次回填期间 `bootstrap_live_history_id` 记录独立实时进度。编号不连续、不代表邮件数量，也不按时间自动增加。只有已处理数据才允许推进相应游标；单封 404 不直接作为删除证据。
- 当前每个历史时间片取 25 个 ID、最多并行 3 个详情请求；按邮箱租约协调。App 重启可保留分页断点，正常恢复或等待旧租约到期（当前 180 秒）后续跑。不要人为清空租约、分页令牌或 History ID。
- 设置中的「同步中 已入库数 / Gmail 总数」分母取 `users.getProfile.messagesTotal` 的持久化观测值，不在每次浏览器轮询时请求 Gmail。总量未知或与当前本地数量不一致时不显示假百分比。历史同步完成以完整分页、修复和游标证据为准，不以两个数量相等判定。
- Gmail 429、明确配额错误和本地请求准入等待走受控退避。目前 `provider_limit` 尚不能区分上游拒绝和应用主动限速；出现「限流，自动重试」并不代表邮箱解绑或邮件丢失。用入库数量、冷却截止时间和游标推进判断恢复，禁止随意重启或解除冷却。参见 [Gmail API 配额](https://developers.google.com/workspace/gmail/api/reference/quota)。

## 发件、草稿和照片

- 发信、回复和转发统一通过持久化发送意图及 MIME、RFC Message-ID、请求键、授权代次和 SENT 只读核对。结果不明确时禁止盲目重发；详见 [后台任务](background-jobs.md)。
- 云端草稿由 Gmail Drafts API 管理，本地草稿即时保存、远端版本异步对账；旧授权本地草稿保持原身份边界，不自动跨账号合并。
- 发件人名称、Reply-To 和签名是 GetRich 发件偏好；别名列表从 Gmail SendAs 获取已验证的别名，主邮箱不是别名。连接详情显示实际 OAuth scopes、授权时间、History 状态，并使用真实 getProfile 和单条 ID 列表只读测试，不发信。

## 图片与邮件打开跟踪

邮件 HTML 隔离渲染，正文优先，CID 和外链图按需加载，摘要不提前下载正文或图片。跟踪和外链画像相关设置遵循 [邮件归档契约](contracts/mail-archive.md)、[CID 处理](mail-cid.md) 及 [生产像素域名配置](production-https.md)。打开跟踪仅代表图片加载，不证明收件人已阅读。Gmail API 不提供对方真实已读回执。

## 运维只读核对

在已授权的部署目录使用 PostgreSQL 容器客户端，按邮箱统计过去的入库量、冷却状态和游标。以下查询不读取正文、OAuth 凭据或通知原始载荷。

```sql
BEGIN READ ONLY;
SELECT a.address, s.sync_status, s.history_id,
       s.observed_latest_history_id, s.bootstrap_live_history_id,
       s.last_history_sync_at, s.watch_expiration, s.cooldown_until
FROM facai.gmail_mailbox_sync s
JOIN facai.mail_accounts a ON (a.workspace_id,a.id)=(s.workspace_id,s.account_id)
WHERE a.connector='gmail';
SELECT email_address, status, count(*), max(received_at), max(processed_at)
FROM facai.gmail_pubsub_notifications GROUP BY email_address,status;
ROLLBACK;
```

旧邮件服务的历史数据、旧 SQL 与版本记录保留在 Git 历史及迁移账本中；不再部署旧连接器或旧 API。升级、独立回归和真实环境验收见 [验收指南](gmail-migration-acceptance.md)。
