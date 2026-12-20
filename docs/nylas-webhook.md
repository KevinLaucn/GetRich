# 部署 Nylas 邮件 Webhook

搞钱办用 PostgreSQL 持久保存 webhook 事件，不需要 Redis。生产环境的 webhook 接收和邮件同步都在统一 Rust 应用内运行，但分别使用接收数据库角色、同步数据库角色和有限权限。启用它们不需要新容器、端口或 Compose profile。

## 启用与验收

1. 按[生产部署说明](production-https.md)启动应用，用管理员账号进入真实数据模式，从「设置 → 集成 → Nylas → 配置」填写区域、应用 ID 和 API Key。先「测试连接」再保存；在 Nylas 中登记界面显示的 OAuth 回调，并单独授权测试邮箱。收信入口只处理本应用身份下、已绑定的邮箱。接收与同步的独立 PostgreSQL 角色已由启动任务配置。
2. 在现有 HTTPS 反代中，将正式域名下的 **`/webhooks/nylas` 精确路径**转给同一个应用。保留原始 Host、请求体和 `X-Nylas-Signature`；不重写 JSON、不解压、不记录请求体和查询参数。不关闭工作台登录保护。
3. 在 Nylas 配置中打开「接收 Nylas Webhook」，然后在 Nylas 控制台登记 `https://你的正式域名/webhooks/nylas`，订阅 `message.created`、`message.updated`、`message.deleted`。Nylas 可以用 GET 做挑战验证；没有签名密钥时，接收端拒绝 POST、不入队。
4. 将对应目标的 **Webhook Secret（不是 API Key）**和通知目标 ID 填到同一个 Nylas 配置中，按需开启「后台增量同步」并保存。凭据由应用加密保存；不改 Compose 或长期环境文件，也无需重新创建应用容器。
5. 用经授权的测试邮箱验证「已验签 → 已入队 → 已消费 → 邮件已落库」，再测重复投递、失败重试和应用重启后的续跑。仅 GET 验证通过不代表真实投递成功。若原来有独立 worker，切换前停止旧 worker；不要让开发预览和生产同步同时消费同一数据库、同一邮箱的任务。

Webhook 和同步开关相互独立：只需要定时增量而不需要公开接收入口时，仅启用同步；只开接收而没有同步，事件可以入队但不会被同步任务消费。打开应用或只配置目标 ID 都不会自动启用这两个功能。

## 运行规则

- 接收端用原始字节计算 HMAC-SHA256 并做恒时比对；选择压缩投递时，先验签再做有上限的 gzip 解压。只落经过验证的应用、邮件对象 ID、事件类型与投递 ID 摘要；不存请求体、正文、附件内容或凭据。无关事件与未绑定的邮箱静默跳过。
- 同一邮箱的重复投递按事件 ID 去重，提交 PostgreSQL 后才回复 204；数据库不可用时返回 503，由 Nylas 重试。完成事件（含最终失败）的去重记录保留 14 天。
- 需要看到已发送邮件的退信时，在同一通知目标额外订阅 [`message.bounce_detected`](https://developer.nylas.com/docs/v3/email/send-email/#bounce-detection)。仅处理已验签、原始发件 ID 和邮箱授权可精确关联、并明确报告 SMTP 5xx 的已知硬退信类型（`mailbox_unavailable`、`domain_not_found`）；不把自动回复、临时故障或无法关联的通知标为退信，不保存收件地址、原始退信原因或正文。不改变上游已接收发送的事实、不自动重发，未收到通知也不代表已投递。能否收到通知取决于邮箱服务商是否生成退信。Nylas 的 `message.send_failed` 默认用于其原生定时发送，开启同步发送通知后也可能报告直接发送的提交失败，不是本功能的收件人退信证明。本功能不处理该事件。
- 退信可先于发送回执到达，后台为暂未匹配到发送任务的证据留 14 天关联窗口，之后每轮最多清理 500 条。已匹配的记录随发送历史保留。只开 Webhook、不运行同步任务的部署没有自动清理；维护时可通过同一现有的数据库清理函数执行。
- 后台消费有租约、防并发重复领取及失败退避。实际状态以按 ID 重新向 Nylas 读取的邮件为准，不信任通知中的正文或标志。只有已验签的该邮件删除通知或完成的全量对账同时显示该邮件缺失，并且单封查询返回 Nylas 正式的资源不存在响应，才能标记删除；代理错误页、部分缺失、不明 404 及与列表相矛盾的响应不触发删除。不会覆盖后续观察到的状态，也不硬删本地正文。
- Webhook 发来后优先处理，消费队列每秒检查。通知目标为 active 且包含上述三个邮件事件时，每轮完成后保留 5 分钟增量兜底；没有配置、目标停用/失败、事件不全或查询失败时改为 30 秒增量同步。目标状态缓存 30 秒；已有排定的任务最迟在当前兜底周期完成后采用新间隔。每日全量元数据对账和每小时缺失补拉继续保留。分页只取元数据，按邮箱和邮件 ID 检查本地完整正文，已有正文不重复下载，元数据仍刷新以跟进已读、星标和文件夹变化。
- 同步部署不会改变列表、未读数及归档总数的各自口径，见[邮件归档契约](contracts/mail-archive.md)。公网工作台使用生产会话和正式邮箱授权，不能以本机演示登录代替。
- 运维排查只看状态聚合，不在日志输出邮件、地址、原始事件或签名。示例：

  ```sql
  SELECT
    count(*) FILTER (WHERE finished_at IS NULL) AS pending,
    count(*) FILTER (WHERE finished_at IS NOT NULL AND last_error IS NOT NULL) AS failed,
    max(finished_at) AS last_finished_at
  FROM facai.nylas_webhook_jobs;
  ```

官方参考：[Webhook 设置、签名和重试](https://developer.nylas.com/docs/v3/notifications/) · [Webhook 通知及 gzip](https://developer.nylas.com/docs/reference/api/webhook-notifications/)。

## 邮箱设置里的 Webhook 状态

- 「连接详情」只在本地接收未开启且没有通知目标时显示「未配置」。已启用接收并保存签名密钥、但还没填目标 ID 时，显示「接收已启用」，不代表 Nylas 端已正常投递。可在「设置 → 集成 → Nylas → 配置」填写属于本部署的目标 ID 来查询上游状态；未填时同步仍使用 30 秒兜底间隔。填写目标 ID 本身不会在 Nylas 控制台创建目标，也不会开启接收。
- 后端通过 [Nylas 目标详情 API](https://developer.nylas.com/docs/reference/api/webhook-notifications/get-webhook-by-id/) 读取该目标的状态和邮件事件订阅。使用受限 IAM API Key 时，需要 `webhook_destinations.read` 权限。查询失败或 ID 不匹配时显示无法读取，不推断授权过期，也不读取其他目标。
- 此状态属于 Nylas 应用下的通知目标。即使目标处于启用状态，也不能证明此邮箱的通知已经成功投递或入库；仍按上面的端到端步骤验收。普通邮箱连接详情不返回目标 ID、目标 URL 或密钥；管理员在配置页可以核对保存的目标 ID，但不能取回密钥。

浏览器后台通知单独见 [邮件 Web Push](mail-web-push.md)：它在邮件已落库后才会投递，不需要额外开放本机端口。

### 本地优先读取

- 首次归档完整后，列表从 PostgreSQL 投影线程和摘要，使用按邮箱／视图隔离的分页游标；分页不会混用 Nylas 游标。首次归档未完成、或服务商特殊文件夹尚未映射时，列表沿用 Nylas 查询，不把数据不全误报成空列表。
- 线程链接、邮件摘要和已归档正文先查本地。详情过期时，可针对当前线程后台核对最近一页元数据；已保存的正文不重拉，未入库的正文在打开时读取并回存。这个短路只补差异，不用单页结果判断删除；删除仍由事件队列和后台对账确认。
- 页面收到同步完成状态后重读，不提前清空已有列表或详情。附件文件和 CID 图片仍按需读取。验证入口：隔离预览中的 `node scripts/browser/focus-audit.mjs --mail-local-refresh`。
