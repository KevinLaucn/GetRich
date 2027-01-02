# 聊天会话接入与后续数据模型

[微信 Bot](../wechat-ilink.md) 的私聊文本由 iLink 长轮询接收。微信会话的外部线程键使用连接内的本地会话 UUID。微信读取本机接入后保存的文本历史，增量同步无需 Webhook。

范围：独立站实时聊天与社媒沟通。邮件使用自己的线程契约，不并入这里。当前页面的 `LT-001`、`LT-IG-01` 是前端演示记录键，不能当作正式接口、路由或数据库标识。

聊天页「全部渠道」始终显示。真实模式下，其他页签由管理员在「设置 → 渠道 → 聊天收件账号」绑定的账号驱动，不从模拟数据、消息条数或 Zernio 授权计数推断。没有消息的已绑定渠道仍显示；移除后，当前页签不再可用时回到「全部渠道」。

真实聊天工作区使用统一连接、会话、消息及发送接口。Zernio v2 保留现有账号、活跃/归档分页及旧客户端兼容入口；配置写入与目录投影同事务提交，旧版配置在启动时受控补齐，公共连接目录不持有 Zernio 配置写锁或执行投影写入。Meta 直接接入与网站原生连接按相同公共契约独立路由，实际能力和授权状态决定是否展示操作。不同连接中的相同外部 ID 不合并。Facebook 与 Zernio 的历史按需回源。Instagram 结合官方近期详情、签名事件和发送结果保留消息历史。独立站、微信、WhatsApp Cloud 使用 PostgreSQL 本地历史，详见 [Chat Core 对接核对](../integrations/chat-core-review.md)。真实 Meta 授权、独立站外部 Widget 联调仍需单独验收，不能根据连接记录或接口存在判断服务上线。

已打开的会话可在当前登录会话内先复用正文内存缓存，按服务入口、登录者、数据模式、账号和会话隔离，不写入浏览器持久化缓存。收到更新时只校对头部、保持此前已加载的历史分页；切换授权范围时不得沿用旧历史。长历史复用共享虚拟列表，输入框的草稿更新不重绘聊天记录。

管理员绑定以配置版本比较后保存。站内消息读取校验工作区、连接、授权代次、会话及实际账号，拒绝跨账号响应；用加密保存的服务凭据执行限定读取和已支持的回复。停用账号阻止新请求，读取期间变化的配置不得返回旧数据。验签 Webhook 的回执与通知任务一起提交；网站访客消息也与回执和通知同一事务提交，失败不提前承认事件。提交后失效对应连接缓存。旧 Zernio 回执/兼容路由继续承担已有 v2 事件的唯一去重职责，统一入站回执按 Provider、连接授权代次与事件标识隔离。已提交的统一回执重播只重做缓存校正，不重复创建通知；稳定消息通知去重键与授权代次分离，后台任务去重记录覆盖通知摘要清理后的重投。通知只保存必要短摘要，不保存完整原始载荷，实际设备投递遵循 [通知边界](../architecture.md#通知边界)。

## 工作台同步与消息状态

- 真实模式用连接目录中的可用连接填充渠道栏。Instagram 优先使用账号名，WhatsApp 优先使用接口提供的号码，Facebook 优先使用主页名。拿不到号码时使用已有账号标签，不推算号码。筛选、翻页和回复以连接标识定位，重名或跨服务商的账号保持独立。旧绑定保留已存标签，下次更新绑定时使用新规则。
- 迁移 `0175_chat_thread_stars.sql` 保存工作区的会话星标。管理员通过 `POST /api/account/chat/connections/star` 提交 `connectionId`、`authGeneration`、`configurationRevision`、`externalThreadKey` 和布尔值 `starred`。添加前经适配器核对会话归属，不提交已读回执。重复设置相同状态不会重复写入。星标按工作区、连接、授权代次和会话键摘要隔离，变更时在同一事务推进连接版本。列表在读取供应商页面缓存后批量合并 `starred`，不会修改平台收藏或 CRM 联系人。星标筛选和搜索作用于已加载页，可继续加载更多。

- 迁移 `0168_chat_changes_and_delivery.sql` 为每条连接记录单调递增的 `changeRevision`。站内新消息、有效标读和社媒发送结果或验签事件在原事务内更新。完整正文仍由各自数据源负责。远端状态按工作区、连接、授权代次及会话隔离，保存消息摘要键、状态、删除标识、回执水位、回复时限及加密的互动字段。
- 提交后通过现有事件总线发出工作区变更提示。浏览器前台 SSE 的 `chat.changed` 只带 `invalidate`。没有前台流时，工作台使用已认证的 `POST /api/account/chat/connections/changes`，首次传空对象取得 `cursor`，之后携带上次的值，最多等待 12 秒。它只比较目录快照，不是消息分页游标。客户端重新拉目录、按变更连接刷新会话及打开的历史，保留前台恢复和定时回源。关闭通知不影响同步。
- 计数以独立站与 WhatsApp Cloud 数据库、Facebook `unread_count` 或 Zernio `unreadCount` 为准，不叠加 Webhook 数量。缺字段及当前 Instagram 直连返回 `unreadCountKnown=false`，兼容数值不可当作零展示。行和联系人显示已知未读消息数，导航统计已加载的未读会话。对方已读回执不改变客服未读数。独立站与 WhatsApp Cloud 标读不改变会话顺序，已翻页的工作台可在首页请求中通过 `trackedUnread` 分批校对已加载的未读会话，每次最多 1000 个。响应 `unreadCounts` 仅返回当前连接和归档范围内的计数。
- Facebook 投递同时接收消息 ID 和同一参与者的毫秒时间水位（严格早于），已读水位包含边界。WhatsApp Cloud 按同一号码连接、对端和 wamid 关联，Instagram 已读按 `read.mid`，Zernio 按会话和消息 ID。只对匹配的出站消息合并投递状态，已读不能被迟到的已发送覆盖。删除标记优先，人工核对发送结果不能替代送达证据。

## 引用、快捷回复与已读

先应用 `0170_chat_interactions.sql`。工作台使用连接能力 `quoteReply`、`quickReplyLimit`、`markSeen`、`internalMarkRead` 和每条消息的 `canQuote`。旧服务未给新能力时不开放对应操作。

| 连接 | 发送引用 | 文字快捷选项上限 | 客服已读 | 对方已读依据 |
| --- | --- | ---: | --- | --- |
| 独立站 | 同会话可见消息 UUID | 13 | 本地游标 | 访客主动确认 |
| Meta Facebook | 平台 mid | 13 | mark_seen | read 水位 |
| Meta Instagram | 当前授权的 mid | 13 | mark_seen（上游未提供未读数） | messaging_seen 的 read.mid |
| Meta WhatsApp Cloud API | 同连接、同会话的 wamid | 0 | 按最后可见入站 wamid 确认 | 该消息的 read 状态事件 |
| Zernio Facebook | 平台消息 ID | 13 | reads | 历史或消息事件 |
| Zernio Instagram | 不提供 | 13 | reads | 历史或消息事件 |
| Zernio WhatsApp | 平台消息 ID | 3 | reads | 历史或消息事件 |

- 历史、发送、发送前核对和人工解除共用可选 `interaction`。引用传 `replyToExternalMessageId`，按钮传 `quickReplies: [{title, payload}]`，标题最多 20 字符，载荷最多 256 字节，两者各自唯一。工作台用标题作为载荷，首版只允许文字带选项。服务端按连接和数量复核，禁止跨会话引用、引用已删除消息或以客服身份伪造点选。无互动字段时沿用原有幂等摘要。
- 对方点选用 `quickReplyPayload`，不得根据同名文字推断。访客 POST `/api/public/website-chat/messages` 时须同时提交原客服消息 ID、选项对应的正文和载荷。访客在消息可见后用同一访客凭据 POST `/api/public/website-chat/mark-read`，请求体为 `{"seenMessageId":"消息 UUID"}`，成功返回 204。只更新该游标及之前的公开客服消息。轮询本身不产生回执。
- 社媒仅把已在本授权会话公开历史出现过的消息作为引用目标。已验证入站和已受理发送的互动字段与平台原 ID 关联。`echo` 按同一消息合并，不增加入站通知或未读数。未取得历史原文时显示占位，缺少 Webhook 或平台字段的旧消息无法保证回填。独立站回读同一条数据库消息。
- 客服标读需可见、有焦点且处于底部。远端 `seenMessageId` 取最新入站平台 ID，服务端再读最新页校验，游标过期返回 409。WhatsApp Cloud 仅对可见的入站 wamid 操作，确认后加锁复查最新入站再清零未读。其他远端按会话标读，校验和平台处理之间仍存在新消息到达的间隙。`receiptSent` 表示平台返回的回执结果，未读数仍以回源为准。
- 历史页 `replyWindow.state` 为 `unrestricted`、`unknown`、`open` 或 `closed`，已知期限返回 `expiresAtMs`。普通社媒回复按最近可靠客户入站起 24 小时计算，服务端发出前复核。WhatsApp Cloud 必须有当前授权收到的有效入站才能开放，其他远端在窗口未知时由平台判定。明确超时返回 422，下一次较新的入站可重新开启。客服回显、旧页和重复事件不能延长时限。普通会话不启用 HUMAN_AGENT 或主动开聊。WhatsApp Cloud 可从配置页单独向指定测试收件人发送已审批模板，不能用模板绕过普通回复窗口。
- Provider 字段依据 [Messenger 发送接口](https://developers.facebook.com/docs/graph-api/reference/page/messages/)、[Instagram 迁移说明](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide) 和 [Zernio v2](https://zernio.com/openapi-v2.json)。Facebook / Instagram 官方适配器使用 Graph v27.0。
- 本地回归使用隔离 PostgreSQL、模拟上游和浏览器脚本 `--chat-interactions`。上线前用有权限的测试账号逐渠道核对双向引用、点选原始事件、平台外发件回显、跨端标读和超时后再入站。真实账号和外部 Widget 仍需单独验收。

## 联系人名片

单人社媒会话可返回平台参与者标识 `participantId`。CRM 以渠道、提供方与收件连接组成的 `identityScope`、`integrationAccountId` 和原始参与者标识匹配。连接间的同名账号和相同外部标识相互隔离。群聊或缺少稳定参与者标识时不使用展示名或用户名自动关联。右侧联系人随当前会话更新接入方式和已知未读数，授权代次参与卡片和内存查询隔离，不改变 CRM 中已保存的身份。

独立站当前按站点连接和会话关联，不推断跨会话的访客身份。入站 URL、访问页面顺序和设备信息只由示例访客会话提供。页面展示会去除查询参数与片段，忽略凭据、结账等非公开路径。真实模式没有对应采集时隐藏这些字段。

列表和右栏使用同一个 CRM 身份键。真实列表按每批最多 100 个身份调用 `POST /api/account/crm/identities/resolve`。响应 `matches` 只含唯一匹配的输入下标、联系人 ID 和姓名。冲突或未匹配项没有返回值，右栏继续调用单条 lookup 处理详情和人工关联。变更后失效 CRM 查询，不合并实际会话。

邮件和聊天右栏共用联系人卡片。详情概览与右栏共用「联系方式」和「最近往来」。往来按时间合排邮件线程与已加载的聊天会话，按需各自翻页。聊天只访问关联身份对应的可用连接，选择候选时才读取其他已授权的 Instagram 和 Facebook 连接。更早的会话可通过「更多聊天」读取，候选搜索只筛选已加载的社媒页。点选聊天按原连接和原会话键打开，邮件按原线程打开。关联与解除不更改原文、已读状态、回复目标或平台档案。

- 打开声明 `participantProfile` 的会话时调用 `POST /api/account/chat/connections/participant`，传 `connectionId`、`authGeneration`、`configurationRevision` 和 `externalThreadKey`。返回 `externalId` 及可选的 `displayName`、`username`、`avatarUrl`。Instagram 官方连接还会为列表可见且缺头像的会话读取资料，最多并发两项，优先已打开会话。滚出视口后取消无订阅的请求，读取资料不会打开历史或发送已读。未取得昵称时优先使用账号用户名。
- Meta 校验双人会话归属后，分别请求 [Messenger 用户资料](https://developers.facebook.com/documentation/business-messaging/messenger-platform/identity/user-profile) 的 `id,first_name,last_name,profile_pic` 或 Instagram 参与者资料 的 `name,username,profile_pic`。应用权限和用户授权须用真实账号验证。服务端限制图片来源、大小、解码尺寸和重定向，返回 96 像素 WebP 数据地址，按连接和授权版本短时缓存。前端不落盘。
- Zernio 沿用列表中的参与者及可展示的照片。独立站保留会话范围的默认头像。CRM 已关联时用联系人 ID 确定默认头像，未关联时用渠道和连接内身份。授权变化清除对应的旧查询。
- 会话列表和消息历史使用 `services/chat/pagination.ts` 跟踪已消费游标。循环游标要求刷新，单次最多连续读取三页空结果，再由用户继续。刷新首屏与已有数据无交集时重新建立分页链。真实账号应验证翻页期间的新消息、切换连接、重新授权及头像权限不足时的行为。

## Chatwoot 的做法

- [Conversation 模型](https://github.com/chatwoot/chatwoot/blob/develop/app/models/conversation.rb#L1-L57) 有数据库主键 `id`、全局唯一 `uuid` 和账号内唯一的 `(account_id, display_id)`；[数据库触发器](https://github.com/chatwoot/chatwoot/blob/develop/app/models/conversation.rb#L447-L451)按账号序列生成 `display_id`。网站和社媒都使用这张会话表，而不是让各平台决定后台编号。
- [网站小组件](https://github.com/chatwoot/chatwoot/blob/develop/app/controllers/api/v1/widget/base_controller.rb#L10-L25)先按已验证的访客身份及收件箱范围确定可见会话，再取当前会话。首条消息可[创建会话](https://github.com/chatwoot/chatwoot/blob/develop/app/controllers/api/v1/widget/messages_controller.rb#L64-L68)。访客会话凭据不是后台编号。
- [ContactInbox](https://github.com/chatwoot/chatwoot/blob/develop/app/models/contact_inbox.rb#L13-L20)约束 `(inbox_id, source_id)` 唯一。[Facebook](https://github.com/chatwoot/chatwoot/blob/develop/app/builders/messages/facebook/message_builder.rb#L39-L79) 和 [Instagram](https://github.com/chatwoot/chatwoot/blob/develop/app/builders/messages/instagram/base_message_builder.rb#L35-L79) 先识别该收件箱里的参与者，再按收件箱配置复用旧会话或新开；每条消息的外部消息 ID 又是另一项。不能把 `ContactInbox.source_id`、平台消息 ID 或 Chatwoot `display_id` 当作通用平台线程 ID。

## 搞钱办建议

| 标识 | 谁分配 | 用途 |
| --- | --- | --- |
| `conversation_id`（UUID，建议 UUIDv7） | 后端 | 全局唯一、不可变。消息、附件、私人便签、已读回执都绑定此 ID；内部 API 以它定位会话，并独立检查工作区权限。 |
| `display_number`（整数，界面显示如 `#0438`） | 后端按工作区统一序列 | 人员查找、提及。网站与各社媒共用序列，`UNIQUE(workspace_id, display_number)`；不重用，不要求无跳号。接口返回原始正整数；前端映射为 `displayNumber`，只在展示时补齐至少四位（438 → `#0438`，10000 → `#10000`），不截断、不回绕。编号不是访问凭证。 |
| `channel_connection_id` + `external_thread_key` | 各渠道适配器解析 | 将入站事件路由到正确的内部会话。平台有稳定线程 ID 时保留原值；没有时，用该连接内的稳定参与者/会话键，由适配器明确约定。不按姓名、邮箱显示名或相同消息文本自动合并。 |

- **独立站**：首条消息经鉴权后由后端分配线程。后端发放不可枚举、可过期的访客会话凭据，绑定站点和访客范围。刷新、断线重连和同一访客的多标签页不因此换线程；只有按业务规则明确新开时才分配新编号。访客只能访问其会话，永远不返回私人便签。
- **社媒**：同一个品牌的两个 Instagram 账号也是两条连接，即使上游字符串撞号也不会合并。一个平台地址可以关联多段历史内部会话；当前路由可由映射表指向一条，后端根据明确的结案/重开规则更新映射。平台事件重试不新建线程、不重复入库；若平台提供外部消息 ID，可按 `(channel_connection_id, external_message_id)` 幂等去重。
- **推荐默认延续原线**：刚结案又收到同一上下文的回复，可以重开原会话，编号不变；需要明确分案时再生成新编号。后端需在并发入站的同一事务或等价原子操作里完成“定位/新建会话 + 保存首条消息”，不要用前端计数或 `MAX(number)+1`。

## 在线状态

仅独立站实时聊天有访客在线/离线状态。后端用访客会话的连接/心跳及超时判定，统一处理同一访客的多标签页、断线和重连。不依据最近发信时间、进度状态或已读回执推测状态。社媒或没有可靠状态来源时，不返回 `presence`（或返回 `null`）；前端不画圆点，不等同于离线。

## 聊天附件

按序应用迁移至 `0182_chat_r2.sql`。沿用 [私有 R2 配置](../../config/app.env.example)，要求对象读写和删除权限。旧 `MAIL_R2_*` 凭据也可启用聊天附件，邮件生命周期策略只能覆盖 `mail/`。未配置存储时，连接的 `attachmentMaxBytes` 为 0，文字收发保持可用。配置存在不代表 R2 已通过联调。

| 工作台发送范围 | 图片 | 视频 | 音频 | 文件 |
| --- | --- | --- | --- | --- |
| 独立站 | JPEG、PNG、WebP | MP4 | MP3、M4A、Opus Ogg、WAV | PDF、TXT、ZIP |
| Facebook 官方和 Zernio Facebook | JPEG、PNG | MP4 | MP3、M4A | PDF、TXT、ZIP |
| Instagram 官方和 Zernio Instagram | JPEG、PNG | MP4 | MP3、M4A | 不发送通用文件 |
| WhatsApp Cloud 与 Zernio WhatsApp | JPEG、PNG | MP4 | MP3、M4A、Opus Ogg | PDF、TXT |

以上是本项目开放的子集。单次一个附件，单件最大 10 MiB，社媒图片最大 5 MiB。独立站可附文字。社媒文字和附件分别提交，发送窗口、账号权限、编码及最终受理以平台响应为准。服务端检查扩展名与内容、限制图片解码尺寸，不转码、不解压、不内嵌文档。工作台图片按可见区域加载，音视频和 TXT 摘要点击预览，PDF 和 ZIP 提供文件卡片下载。

- 后台使用 `POST /api/account/chat/attachments/upload`。查询参数为 `connectionId`、`authGeneration`、`configurationRevision`、`externalThreadKey`、`filename`。请求体为 `application/octet-stream` 原始字节。成功返回 201 和 `ChatAttachmentMeta`。发送时在原请求中传 `attachmentId`，纯附件传空字符串 `text`。发送结果核对接口使用 `attachmentSha`，值为原始字节的 SHA-256 十六进制摘要。同一内容换设备重传仍受未确认发送记录约束。
- 后台使用 `GET /api/account/chat/attachments/download`，带上述连接三项和 `id`。历史返回结构化附件，地址、存储键及凭据不下发。空 ID 表示当前无法读取。下载为私有、禁止缓存的二进制响应，`X-Chat-Media-Type` 表示经服务端内容校验的类型。上传和下载都在返回前复核连接与配置。
- 同源访客通过会话响应的 `attachmentMaxBytes` 判断是否能上传。使用 `X-Visitor-Token` 调用 `POST /api/public/website-chat/attachments?filename=...` 和 `GET /api/public/website-chat/attachments?id=...`。首次上传不创建会话。消息提交时关联附件、未读、回执和通知，访客只能读取自己会话内已经关联的公开消息附件。独立站消息附件无自动过期时间。
- R2 统一为 `chat/{渠道}/{类别}/{随机 ID}.{扩展名}`。渠道取 `instagram`、`facebook`、`whatsapp` 或 `website`。头像存入 `avatars/`，图片、视频、音频存入 `media/`，文档和压缩包存入 `attachments/`。以文件实际内容确定格式，工作区、账号连接和授权代次在数据库内隔离。原文件名、平台临时网址不进入对象键。仅使用新目录，不迁移旧对象。
- 未绑定上传保留 24 小时。已保存且关联到消息的社媒文件按账号保留，停用期间不可读。同工作区、连接、服务商、渠道和账号重新授权后可用新授权读取原件。旧请求、临时来源、未发送文件、头像缓存和发送权限不会继承。Zernio 更换 API Key 时隔离旧工作区，不能按账号名称找回。收到撤回或在历史中确认删除时立即拒绝下载。每五分钟分批回收过期、撤回及已更换账号的对象。
- 验签入站、发送回显和历史读取登记加密来源，提交后后台自动拉取。普通来源登记一小时，WhatsApp Cloud 入站媒体 ID 从事件时间起最多保留七天。每实例一个后台传输，工作台提前打开时复用同一领取及写入流程。失败退避，进程中断后两分钟可重新领取。写入成功后清除来源，读取校验 SHA-256。已过平台可用期、无受信来源、格式不支持或超限的文件无法保证恢复。
- 官方 Instagram、Facebook 仅在当前资料提供受信照片时复用 `avatars/{随机 ID}.webp`。按会话对方、头像路径及配置隔离，保留 24 小时，缓存失败回退原有取图链路。不跨渠道使用，也不写入 CRM。
- 工作台仅在内存中复用同一消息快照的图片预览，最长 60 秒、最多 32 张且合计不超过 20 MiB。切换登录身份清空，授权、配置或附件变化后不复用。下载始终重新向服务端核权。非活跃会话收到失效通知后丢弃旧历史，重开时等待新数据。当前会话在后台刷新期间保留，明确失权时隐藏。
- 参与人资料按账号、连接授权和会话隔离，内存保留 5 分钟。列表仅为可见的 Instagram 会话按需发起两路查询。当前打开的会话可优先使用一个额外名额，不等待滚动前未完成的桌面请求。
- 服务端给社媒发送 API 的私有对象读取签名有效期十分钟。浏览器只访问站内 API。协议参考 [Messenger](https://developers.facebook.com/docs/messenger-platform/send-messages/)、[Instagram](https://www.postman.com/meta/instagram/documentation/6yqw8pt/instagram-api)、[Zernio v2](https://zernio.com/openapi-v2.json) 与 [R2 签名链接](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)。

### 上线前验收

用隔离账号逐渠道发送并回收表中各类附件，核对历史分页、重复 Webhook、删除、重新授权、平台原生客户端打开和对端回执。分别模拟 R2 不可用、签名过期、响应丢失、重复提交和两访客交换 ID。确认历史不串号、不重发、不会公开文件或清理独立站原件。使用真实浏览器和 Windows 客户端检查播放、下载、切换账号和多端同步。本地模拟服务和浏览器夹具不代表这些验收已经完成。

## 接入验收

同一访客刷新后 ID 与编号不变；并发首条消息只建立一个当前线程；不同社媒连接的同值外部 ID 不串线；重放同一平台消息不生成重复记录；猜到编号不能读会话；社媒和未知状态均不显示在线圆点。

## Chat Core 公共消息基础设施架构（本地重构）

- **四层边界**：
  - `getrich-core::chat`：公共领域模型（`ChatChannel` / `ChatProviderKind` / `ChannelConnection` / `ChatConversation` / `ChatMessage`）、能力矩阵（`ProviderCapabilities`）与统一适配器契约（`ChatProviderAdapter`），零数据库/HTTP/厂商依赖。
  - `getrich-integrations::zernio` & `getrich-integrations::meta`：第三方服务商独立适配目录。Facebook Messenger 和 Instagram Unified Login 都访问 `graph.facebook.com`。Facebook 使用 Page Token，Instagram 按专业账号查找唯一的企业系统用户授权，禁止混用。详见 [Meta 接入和验收](../integrations/meta.md)。
  - `getrich-db::chat` + `0156_chat_core_connections_and_native.sql`：管理 `facai.chat_connections`（按 `connection_id` 路由并携带 `auth_generation` 隔离）及独立站原生消息权威存储。
  - `getrich-server::chat`：公共 `ChatCoreService` 编排、按 `connection_id` 路由、Redis `CacheStore` 授权代次隔离缓存、跨 Provider 统一 Webhook 规范化入口与独立站原生访客鉴权边界。
- **接入与状态**：管理员主动启用网站连接；Meta OAuth 采用独立回调和验签入口 `/webhooks/meta/facebook`、`/webhooks/meta/instagram`，授权成功不等于已收到真实 Webhook。仅来自对应授权与连接的已验证事件才能确认投递就绪。真正的授权身份或安全配置变更后更新授权代次，旧请求、缓存及通知不得串线。Meta 复用安全 HTTP 客户端；后台按期限和低频探测区分到期、令牌失效、账号权限不足和暂时网络错误。真实 Meta 应用权限审核、账号授权、订阅、消息收发及生产推送需要另行验收。 同一已验证 Page/Instagram 业务身份可能同时拥有 Meta 与 Zernio 两条连接；必须保持明确选择的连接发件，不按姓名或相同外部 ID 猜测合并，不在不确定结果后切换 Provider。实际 Conversation Routing、默认接收方和订阅应用需在授权联调时独立检查，原 Zernio 连接应保持可用。
- **网站访客接入**：当前提供同源轮询式文字与附件 API。`POST /api/public/website-chat/session` 获取有期限且绑定连接授权代次的访客凭据，首次成功发送才创建会话；用 `X-Visitor-Token` 调用 `/api/public/website-chat/messages` GET/POST 和 `/heartbeat`，POST 用稳定 UUIDv4 请求键，503/429 可用原键重试。GET 根据 `nextCursor` 翻看更早历史，断线后重新读首页并向后分页直到已有消息 ID，401 需要重新验证访客会话，不得伪造既有身份。心跳在线有效期 90 秒。访客历史读取和凭据续签在事务内再次锁定并核对当前连接授权代次，与停用操作串行。首次申请与有效凭据续签使用独立的进程内预算，既有访客不应被匿名新会话申请耗尽续签额度；应用不信任任意 X-Forwarded-For。当前没有可信终端 IP 的配置及跨实例限流能力，正式启用外站 Widget 前需要可信代理层逐访客防滥用、容量和保留策略验收。外部 Widget 及经验证的跨域部署方式尚未上线，不开放任意 CORS；访客 API 只开放当前访客的公开消息与已读状态，不开放归档和私人便签。
- **发送与已读**：统一会话读取、历史和发送要求携带当前 `authGeneration`、`configurationRevision`；前端缓存按代次及版本隔离，但未确认发送请求的 UUID 按稳定连接与线程保留，配置变化不能生成新请求重发。Meta Graph 没有可靠的上游发信幂等接口，数据库 `chat_send_intents` 在实际发送前持久化唯一请求，重放已确认结果、阻止不确定或崩溃中的再次提交。Zernio 统一与旧版回复入口共用外部发送栅栏，仅允许已知支持上游幂等的适配器在同一授权代次下用原请求键安全重试；授权代次变化不能重新提交同一请求。服务端按工作区、稳定连接、会话及正文摘要查找尚无确认结果的历史提交，避免换标签页、换设备或客户端存储丢失后新请求绕过栅栏。客服必须核对原会话并明确确认已发／未发才能解除持久化未确认记录；解除记录并不伪造 Provider 送达或自动再发送。具备 `internalMarkRead` 能力的连接（当前仅网站）通过 `POST /api/account/chat/connections/mark-read` 精确标记管理员实际看到的消息，兼容旧的 `/native-website/mark-read` 路径，保留之后到达的未读消息；远端标读按上表的 `markSeen` 能力执行。

- **历史分页与实际能力**：各连接独立翻页与错误显示。首页与已加载历史不重叠时重新建立分页边界。Meta 不支持 GetRich 归档查询。Instagram 官方连接的首页按需核对最近最多 20 条详情，合并已保存的消息，使用数据库游标继续翻页。`historyPagination=true`、`recentHistoryLimit=null` 表示可读取已积累的历史，不能保证首次接入时回填全部旧私信。旧服务端返回的上限仍生效。
- **撤回与补取**：官方 Instagram 消息页提供可选字符串 `historyEpoch`。同一会话发生撤回或后台补入缺少的消息时该值变化，客户端丢弃原有分页并重新读取。其他连接或旧版服务可省略此字段。缺少消息、请求失败及刷新为空均不触发删除。

- **能力与连接目录**：以静态注册策略统一能力、发送保障与渠道配对，未知 Provider 或渠道拒绝而不是映射成旧类型。各连接独立显示健康，配置读取异常只影响对应绑定；不同服务商的同名连接在界面明确区分。草稿按连接与授权代次、会话及模式隔离，普通配置版本修订不丢草稿。
