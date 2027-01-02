# Meta 官方集成与验收

管理员在「设置 → 聊天渠道」分别配置各产品。先部署包含迁移 `0173_meta_threads_oauth.sql` 的服务端与配套前端，接入 [WhatsApp Cloud](whatsapp.md) 还需完成 `0180_whatsapp_cloud.sql` 迁移。沿用集成设置加密、管理员校验、一次性 OAuth 意图和现有维护任务，无新增环境密钥。不要把令牌、授权码、密钥或完整回调查询串放进文档、截图、代理访问日志或错误日志。

## 开发者后台

以下地址用于 `app.chnprints.com` 部署。保存前逐项与当前站点的界面核对，尤其检查 Instagram 配置预览是否误选了 Facebook 回调。

| 产品 | 严格匹配的 OAuth 回调 | 应用级 Webhook |
| --- | --- | --- |
| Facebook Messenger | `https://app.chnprints.com/api/account/integrations/meta/facebook/oauth/callback` | `https://app.chnprints.com/webhooks/meta/facebook` |
| Instagram Unified Login | `https://app.chnprints.com/api/account/integrations/meta/instagram/oauth/callback` | `https://app.chnprints.com/webhooks/meta/instagram` |
| Threads | `https://app.chnprints.com/api/account/integrations/meta/threads/oauth/callback` | 本次无需订阅 |

上线前核实运营主体、公开联系方式、保留安排和实际删除受理流程。用未登录窗口检查[三个公开页面](../sign-in.md#公开政策与数据删除)，按「数据删除说明网址」登记。应用保持开发状态时，先用有权限的测试账号验证。应用审核、发布、授权资产、切换收件方均须单独安排。

## 渠道开关

「设置 → 渠道」统一为实时聊天、Instagram、Facebook、WhatsApp、微信和 Threads 六张卡片。Instagram、Facebook 的 Meta 开关控制该产品的全部官方账号。微信开关与「服务连接」的微信 Bot 总开关联动，保留扫码绑定和单个账号选择。Threads 只核对身份、维护授权，不注册私信连接。详见[官方能力映射](meta-capabilities.md)、[WhatsApp 直连](whatsapp.md)及 [Chat Core 连接边界](chat-core-review.md)。

默认隐藏 [Zernio 设置](../zernio.md)，不修改旧绑定、消息或接收路由，官方卡片的状态和开关只针对官方接入。停用一方不会自动切换服务商。恢复旧设置展示时，WhatsApp 的旧版卡片管理原来的 Zernio 路由。

Meta 开关只提交启用状态与配置版本。先保存完整应用配置，再启用并授权。启用不代表已有账号令牌。暂停保留授权，停止该产品的本地收发，不在 Meta 撤销授权或删除订阅。恢复后须重新收到账号对应的有效签名事件。需要清除本地授权时使用配置中的断开操作。

## Instagram

1. 按 [Unified Login 迁移指南](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide) 和 [接入步骤](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started) 使用 Meta App ID、Meta App Secret 和专用 `config_id`。同一 App 可在 Instagram 保存时勾选复用 Facebook 已存密钥。服务端核对 App ID 后复制一次，轮换后需重新保存。两个渠道各自设置 Verify Token。
2. 在开发者后台为 Instagram 对象[配置回调和字段](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup)，订阅 `messages`、`messaging_seen`。网站不会代设 Instagram 应用级 Webhook。授权成功时还要逐个账号执行 `/{ig-user-id}/subscribed_apps`。
3. 登录使用配置 ID，省略 scope。服务端从 `graph.facebook.com/v27.0/oauth/access_token` 换取企业集成系统用户令牌（BISU）。用同一应用的 App Token [检查授权](https://developers.facebook.com/docs/graph-api/reference/debug_token/)，再从 `/me?fields=client_business_id` 确定企业，从 `/me/assigned_instagram_accounts` 逐页取得专业账号。禁止把系统用户的 `/me.id` 用作账号 ID。
4. 同一企业的重新授权替换该企业的账号集合，其他企业保留。迁移只匹配旧 `user_id`，不猜测旧应用专属 ID。旧令牌不可访问新接口。历史消息 ID 不跨登录方式复用，授权代次隔离游标、缓存和回执。授权有效且渠道启用时可以读取会话、消息和参与人资料。匹配的签名事件仍用于确认实时接收，待验证时不会发送回复或已读回执。

| 权限 | 本次实现 |
| --- | --- |
| `instagram_basic` | 识别专业账号和读取账号资料 |
| `instagram_manage_messages` | 核验会话归属、会话分页、最近最多 20 条消息详情、回复和回执 |
| `instagram_manage_comments`、`instagram_content_publish`、`instagram_manage_insights` | 仅在实际授权包含时显示，不调用评论、发布、数据分析接口 |

配置里的权限、应用审核通过的权限、令牌实际获授的权限分别核对。设置页展示授权时的权限快照。两项聊天权限均需有效，若有目标资产限制还要逐个核对。实际可用性以连接状态和调用结果为准。

**期限和撤销**　按 [令牌说明](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication) 核对配置。以有效的正数 `expires_in`、`expires_at`、`data_access_expires_at` 中最早的期限为准。没有期限字段时，必须有令牌检查的明确无到期日证据，或管理员核实当前配置预览为「永不」并确认。期限仍不明确时提示重新核实，保留原授权。无固定期限仍执行健康检查，不能保证永久有效。

到期后停止读写，仅接受仍绑定且验签通过的入站事件，不晋级连接。Graph 190 表示令牌失效，停止同一 BISU 下所有账号，不能据此断言具体撤销原因。只对经账号探测确认的权限拒绝降级该账号。网络错误和限流不清空授权。有限期 BISU 到期需重新授权，不使用旧版 Instagram 刷新接口。

**私信历史**　[Meta 会话接口](https://developers.facebook.com/docs/graph-api/reference/conversation)只提供每个会话最近 20 条消息详情。打开或刷新会话时核对双方身份，保存本次可读的消息。另从已验签的收件、发件回显和官方发送成功结果增量积累。列表仍由当前授权向 Meta 查询，授权失效、账号不匹配或平台不再列出会话时，保存过正文也不保证能从列表进入。

**漏收补取**　服务启动后每 5 分钟轮询一批启用且授权有效的官方账号，每批最多 8 个，账号较多时轮转。每个账号每轮最多读 3 页，每页 10 个会话。每轮先看首页，再用该连接及当前授权范围内的游标续读。游标仅存内存，重启、授权变动或失效后重新开始。使用会话内嵌的最近 20 条消息，只补过去 24 小时内有活动的双人会话中缺失的可读消息。整页均确认超出时间范围时提前停止。单条损坏消息不影响同页其他正文，续页游标异常也保留当前页。每个账号限时 20 秒，失败保留已有消息，等待下一轮。启用 R2 时，同时登记受信附件交由后台保存。媒体字段不可用时可回退文本查询。补取不触发新消息通知、不标读、不开启回复窗口，也不能把实时接收标为已验证。迟到的签名事件仍按原有规则处理。超过平台窗口、超出扫描范围、缺少签名撤回事件或长期停用时，无法保证完整回补和删除同步。

同批回调按账号处理。已配置账号缺连接、凭据或写入失败时，正常账号继续处理，接口返回 503 请求重试。成功记录由回执和消息 ID 去重。切回桌面窗口或重连时，客户端重新核对当前会话、所属连接及目录版本。

迁移 `0181` 后，PostgreSQL 按工作区、官方连接、专业账号、对方及消息 ID 去重并加密保存正文。同一账号重新授权可读已积累的历史。迁移 `0182` 后，重新授权同一账号可读取已归档的私有 R2 附件。旧授权的回复窗口、引用权限、临时媒体地址、头像和媒体凭据不继承。签名正确且匹配的撤回事件清空归档正文并保留去重标记，历史查询缺项不会当作撤回。凭据轮换包含已保存的私信。浏览器与桌面不增加持久化正文缓存。

## Facebook

使用 [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business) 的用户令牌流程。独立的 Facebook 配置 ID 可选，填写时省略 scope，留空时请求 `pages_show_list`、`pages_read_engagement`、`pages_messaging`、`pages_manage_metadata`。不要填 Instagram 的系统用户配置 ID。用 `/me/accounts` 分页核对主页和 MESSAGING 任务。仅用各自的 Page Token 探测并[订阅对应主页](https://developers.facebook.com/docs/graph-api/reference/page/subscribed_apps/)。

「检查 Page 订阅」读取[当前应用的订阅](https://developers.facebook.com/docs/graph-api/reference/app/subscriptions/)。只有管理员点击「配置 Page 订阅」并再次确认，才用本应用自身凭据即时换取 App Token，向 `/{app-id}/subscriptions` 提交 `object=page`、公开 HTTPS 回调、Verify Token、`include_values=true` 及 `messages,message_echoes,message_deliveries,message_reads`，随后复查。已有其他回调时停止。不要借用资产管理应用的令牌。应用级订阅、主页授权、主页级订阅和真实事件分别验收。

## 定位换码失败

用同一次尝试的时间、渠道和页面提示对照服务端 `Meta OAuth exchange failed` 事件。按 [Graph API 错误说明](https://developers.facebook.com/docs/graph-api/guides/error-handling/) 核对 `category`、`http_status`、`meta_code`、`meta_subcode`。超时或返回内容无法解析时可能没有数字码。不要采集请求 URL、响应正文或带查询串的截图。

| 渠道与步骤 | 回调结果 | 优先核对 |
| --- | --- | --- |
| Facebook · `code_exchange` | `facebook_code_exchange_failed` | [手动登录](https://developers.facebook.com/documentation/facebook-login/guides/advanced/manual-flow)的授权与换码必须使用完全一致的 Facebook 回调，使用同一应用、新签发的一次性授权码。 |
| Facebook · `long_lived_exchange` | `facebook_long_token_failed` | 首次换码已成功，核对[长效令牌流程](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived)的应用身份与短期用户令牌。此时尚未读取主页。 |
| Instagram · `bisu_exchange` | `instagram_code_exchange_failed` | 检查 Unified Login 专用配置选中的回调和本产品发起登录时的地址。本站向 [BISU 换码接口](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication)传应用 ID、应用密钥、授权码及本次授权保存的完整回调地址。生产曾收到 `100/36008`，对应换码时的回调校验。 |

旧版 `exchange_failed` 不能反推具体失败步骤。换码成功后仍需逐项核实实际权限、账号枚举、各资产订阅、本地保存及签名事件，应用订阅检查无法代替这些步骤。

## Threads

使用 [Threads 专用 App ID 和 Secret](https://developers.facebook.com/documentation/threads/get-started/get-access-tokens-and-permissions)，仅申请 `threads_basic`，绑定一个账号并核对 `id,username`。维护任务检查账号，令牌签发满 24 小时且剩余不超过 7 天时尝试[续期](https://developers.facebook.com/documentation/threads/get-started/long-lived-tokens)。暂停保留授权，断开清除本地令牌。若要撤销平台授权还需在平台操作。未接入发布、私信或消息路由。

管理员在「设置 → 渠道 → Threads」保存应用配置后可以直接切换卡片开关。暂停期间不发起授权、检查或自动续期，到期后须重新授权。桌面端使用系统浏览器完成登录和授权，回到客户端刷新授权状态。检查授权会访问 Threads，刷新状态只重新读取本站已保存的配置。断开确认仅适用于确认时的配置版本。

回调失败时按渠道 `threads` 区分 `code_exchange`（授权码）、`long_lived_exchange`（长效令牌）、`profile`（账号核验），续期请求单独标记 `refresh`。核对专用应用、完整回调和账号身份。失败回调不得替换旧授权。

## 真实联调清单

- 核对应用 ID、配置 ID、字段保存标记、启用状态。两条回调 303、未通过验证的 Webhook 403 和未登录配置请求 401 仅验证入口行为。确认取消、过期、错误会话及重复回调不覆盖旧授权。
- 分别核验两个回调的 GET challenge 和原始 POST 请求体的 `X-Hub-Signature-256`。使用对应 App Secret 验签。错签、错对象、错账号、测试自发消息均不得确认连接。重投只产生一份回执。
- 经授权后选用独立测试资产，核对两个 Instagram 专业账号的收发、翻页、回显、已读、重授权、撤销和缓存隔离。核对 Facebook 主页列表、缺失权限、Page Token、送达和已读。Threads 另验账号身份、暂停、续期和断开。
- 来自同一资产的 Meta 和 Zernio 连接彼此独立。按指定连接发送，不自动切换、不跨服务商猜测去重。并行订阅同一资产可能重复通知，先核对平台默认接收方与 Conversation Routing。禁止用真实客户会话验证。
- 单次授权涉及多个账号时，Graph 各账号订阅无法与本地提交组成同一个事务。任一探测、订阅或最终版本校验失败时不替换本地授权，重试前先核查平台已有订阅。
