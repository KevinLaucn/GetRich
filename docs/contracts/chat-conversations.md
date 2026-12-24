# 聊天会话接入与后续数据模型

范围：独立站实时聊天与社媒沟通。邮件使用自己的线程契约，不并入这里。当前页面的 `LT-001`、`LT-IG-01` 是前端演示记录键，不能当作正式接口、路由或数据库标识。

聊天页「全部渠道」始终显示。真实模式下，其他页签由管理员在「设置 → 渠道 → 聊天收件账号」绑定的账号驱动，不从模拟数据、消息条数或 Zernio 授权计数推断。没有消息的已绑定渠道仍显示；移除后，当前页签不再可用时回到「全部渠道」。

当前真实收件箱使用 Zernio v2：后台按绑定账号按活跃/归档从上游分页读取会话，并返回聚合游标与截断状态，打开会话按需拉取正文，可继续翻阅更早消息。相同外部 ID 在不同账号下不会合并。正文按纯文本渲染，不访问外链或下载附件；可对未归档的现有会话发送纯文本回复；不主动开聊、不标记已读，不写私人便签或改变归档状态。未读标记来自上游字段。完整真实会话正文不写进示例存储或 PostgreSQL；通知事件可保存裁剪后的短摘要。独立站访客和微信还未接入。

已打开的会话可在当前登录会话内先复用正文内存缓存，按服务入口、登录者、数据模式、账号和会话隔离，不写入浏览器持久化缓存。收到更新时只校对头部、保持此前已加载的历史分页；切换授权范围时不得沿用旧历史。长历史复用共享虚拟列表，输入框的草稿更新不重绘聊天记录。

管理员绑定以配置版本比较后保存。站内消息读取校验会话、账号、平台三个维度，拒绝跨账号响应；用加密保存的服务凭据执行限定读取和既有会话纯文本回复。停用账号立即阻止新请求，读取期间变化的配置不返回旧数据。验签 Webhook 记录幂等回执并驱动页面刷新；对已绑定账号的入站消息另创建通知事件，其中发件人最多 120 字符、短摘要最多 240 字符，不保存完整原始载荷。通知事件与通知任务在同一事务内入队；回执单独持久化，入队失败返回 503 供上游安全重试。实际设备投递遵循 [通知边界](../architecture.md#通知边界)。下文讨论的是后续本地会话及网站小组件建设，并非当前已落地能力。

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

## 独立站访客小部件：图片附件（待接入）

参考 Chatwoot 的[访客端图片气泡](https://github.com/chatwoot/chatwoot/blob/develop/app/javascript/widget/components/ImageBubble.vue)和[附件模型](https://github.com/chatwoot/chatwoot/blob/develop/app/models/attachment.rb)。我们的实现建议：

- 图片作为公开消息的结构化附件，不塞进富文本或消息事件的 Base64。访客 API 返回经过服务端校验的 `id`、`media_type`、`filename`、`width`、`height`，以及可读取的缩略图与原图地址。校验实际文件类型、字节数和解码尺寸，不信任文件名或前端 MIME；SVG/HTML 不内嵌。
- 小部件保留图片比例，懒加载缩略图，点开后才加载原图。小屏在小部件 iframe 内用全尺寸预览层，保留关闭按钮、Esc、焦点返回；读取失败时保留文件名与重试入口。通过附件 ID 保持列表与实时更新的图片节点稳定。
- 缩略图和原图都要校验访客会话与附件归属，签发短期地址或经同源鉴权接口读取。过期可重新申请，不能改用后台附件链接。私人便签及其附件在查询、推送和签发 URL 时都不对访客开放。
- 接入时用两个独立访客会话实测完整链路：已发图片实时出现、刷新仍可查看、大图可打开、另一访客或未登录者无法取得附件、私人便签从未下发。后台当前的本地文件存储只用于界面验证，不是访客端的文件源。

## 接入验收

同一访客刷新后 ID 与编号不变；并发首条消息只建立一个当前线程；不同社媒连接的同值外部 ID 不串线；重放同一平台消息不生成重复记录；猜到编号不能读会话；社媒和未知状态均不显示在线圆点。
