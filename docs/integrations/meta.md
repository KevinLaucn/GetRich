# Meta 官方集成与验收

管理员在「设置 → 聊天渠道」分别配置各产品。先部署包含迁移 `0173_meta_threads_oauth.sql` 的服务端与配套前端。沿用集成设置加密、管理员校验、一次性 OAuth 意图和现有维护任务，无新增环境密钥。不要把令牌、授权码、密钥或完整回调查询串放进文档、截图、代理访问日志或错误日志。

## 开发者后台

以下地址用于 `app.chnprints.com` 部署。保存前逐项与当前站点的界面核对，尤其检查 Instagram 配置预览是否误选了 Facebook 回调。

| 产品 | 严格匹配的 OAuth 回调 | 应用级 Webhook |
| --- | --- | --- |
| Facebook Messenger | `https://app.chnprints.com/api/account/integrations/meta/facebook/oauth/callback` | `https://app.chnprints.com/webhooks/meta/facebook` |
| Instagram Unified Login | `https://app.chnprints.com/api/account/integrations/meta/instagram/oauth/callback` | `https://app.chnprints.com/webhooks/meta/instagram` |
| Threads | `https://app.chnprints.com/api/account/integrations/meta/threads/oauth/callback` | 本次无需订阅 |

上线前核实运营主体、公开联系方式、保留安排和实际删除受理流程。用未登录窗口检查[三个公开页面](../sign-in.md#公开政策与数据删除)，按「数据删除说明网址」登记。应用保持开发状态时，先用有权限的测试账号验证。应用审核、发布、授权资产、切换收件方均须单独安排。

## Instagram

1. 按 [Unified Login 迁移指南](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/migration-guide) 和 [接入步骤](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started) 使用 Meta App ID、Meta App Secret 和专用 `config_id`。同一 App 可在 Instagram 保存时勾选复用 Facebook 已存密钥。服务端核对 App ID 后复制一次，轮换后需重新保存。两个渠道各自设置 Verify Token。
2. 在开发者后台为 Instagram 对象[配置回调和字段](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup)，订阅 `messages`、`messaging_seen`。网站不会代设 Instagram 应用级 Webhook。授权成功时还要逐个账号执行 `/{ig-user-id}/subscribed_apps`。
3. 登录使用配置 ID，省略 scope。服务端从 `graph.facebook.com/v27.0/oauth/access_token` 换取企业集成系统用户令牌（BISU）。用同一应用的 App Token [检查授权](https://developers.facebook.com/docs/graph-api/reference/debug_token/)，再从 `/me?fields=client_business_id` 确定企业，从 `/me/assigned_instagram_accounts` 逐页取得专业账号。禁止把系统用户的 `/me.id` 用作账号 ID。
4. 同一企业的重新授权替换该企业的账号集合，其他企业保留。迁移只匹配旧 `user_id`，不猜测旧应用专属 ID。旧令牌不可访问新接口。历史消息 ID 不跨登录方式复用，授权代次隔离游标、缓存和回执。每个授权账号须收到匹配的签名事件才能成为已连接状态。

| 权限 | 本次实现 |
| --- | --- |
| `instagram_basic` | 识别专业账号和读取账号资料 |
| `instagram_manage_messages` | 核验会话归属、会话分页、最近最多 20 条消息详情、回复和回执 |
| `instagram_manage_comments`、`instagram_content_publish`、`instagram_manage_insights` | 仅在实际授权包含时显示，不调用评论、发布、数据分析接口 |

配置里的权限、应用审核通过的权限、令牌实际获授的权限分别核对。设置页展示授权时的权限快照。两项聊天权限均需有效，若有目标资产限制还要逐个核对。实际可用性以连接状态和调用结果为准。

**期限和撤销**　按 [令牌说明](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication) 核对配置。以有效的正数 `expires_in`、`expires_at`、`data_access_expires_at` 中最早的期限为准。没有期限字段时，必须有令牌检查的明确无到期日证据，或管理员核实当前配置预览为「永不」并确认。期限仍不明确时提示重新核实，保留原授权。无固定期限仍执行健康检查，不能保证永久有效。

到期后停止读写，仅接受仍绑定且验签通过的入站事件，不晋级连接。Graph 190 表示令牌失效，停止同一 BISU 下所有账号，不能据此断言具体撤销原因。只对经账号探测确认的权限拒绝降级该账号。网络错误和限流不清空授权。有限期 BISU 到期需重新授权，不使用旧版 Instagram 刷新接口。

## Facebook

使用 [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business) 的用户令牌流程。独立的 Facebook 配置 ID 可选，填写时省略 scope，留空时请求 `pages_show_list`、`pages_read_engagement`、`pages_messaging`、`pages_manage_metadata`。不要填 Instagram 的系统用户配置 ID。用 `/me/accounts` 分页核对主页和 MESSAGING 任务。仅用各自的 Page Token 探测并[订阅对应主页](https://developers.facebook.com/docs/graph-api/reference/page/subscribed_apps/)。

「检查 Page 订阅」读取[当前应用的订阅](https://developers.facebook.com/docs/graph-api/reference/app/subscriptions/)。只有管理员点击「配置 Page 订阅」并再次确认，才用本应用自身凭据即时换取 App Token，向 `/{app-id}/subscriptions` 提交 `object=page`、公开 HTTPS 回调、Verify Token、`include_values=true` 及 `messages,message_echoes,message_deliveries,message_reads`，随后复查。已有其他回调时停止。不要借用资产管理应用的令牌。应用级订阅、主页授权、主页级订阅和真实事件分别验收。

## Threads

使用 [Threads 专用 App ID 和 Secret](https://developers.facebook.com/documentation/threads/get-started/get-access-tokens-and-permissions)，仅申请 `threads_basic`，绑定一个账号并核对 `id,username`。维护任务检查账号，令牌签发满 24 小时且剩余不超过 7 天时尝试[续期](https://developers.facebook.com/documentation/threads/get-started/long-lived-tokens)。暂停保留授权，断开清除本地令牌。若要撤销平台授权还需在平台操作。未接入发布、私信或消息路由。

## 真实联调清单

- 核对应用 ID、配置 ID、字段保存标记、启用状态。两条回调 303、未通过验证的 Webhook 403 和未登录配置请求 401 仅验证入口行为。确认取消、过期、错误会话及重复回调不覆盖旧授权。
- 分别核验两个回调的 GET challenge 和原始 POST 请求体的 `X-Hub-Signature-256`。使用对应 App Secret 验签。错签、错对象、错账号、测试自发消息均不得确认连接。重投只产生一份回执。
- 经授权后选用独立测试资产，核对两个 Instagram 专业账号的收发、翻页、回显、已读、重授权、撤销和缓存隔离。核对 Facebook 主页列表、缺失权限、Page Token、送达和已读。Threads 另验账号身份、暂停、续期和断开。
- 来自同一资产的 Meta 和 Zernio 连接彼此独立。按指定连接发送，不自动切换、不跨服务商猜测去重。并行订阅同一资产可能重复通知，先核对平台默认接收方与 Conversation Routing。禁止用真实客户会话验证。
- 单次授权涉及多个账号时，Graph 各账号订阅无法与本地提交组成同一个事务。任一探测、订阅或最终版本校验失败时不替换本地授权，重试前先核查平台已有订阅。
