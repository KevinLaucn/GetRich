---
name: facai-mail-deploy
description: 部署或验收搞钱办的邮件服务，涉及服务器、Docker Compose、Nylas Webhook、邮件队列、后台增量和对账时使用。
---

# 搞钱办 · 邮件部署

1. 先读 [Nylas Webhook 部署说明](../../../docs/nylas-webhook.md)，以该文档为准；需要查 Nylas API 时再读上游 `nylas-api` 技能。部署说明与项目规则不要写入上游技能。
2. 上线前核对目标服务器、同一构建版本、数据库迁移、独立角色与私有密钥文件。只把 `/webhooks/nylas` 暴露给 Nylas，绝不为此开放本机 4178、数据库或其他邮件 API。
3. 按部署说明依次完成 HTTPS 验证、控制台事件配置和 Webhook Secret 注入。Webhook 启用后仍保留定时增量与对账；不要把开发预览和独立同步进程同时开在同一个部署里。
4. 用经授权的测试邮箱验证「已验签 → 已入队 → 已消费 → 邮件已落库」。不能只检查 HTTP 健康或挑战通过。没跑真实投递时，明确标记为未验收；不要把密钥、邮件正文或原始通知写进日志。

5. 配置浏览器后台通知时，依 [邮件 Web Push](../../../docs/mail-web-push.md) 验收设备权限与关闭标签页的实际投递；不把 Webhook 验收当成系统通知验收。
