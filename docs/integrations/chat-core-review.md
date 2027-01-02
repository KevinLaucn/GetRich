# Chat Core 接入核对

工作台以 `connectionId` 选择服务商和账号，用 `externalThreadKey` 确定对端。不同工作区、连接、授权代次和配置版本的分页、缓存、发送请求不能互用。同一 WhatsApp 号码即使同时出现在两种接入方式中也有各自的连接、历史和发送路径。收件箱不按品牌名称合并，不跨服务商重发。

## 渠道边界

| 接入方式 | 会话与历史来源 | 发送与回执 |
| --- | --- | --- |
| 独立站 | 本地访客会话、数据库消息与附件 | 同事务发送，访客确认和客服内部标读分开 |
| Facebook Messenger | 官方 API 按需分页，Webhook 补充变更 | 同一主页回复，投递按消息和水位，已读按水位 |
| Instagram | 官方 API 会话分页，按需同步最近 20 条详情，PostgreSQL 加密保存已取得的正文并分页读取 | 同一专业账号回复，已读按消息 ID，不推断未读数 |
| WhatsApp Cloud API | 从验签入站和本系统已获受理的发送开始，在 PostgreSQL 分页 | 同一 Phone Number ID 回复，按 wamid 记录发送、失败、送达和已读 |
| 微信 Bot | iLink 长轮询写入本地文本历史，游标、消息和任务同事务提交 | 仅私聊文本，使用当前绑定的回复上下文，不推断未读或送达 |
| 已有 Zernio 连接 | 使用原服务读取 Facebook、Instagram、WhatsApp 活跃与归档页 | 仍由原服务发送及处理回执，保留旧版兼容链路 |

Threads 的公开帖子和回复不进入私信收件箱。各渠道能力由 `chat_provider_policy` 声明，工作台沿用统一的 [聊天会话契约](../contracts/chat-conversations.md)。没有相应能力的连接不显示该操作。

## 连接、同步与附件

- `ChatCoreService` 读取已绑定连接，`routing` 同时核对 provider、channel 和 integration ref。操作前后核对授权及配置版本。连接被停用或换代后，旧请求不能继续使用新授权。
- 经验证的 Webhook 进入统一回执、状态合并和通知队列。状态更新递增连接的 `changeRevision`，前台通过 SSE 或目录变更长轮询按连接刷新。通知开关不影响数据同步。浏览器仅在当前登录范围内复用历史内存缓存。
- 独立站与 WhatsApp Cloud 的已加载历史页通过 `trackedUnread` 对账，避免其他窗口标读后旧页仍显示未读。微信和 Cloud 共用本地消息分页，按时间与 UUID 排序，仅显示公开消息。
- 媒体复用 Chat Core 的私有对象存储、格式检查、上传限制和清理机制。Cloud 的入站媒体 ID 按连接和授权代次加密，后台用原号码对应的凭据获取，前端不直接获取 Graph 地址。媒体受存储配置、平台可用期和授权代次限制，不能据本地正文推断文件永久可用。

## WhatsApp Cloud 的业务规则

1. 绑定核对 WABA 与 Phone Number ID。待验证连接仅能从配置入口向指定测试收件人发送审批通过的模板。首个匹配当前配置的已验签消息或状态事件可确认连接。这里的测试流程不代表获批 Tech Provider、生产接入或 Coexistence。
2. 对端使用渠道返回的号码或业务范围内的用户 ID（BSUID），不凭姓名猜测关联。若同一状态同时携带两种标识，分别按对应线程和 wamid 校对状态，不创建第二个会话、消息或通知。参见 [Meta 消息 Webhook](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages) 和 [状态字段](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status)。
3. 仅当前授权收到的客户入站可开启 24 小时普通回复窗口。历史回读、重复事件、已发模板、回执和上一次授权留下的记录不能开启窗口。重新绑定同一号码保留正文与已有投递结果，当前授权可读同一账号已经保存的媒体原件。旧授权的临时来源和回复上下文不复用。
4. 模板和普通回复共用持久化发送意图。发出前核对账号、版本、目标和内容摘要。相同请求已受理则复用结果，结果未知时不自动重发、不切换服务商。只有收到真实 wamid 才记录已受理的出站历史。状态可早于发送响应，迟到的低级别回执不能覆盖已读。
5. 模板发送意图使用配置的测试收件号码，历史和状态使用平台实际返回的 wa_id。有 wamid 但仍在等待平台审核的消息显示待发送。结果不明时需人工核实，最近一次尝试满 60 秒才可核销，核销不会发消息或伪造平台回执。
6. 客服标读向平台提交已查看的最新入站 wamid。确认后再次核对会话头，期间到达的新消息不会被原有回执清零。此操作和对方是否读过我方消息相互独立。

## 本地验收入口

- 使用一次性 PostgreSQL 运行 `app/backend/tests/run-rust-postgres.sh` 的 Chat Core 用例。重点检查待验证模板、重复请求、先回执后响应、号码隔离、乱序入站、授权换代和标读竞争。
- `node scripts/browser/chat-workspace-unified.mjs --chat-sync` 通过合成接口检查多个工作区、同页多连接、已读状态和已加载旧页的未读更新。
- 真实 Meta 测试号、模板审批、设备回执、媒体地址及生产账号需要单独授权联调。模拟服务无法证明供应商已授权。
