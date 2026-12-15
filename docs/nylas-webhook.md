# 部署 Nylas 邮件 Webhook

搞钱办用 PostgreSQL 持久保存 webhook 事件，不需要 Redis。生产环境的 webhook 接收和邮件同步都在统一 Rust 应用内运行，但分别使用接收数据库角色、同步数据库角色和有限权限。启用它们不需要新容器、端口或 Compose profile。

## 启用与验收

1. 按[生产部署说明](production-https.md)启动应用。只处理当前 Nylas 应用、区域和搞钱办工作区下**已授权绑定的邮箱**。配置 `NYLAS_CLIENT_ID`、`NYLAS_REGION`、`NYLAS_API_KEY`，并分别设置接收与同步角色的独立数据库口令 `GETRICH_WEBHOOK_DB_PASSWORD` / `GETRICH_SYNC_DB_PASSWORD`。
2. 在宿主机 HTTPS 反代中，将 `GETRICH_PUBLIC_ORIGIN` 下的 **`/webhooks/nylas` 精确路径**转给同一个应用端口。保留原始 Host、请求体和 `X-Nylas-Signature`；不重写 JSON、不解压、不记录请求体和查询参数。入口独立处理鉴权，不关闭工作台登录保护。
3. 在私有 `.env` 中设置 `GETRICH_MAIL_WEBHOOK_ENABLED=1`，再从部署目录运行 `docker compose up -d --wait app`。Nylas 在回调建立时可以 GET 验证。在未配置签名密钥时，接收端拒绝 POST，不入队。
4. 在对应 Nylas 应用登记 `https://你的正式域名/webhooks/nylas`，订阅 `message.created`、`message.updated`、`message.deleted`。将 Nylas 提供的 **Webhook Secret（不是 API Key）** 写到私有 `.env` 的 `NYLAS_WEBHOOK_SECRET`，把目标标识写入 `NYLAS_WEBHOOK_DESTINATION_ID`，再设置 `GETRICH_MAIL_SYNC_ENABLED=1` 并重新创建应用：

   ```sh
   cd /opt/GetRich
   docker compose up -d --wait app
   ```

5. 在经授权的测试邮箱验证「已验签 → 已入队 → 已消费 → 邮件已落库」，再测重复投递、失败重试和应用重启后的续跑。仅 GET 验证通过不代表真实投递成功。若原来有独立 worker，切换前停止旧 worker；不要让开发预览和生产同步同时消费同一数据库、同一邮箱的任务。

Webhook 和同步开关相互独立：只需要定时增量而不需要公开接收入口时，仅启用同步；只开接收而没有同步，事件可以入队但不会被同步任务消费。打开应用或只配置目标 ID 都不会自动启用这两个功能。

## 运行规则

- 接收端用原始字节计算 HMAC-SHA256 并做恒时比对；选择压缩投递时，先验签再做有上限的 gzip 解压。只落经过验证的应用、邮件对象 ID、事件类型与投递 ID 摘要；不存请求体、正文、附件内容或凭据。无关事件与未绑定的邮箱静默跳过。
- 同一邮箱的重复投递按事件 ID 去重，提交 PostgreSQL 后才回复 204；数据库不可用时返回 503，由 Nylas 重试。完成事件（含最终失败）的去重记录保留 14 天。
- 后台消费有租约、防并发重复领取及失败退避。实际状态以按 ID 重新向 Nylas 读取的邮件为准，不信任通知中的正文或标志。删除通知须由上游 404 确认且不覆盖后续观察到的状态，只标记不硬删本地正文。
- Webhook 发来后优先处理，消费队列每秒检查。通知目标为 active 且包含上述三个邮件事件时，每轮完成后保留 5 分钟增量兜底；没有配置、目标停用/失败、事件不全或查询失败时改为 30 秒增量同步。目标状态缓存 30 秒；已有排定的任务最迟在当前兜底周期完成后采用新间隔。每日全量元数据对账和每小时缺失补拉继续保留。分页只取元数据，按邮箱和邮件 ID 检查本地完整正文，已有正文不重复下载，元数据仍刷新以跟进已读、星标和文件夹变化。
- 常规邮件列表及未读计数不在此部署中切换数据源。本机开发接口不是对外业务鉴权；公网部署搞钱办工作台本身还须做正式会话、工作区和邮箱授权。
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

- 在 `.env` 中将 `NYLAS_WEBHOOK_DESTINATION_ID` 设为**当前部署自己**在 Nylas 控制台里的通知目标 ID。更新私有 `.env` 后重新创建 `app`；变量留空时，界面显示「未配置」，同步使用 30 秒间隔。这项配置只读取状态并选择兜底间隔，不启用或修改接收端。
- 后端通过 [Nylas 目标详情 API](https://developer.nylas.com/docs/reference/api/webhook-notifications/get-webhook-by-id/) 读取该目标的状态和邮件事件订阅。使用受限 IAM API Key 时，需要 `webhook_destinations.read` 权限。查询失败或 ID 不匹配时显示无法读取，不推断授权过期，也不读取其他目标。
- 此状态属于 Nylas 应用下的通知目标。即使目标处于启用状态，也不能证明此邮箱的通知已经成功投递或入库；仍按上面的端到端步骤验收。界面不返回目标 ID、目标 URL 或密钥。

浏览器后台通知单独见 [邮件 Web Push](mail-web-push.md)：它在邮件已落库后才会投递，不需要额外开放本机端口。

### 本地优先读取

- 首次归档完整后，列表从 PostgreSQL 投影线程和摘要，使用按邮箱／视图隔离的分页游标；分页不会混用 Nylas 游标。首次归档未完成、或服务商特殊文件夹尚未映射时，列表沿用 Nylas 查询，不把数据不全误报成空列表。
- 线程链接、邮件摘要和已归档正文先查本地。详情过期时，可针对当前线程后台核对最近一页元数据；已保存的正文不重拉，未入库的正文在打开时读取并回存。这个短路只补差异，不用单页结果判断删除；删除仍由事件队列和后台对账确认。
- 页面收到同步完成状态后重读，不提前清空已有列表或详情。附件文件和 CID 图片仍按需读取。验证入口：`node --test scripts/tests/nylas-local-first.test.mjs`。
