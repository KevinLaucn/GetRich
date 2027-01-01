---
name: getrich-zernio-inbox
description: 维护搞钱办的 Zernio 私信、回复、Webhook 和渠道状态；先核对实时 v2 契约，再在隔离环境验收。
---

# 搞钱办 Zernio 私信

默认构建隐藏 Zernio 设置。按[接入说明](../../../docs/zernio.md)分别验收默认渠道与显式恢复旧设置的构建。官方 WhatsApp 与原服务各自独立，不能借用对方授权、复用对方回执或自动迁移账号。

定位本地实现时，有索引先用 [CodeGraph](../../../docs/development.md#codegraph) 查 Webhook 处理函数、会话更新与界面调用方。跨服务边界核对事件类型和实际路由。

1. 读项目 [Zernio 接入说明](../../../docs/zernio.md) 和仓库固定版本的 [官方 Zernio 技能](../zernio-api/SKILL.md)，再核对厂商当天发布的 [v2 OpenAPI](https://zernio.com/openapi-v2.json)：重点核对 `/accounts`、`/conversations`、`/messages`、`/webhooks` 和 `message.*` schema。厂商旧技能关于「消息事件只能走 v1」的说明已落后于 v2 契约；不要混用 v1 的端点、payload 或 `X-Zernio-Signature`。
2. Zernio 授权、搞钱办绑定、消息读取权限、Webhook 测试成功和收到真实事件要分开判断。仅对管理员在当前 Key 下显式绑定的账号操作；切换 Key 清旧绑定。发送前验证会话确属该账号和平台。
3. Webhook v2 验证原始请求体、`webhook-id`、`webhook-timestamp`、`webhook-signature`。测试事件单独记，不当成真实消息；按签名密钥代次和事件 ID 去重，回执只存元数据；已绑定账号的入站通知事件可存有界发件名与摘要，不存完整正文或载荷。正文仍经授权实时读取，入队不代表设备投递。
4. 回复用 v2 `POST /messages` 和幂等键；同一条原文的不确定重试沿用该键，绝不自动重发。超出 WhatsApp 回复窗口的模板消息与主动开聊另有权限和用户交互边界，不能用普通文本硬发。
5. 验收时模拟签名正确、篡改、过期、重复、未绑定账号、同文重试、跨账号和窗口关闭。除非另有授权，不创建生产 Webhook、不读取生产私信、不发送真消息。配置页和消息页的手动验收步骤见部署说明。
