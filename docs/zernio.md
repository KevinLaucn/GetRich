# Zernio 接入

以下为保留接入的操作说明。默认构建暂时隐藏 Zernio 的服务连接、渠道设置和配置入口，既有账号仍按原路由工作。需要恢复旧设置界面时，构建前显式设置公开的前端标志 `VITE_GETRICH_ZERNIO_SETTINGS=1`，删除该标志并重新构建即可再次隐藏。此标志不控制后端服务或切换账号，不含凭据。旧版展示与默认展示分别执行浏览器回归。官方 WhatsApp 接入见[独立说明](integrations/whatsapp.md)。

用真实模式下的管理员账号进入「设置 → 服务连接 → 通信跟社媒 → Zernio → 配置」。API Key 可从 [Zernio 控制台](https://zernio.com) 获取，建议申请只读权限并限制到需要的 Profile。

1. 填入 API Key，点击「测试连接」。测试只读取该 Key 可访问的账号状态，不修改已保存配置，也不向社媒发消息。
2. 点击「保存配置」。后端验证凭据，再加密写入 PostgreSQL。下次打开默认只显示已保存状态；管理员点眼睛可临时查看。普通更换不需要修改 Compose 或重启。
3. 已在 Zernio 授权的账号无需再次授权。「设置 → 渠道」按平台显示 WhatsApp、Instagram、Facebook 的真实授权状态，数据来自同一次分页账号列表查询。只返回各平台的计数，不返回账号 ID、号码、凭据或消息；共享沙盒账号不计入。

后台使用 [Zernio REST API v2](https://zernio.com/openapi-v2.json)。权限、工作区计费限制与暂时不可达有各自的检测状态，不能当作账号未授权。Codex MCP OAuth 与应用的 API Key 无关。

升级现有部署时，用[一次性凭据导入](production-https.md)保留已有 Key；导入不覆盖数据库中更新过的配置。本机需要真实集成时，用 Rust 应用和隔离的 PostgreSQL；纯前端预览不读取真实凭据。

## 聊天收件、回复与推送

「已授权」仅代表 Zernio 已连接账号。在「设置 → 渠道 → 聊天收件账号」绑定 WhatsApp、Instagram 或 Facebook 后，才能在真实模式下查看会话。切换 API Key 会清除旧绑定。Key 必须能访问所选账号、私信及相应账户权益。进页面或点击刷新仍可拉取最新会话，未配置 Webhook 并不妨碍手动读取。

- 回复当前未归档的会话时使用 v2 `POST /messages`。发送前在服务端核验账号和会话归属，统一和兼容回复接口共用 Chat Core 的发送记录和幂等键。未确认的发送先刷新核对，安全重试使用原编号。已送达、已读或失败取自平台历史和回执。列表保留平台返回的完整未读数，字段缺失时按未知处理。
- [聊天附件](contracts/chat-conversations.md#聊天附件)通过统一发送入口传附件 ID。服务端按渠道使用 `attachmentUrl` 和 `attachmentType`，与文字分开发送。Facebook、Instagram 的来源失效时按会话、消息及附件序号尝试更新下载地址。需要外部查看的内容不在工作台直接打开。
- 按 [v2 OpenAPI](https://zernio.com/openapi-v2.json) 的 `replyTo` 传 Facebook 或 WhatsApp 的平台消息 ID。Instagram 不显示发送引用。`quickReplies` 上限为 Facebook、Instagram 各 13 个，WhatsApp 3 个。入站点选只解析平台提供的已识别 metadata 字段，真实账号的字段形状待验收。
- 读取历史使用 `include=metadata`。标读调用 `POST /conversations/{id}/reads` 并带 `accountId` 和 `sendReceipt=true`。平台可能返回 `receiptSent=false`，不能据此推断客户已读。详见[聊天互动契约](contracts/chat-conversations.md#引用快捷回复与已读)。
- WhatsApp 普通回复受客户最后一次入站后的 24 小时服务窗口约束，超时应使用经批准的模板。本版不提供主动开聊、模板编辑或批量发送。

### 配置生产 Webhook

1. 先按序执行项目迁移，包括 `0034_social_inbox_webhook_receipts.sql`、`0168_chat_changes_and_delivery.sql`、`0169_chat_media.sql` 和 `0170_chat_interactions.sql`，再启动镜像。对外 HTTPS Origin 经现有反向代理把 `POST /webhooks/zernio` 送到 GetRich 应用，不增加容器。
2. 在「设置 → 服务连接 → Zernio → 配置」复制显示的 Webhook 地址，用 Zernio **v2** 的 `POST /webhooks` 创建一个端点，订阅 `message.received`、`message.sent`、`message.delivered`、`message.read`、`message.failed`，可按需再订阅 `message.edited`、`message.deleted`、`message.played` 或 `message.held`。可在 Zernio 用绑定账号限制通知范围；扩大绑定后同步调整该范围。接口创建返回的签名密钥是 **Webhook Secret**，不是 API Key。
3. 将签名密钥粘到 GetRich 的 Zernio 配置里并保存。在 Zernio 触发测试投递，再点击 GetRich「刷新投递状态」。测试通过不等于已收到真实消息。仅已绑定账号的真实事件使聊天刷新，打开聊天页时约每 8 秒检查一次轻量事件状态；新正文仍从 Zernio 读取。列表刷新和通知入队属于不同链路：已绑定账号的入站消息可创建统一通知事件，入队成功不代表设备已经显示；生产后台 Web Push 仍受 [通知边界](architecture.md#通知边界) 限制。Instagram 的陌生人请求可能未同步，不能把空列表当作没有请求。
4. 若以前用 v1 配过，需新建 v2 端点，不能修改旧端点把它变成 v2；旧端点是否停用由管理员决定。v2 使用 Standard Webhooks 签名，支持 Zernio 生成的 `whsec_` 密钥。系统校验时间戳和原始正文，并对重投去重。回执表只保存事件 ID、来源账号及接收时间；通知事件可包含安全裁剪的发件人和短摘要，不保存完整私信正文或原始载荷；轮换签名密钥后测试和真实投递状态重新计算。

厂商固定版本技能曾写消息事件只能收 v1，但[当前 v2 OpenAPI](https://zernio.com/openapi-v2.json) 已列出 `message.*`，本项目以当前契约为准。
