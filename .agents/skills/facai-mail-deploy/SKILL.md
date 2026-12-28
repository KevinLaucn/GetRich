---
name: facai-mail-deploy
description: 部署或验收搞钱办的邮件服务，涉及服务器、Docker Compose、Gmail OAuth 与 Pub/Sub Push、邮件队列、后台增量和对账时使用。
---

# 搞钱办 · 邮件部署

需要定位本地代码且有索引时，先用 [CodeGraph](../../../docs/development.md#codegraph) 查推送接收入口、入队和消费路径。部署配置与实际投递仍按下列步骤独立验收。

1. 先读 [HTTPS 生产部署说明](../../../docs/production-https.md) 与 [Gmail 迁移验收清单](../../../docs/gmail-migration-acceptance.md)，以文档和官方 Gmail REST API 契约为准。
2. 上线前核对目标服务器、不可变镜像、已应用 SQL 账本、独立数据库角色，以及按服务拆分且未纳入 Git 的私有配置文件。生产常驻 `app`、`postgres`、`redis`，Redis 故障时降级至 PostgreSQL 权威状态，镜像内 `migrate` 一次性初始化后退出。由宿主机 HTTPS 反代将精确的 `/webhooks/gmail/pubsub` 与 `/api/integrations/gmail/callback` 路径分发到同一应用，绝不为此开放应用端口或数据库。
3. 按部署说明依次完成 HTTPS 校验、Google Cloud OAuth 凭据与 Pub/Sub Topic/Subscription（含 OIDC Audience 与专用推送 Service Account）配置。邮件连接、Pub/Sub 与后台同步按实际配置分别确认，旧环境邮件开关不再导入；不要让开发、旧版和新应用一起消费同一邮箱。
4. 用经授权的测试邮箱验证「已验签 → 已入队 → 已消费 → 邮件已落库」。不能只检查 HTTP 健康。没跑真实投递时，明确标记为未验收；不要把密钥、邮件正文或原始通知写进日志。

5. 配置浏览器后台通知时，依 [邮件 Web Push](../../../docs/mail-web-push.md) 验收设备权限与关闭标签页的实际投递；不把 Pub/Sub 推送验收当成系统通知验收。
