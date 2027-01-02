# Meta 官方渠道能力与验收边界

本表对应当前实现。应用配置、授权与停用流程见 [Meta 集成](meta.md)，通用合约见 [Chat 会话](../contracts/chat-conversations.md)。官方平台能力、应用实际获批权限、本站已接入功能分开核对。以下映射可用本地合成数据验证，真实账号仍需独立验收。

## 账号与授权

| 产品 | 账号来源与访问边界 | 本站接入 |
| --- | --- | --- |
| Facebook Messenger | [用户授权](https://developers.facebook.com/documentation/facebook-login/guides/advanced/manual-flow)，`pages_show_list`、`pages_read_engagement`、`pages_manage_metadata`、`pages_messaging` | 换码时使用与登录一致的回调，再换长期用户令牌。从 `/me/accounts` 分页选有 MESSAGING 任务的主页。每个 Page 用自己的 Page Token 探测会话并订阅。应用订阅成功不能证明主页授权。 |
| Instagram 专业账号 | [Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started) 的专用配置，至少 [instagram_basic 和 instagram_manage_messages](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions) | 用 Meta 应用凭据直接换 BISU，按官方第 5 步参数请求，核对应用、期限、权限、授权资产。`/me` 是系统用户，读取 `client_business_id` 后从 `/me/assigned_instagram_accounts` 分页取 `id,username`。逐账号探测、订阅。使用 [Unified Login 的 Graph 主机与账号 ID](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide)。 |
| Threads | [threads_basic](https://developers.facebook.com/documentation/threads/get-started/get-access-tokens-and-permissions)，只绑定一个账号 | 短令牌返回的数字 `user_id` 用整数保留精度。换长期令牌后用 `/v1.0/me?fields=id,username` 核对身份。仅在未过期、签发满一天且剩余不超过七天时[续期](https://developers.facebook.com/documentation/threads/get-started/long-lived-tokens)。[公开帖子和回复](https://developers.facebook.com/documentation/threads/overview)为独立能力。当前未接入发布、评论或私信，不创建聊天连接或虚构已读状态。 |

Instagram 还要确认 [Allow access to messages](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/eligibility-and-troubleshooting)。接入非应用角色的客户须核实 Live、审核和相应 Advanced Access；测试账号验证不能代替这些条件。

## Chat Core 映射

| 环节 | Facebook Messenger | Instagram Unified Login |
| --- | --- | --- |
| [会话](https://developers.facebook.com/documentation/business-messaging/messenger-platform/conversations) | Page + PSID。按 `after` 续页，`unread_count` 缺失时未知 | IG 账号 + IGSID。会话按 `after` 续页，未读数未知。不能据此推定已读 |
| 参与人信息 | [PSID](https://developers.facebook.com/documentation/business-messaging/messenger-platform/identity/user-profile) 的 `id,first_name,last_name,profile_pic` | [IGSID](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api/user-profile) 的 `name,username,profile_pic` |
| [历史消息](https://developers.facebook.com/docs/graph-api/reference/message/) | 会话 `/messages` 按游标续页 | [仅最近 20 条有详情](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/conversations-api)，更早的正文从已保存历史翻页，无法回填仅有 ID 的消息 |
| [发送](https://developers.facebook.com/documentation/business-messaging/messenger-platform/send-messages) | `/{page-id}/messages`，`recipient.id=PSID`、`messaging_type=RESPONSE` | `/{ig-user-id}/messages`，`recipient.id=IGSID`。不套用 Page 参数 |
| 附件发送 | 图片、音频、视频，另可发 PDF、TXT、ZIP | 图片、音频、视频，关闭通用文件 |
| [消息事件](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks/webhook-events/messages) | `messages`、`message_echoes` | [messages](https://developers.facebook.com/documentation/instagram-platform/webhooks/examples) 含回声和删除，忽略 `is_self` 测试消息 |
| 客户端送达 | [message_deliveries](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks/webhook-events/message-deliveries) 同时采用 `delivery.mids[]` 与严格早于 `delivery.watermark` 的累计范围 | [当前订阅字段](https://developers.facebook.com/documentation/instagram-platform/webhooks/fields)无同等独立送达证据，不推算 |
| 客户已读 | [message_reads](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks/webhook-events/message-reads) 使用不晚于 `read.watermark` 的累计范围 | `messaging_seen` 的 `read.mid`，只更新对应消息 |
| 坐席标读 | [Sender Actions](https://developers.facebook.com/documentation/business-messaging/messenger-platform/send-messages/sender-actions) | 按 [Instagram 标读说明](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api/sender-actions) 和 [标读请求示例](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/sender-actions) 组合 Unified Login 的账号路径，实际 BISU 应答仍待官方测试账号核实 |

- 会话、历史、回复和状态按连接与授权代次隔离。用已核实的双方参与人解析 Graph 会话 ID。不同服务商即使显示同一品牌也不自动迁移、重发或切换。关闭官方渠道后仍须单独处理平台侧权限和路由。
- 历史读取 `id,message,from,created_time,attachments,reply_to,is_unsupported`。用 `reply_to.mid` 恢复引用，`quick_reply.payload` 来自事件。保留有效正文，对不支持的空内容给出提示。发送者无法核对时隐藏正文和附件。仅使用受信来源，`image_data.width/height` 仅作为有界元数据。
- 仅在标准回复窗口内回复已有会话。不自动申请或使用 Human Agent 延长窗口。按能力允许文本引用、最多 13 个文本快捷选项。存储启用时每次可单发一个附件。本站上限 10 MiB，JPEG/PNG 5 MiB，音频 MPEG/MP4，视频 MP4。平台还可能按编码和账号权限拒绝。
- 发送请求被接受、平台回声、送达和已读分别核对。标读仅在聚焦、可见且滚至底部时请求。服务端复核最新入站 ID 后只发 `recipient` 和 `sender_action=mark_seen`。标读不会把坐席发出的消息标成客户已读。
- 标读复用 Graph 错误分类。非临时错误码 `190` 由 Chat Core 按原授权版本处理失效；网络中断、接收人不匹配或单独的 HTTP 403 不作为授权撤销依据。
- 当前订阅不包含消息编辑、表情回应、转交或回传按钮事件。未实现主动发起私信、平台会话归档、远程更改默认接收方。若同一资产另接了服务商，先在平台确认 Conversation Routing 和默认接收方，同一事件从两条连接进入仍可能分别通知。

## 联调清单

1. 逐渠道验证启停、授权、账号枚举、账号订阅和真实验签。核对令牌异常时仅有渠道、步骤、类别及数字状态，日志不含令牌、查询串和响应正文。
2. 用已授权的测试账号分别验证跨页、历史引用、媒体、快捷回复、多个回执同批送达、重复回调、撤销或删除、多窗口同步。确认业务账号切换与暂停不会让其他渠道代发。
3. 真机检查 Instagram 的 BISU 标读响应、最近 20 条边界与账号权限，Threads 仅检查配置、授权、续期、暂停和断开。本地合成服务无法验证平台审核、真实分发或授权资产。
