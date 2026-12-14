# 部署 Nylas 邮件 Webhook

搞钱办用 PostgreSQL 存事件队列，不需要 Redis。公网只接 Nylas Webhook；邮箱页面、写入 API 和 PostgreSQL 保持现有隔离，不因为配置 Webhook 提升访问权限。

## 用服务器启用

1. 从模板准备编排、环境文件和持久数据库，配置已有 Nylas 应用的 `NYLAS_CLIENT_ID`、`NYLAS_REGION`、私有 `NYLAS_API_KEY_SOURCE`。新部署需要应用迁移、初始化工作区并完成实际邮箱授权；**只处理该 Nylas 应用和区域下已绑定的搞钱办工作区邮箱**。
2. 为 `FACAI_WEBHOOK_DB_PASSWORD_SOURCE`、`FACAI_SYNC_DB_PASSWORD_SOURCE` 指定两个不同的仓库外私有文件，并与应用原有的数据库密钥分开。将 `GETRICH_IMAGE` 固定到 [同一个发布镜像](development.md#github-自动构建镜像)，安装数据库迁移、配置专用角色，再单独启动接收端（还不启动应用或同步进程）：

   ```sh
   scripts/facai-db.sh migrate
   scripts/facai-db.sh webhook-roles
   docker compose --profile mail-webhook pull --policy always mail-webhook mail-worker
   docker compose --profile mail-webhook up -d --no-build mail-webhook
   ```

3. 配置 HTTPS，只将精确路径 `/webhooks/nylas` 反代到服务器 `127.0.0.1:4182`。反代须保留原始请求体和 `X-Nylas-Signature`，不解压、不重写 JSON、不记录请求体。不要反代 4178 的其他 API，也不要发布数据库端口。示例（填到现有 HTTPS 虚拟主机，TLS 由运维配置）：

   ```nginx
   location = /webhooks/nylas {
       client_max_body_size 1m;
       proxy_pass http://127.0.0.1:4182;
       proxy_read_timeout 15s;
       access_log off;
   }
   ```

4. 在 Nylas 控制台为该应用创建通知目标 `https://你的域名/webhooks/nylas`，订阅 `message.created`、`message.updated`、`message.deleted`。不要额外开 cleaned 或 tracking 事件。GET 验证在没有签名密码时也可完成；这一阶段接收端对 POST 返回 503，**不会收下未验签的事件**。创建后将 Nylas 给出的 **Webhook Secret（不是 Nylas API Key）** 写入权限为 0600 的私有文件，设置 `NYLAS_WEBHOOK_SECRET_SOURCE`，让文件对 Compose 中配置的运行用户可读，然后重新创建接收端并启动后台同步：

   ```sh
   docker compose --profile mail-webhook up -d --no-build --force-recreate mail-webhook mail-worker
   ```

5. 用测试邮箱新增一封邮件，确认 Nylas 控制台投递成功、队列被消费、PostgreSQL 已有对应邮件。观察重试数、未完成数量和最近运行时间。生产部署与本机预览在同一数据库上做演练时，关闭 `FACAI_LOCAL_MAIL_SYNC`，避免重复运行定时扫描；部署的 `mail-worker` 自己负责补历史、增量与对账。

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

- 在 `.env` 中将 `NYLAS_WEBHOOK_DESTINATION_ID` 设为**当前部署自己**在 Nylas 控制台里的通知目标 ID。已有自定义编排时将该变量传给 `app` 和 `mail-worker`，再重新创建对应服务；变量留空时，界面显示「未配置」，同步使用 30 秒间隔。这项配置只读取状态并选择兜底间隔，不启用或修改接收端。
- 后端通过 [Nylas 目标详情 API](https://developer.nylas.com/docs/reference/api/webhook-notifications/get-webhook-by-id/) 读取该目标的状态和邮件事件订阅。使用受限 IAM API Key 时，需要 `webhook_destinations.read` 权限。查询失败或 ID 不匹配时显示无法读取，不推断授权过期，也不读取其他目标。
- 此状态属于 Nylas 应用下的通知目标。即使目标处于启用状态，也不能证明此邮箱的通知已经成功投递或入库；仍按上面的端到端步骤验收。界面不返回目标 ID、目标 URL 或密钥。

浏览器后台通知单独见 [邮件 Web Push](mail-web-push.md)：它在邮件已落库后才会投递，不需要额外开放本机端口。

### 本地优先读取

- 首次归档完整后，列表从 PostgreSQL 投影线程和摘要，使用按邮箱／视图隔离的分页游标；分页不会混用 Nylas 游标。首次归档未完成、或服务商特殊文件夹尚未映射时，列表沿用 Nylas 查询，不把数据不全误报成空列表。
- 线程链接、邮件摘要和已归档正文先查本地。详情过期时，可针对当前线程后台核对最近一页元数据；已保存的正文不重拉，未入库的正文在打开时读取并回存。这个短路只补差异，不用单页结果判断删除；删除仍由事件队列和后台对账确认。
- 页面收到同步完成状态后重读，不提前清空已有列表或详情。附件文件和 CID 图片仍按需读取。验证入口：`node --test scripts/tests/nylas-local-first.test.mjs`。
