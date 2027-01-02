# 共享契约

> 由 Axum 注册和 Rust DTO 生成 OpenAPI，前端 `@hey-api/openapi-ts` 自动生成 SDK、TypeScript 与 Zod；现有分包脚本从同一 OpenAPI 生成操作元数据及按业务域懒加载的 Body、Query、Path、逐状态响应校验器。共享 HTTP 层统一检查真实调用边界。`app/contracts/http/routes.mjs` 从生成元数据派生，仅保留输入标准化、不可表达业务规则及原有错误语义，不再维护完整手写接口 Schema。
>
> 公共业务约定：新增第三方集成必须接入统一生命周期契约（`integrationLifecycleList` / `integrationSetEnabled`）并在后端业务/任务/头像入口执行停用门禁；新增联系人头像场景必须复用 `ContactAvatar`（`app/frontend/src/components/common/ContactAvatar.tsx`）与 `resolveContactAvatar`，禁止复制头像组件或缓存实现。

这个目录收纳契约说明。运行代码留在仓库根目录的 [app/contracts/](../../app/contracts/)，不是第三方连接器。

[例行任务与待办](routines.md) 说明发布、试运行、签名 Webhook、消息触发、动作输出引用与发送结果核对。

[OpenAPI 产物](../../app/contracts/openapi.json) 由 Rust 路由和 DTO 生成。每个操作有固定 ID、HTTP 方法、路径及适用的请求和响应契约。旧 [HTTP 兼容表](../../app/contracts/http/routes.mjs) 不登记新接口；权限、密钥和数据库代码不放进契约。

- **新增 JSON API**：在 Rust 的 `utoipa-axum` 路由注册中定义操作和 DTO，运行 `npm run api:generate`。前端从 `services/http-client.ts` 通过生成的 SDK 请求；不手改生成产物，不在业务组件直接调用 SDK、`fetch` 或拼接 API 地址。
- **请求**：参数错误要在业务读写前拒绝。PATCH 中没传表示不修改，绝不把字符串 `"false"` 或 `null` 当作布尔值。权限、工作区归属、第三方签名、邮件内容清洗、业务约束仍由原有逻辑负责。
- **响应**：保持类型、字段和可空约定；后端发现不匹配返回通用错误，日志只记录方法与路由，不记录请求值、邮件或凭据。前端也拒绝不合规的成功响应。
- **校验时机**：必填 Body、Query、Path 即使调用方省略也必须校验；有参数的请求先加载相应域，不带参数的 GET/HEAD 保留网络与 Schema 并行。JSON 错误按明确的状态契约或共享 API 错误结构检查，网络或非 JSON 错误保留原 HTTP 状态。204 等无正文响应不执行 JSON 解析，不能把类型断言当作校验。
- **非 JSON**：邮件附件、CRM 下载及 WebDAV 文件上传/下载保留二进制；站内 WebDAV 管理接口使用生成的 Query 和 JSON 元数据契约，实际字节通过共享上传/下载通道。外部 /dav/ 按 WebDAV 原生协议处理，不套 JSON。Agent SSE 校验请求与每条结构化事件，保留增量解析及取消；邮件前台通知的两类事件独立按生成契约校验。Vault SDK Worker 的三个站内 JSON 操作使用独立生成 vault registry，桌面 IPC 主线程另校验连接范围与请求，第三方 Vaultwarden 协议保留专用传输，不暴露原始响应或凭据。OAuth 回调、外部 Webhook、Gmail Pub/Sub OIDC、打开跟踪保留各自协议和签名边界。
- **验收**：`npm run check` 验证路由、OpenAPI/生成 SDK 一致性及前端网络边界；`npm test` 验证前端/仓库回归。另跑 Rust 路由测试和需要的[隔离 PostgreSQL 回归](../database-tests.md)，在真实 HTTP 入口验证拒绝逻辑、权限与兼容性。通过静态检查不等于实际请求通过。

已有约定：[页面路径与回退边界](../../app/contracts/navigation/page-paths.mjs)、[邮件通知摘要](../../app/contracts/mail/notification-content.mjs)、[邮件设置](account-mail-preferences.md)、[邮件归档](mail-archive.md)、[聊天](chat-conversations.md)、[集成](integrations.md)。

## 在线通知

能力标识为 `notification-claims-v1`。请求使用当前登录会话和同源校验，通过生成的 SDK 与共享 HTTP 层调用。

1. `POST /api/account/notifications/wait` 提交 `surface`（`foreground`、`windows` 或 `browser`）和设备 `timeZone`。服务端决定接收主体，返回可选 `event`。等待超时返回空对象。切换会话或窗口焦点时取消旧等待。
2. `POST /api/account/notifications/claim` 提交一次性 `receipt` 和 `accept`。同一主体、同一会话并在有效期内才可申领。只有服务端确认 `accepted: true` 才可展示。超时、拒绝、已领取或网络结果未知均不得自行补弹。未升级服务明确返回 404 或 405 时，才回退到旧版通知通道。
3. `GET /api/account/mail-push/foreground?signalsOnly=true` 仅接收工作台变更提示，无需浏览器推送订阅。省略或传 false 保留旧版订阅模式。Web Push 和传输确认都不能证明用户已看到通知。
4. `HEAD /api/account/mail-push` 由 Axum 复用 `pushStatus` 的同源会话、设备和订阅验证，无响应正文。有效订阅的 GET 和 HEAD 返回 `X-GetRich-Push-Binding`，与推送载荷中的 `binding` 对照。它只用于识别订阅变化，不提供登录或授权能力。独立 Service Worker 在没有页面时也需验证，契约检查仅允许它对该路径发起同源、禁缓存、拒绝重定向的 HEAD。页面仍经共享 HTTP 层使用 GET。

HEAD 返回的 `X-GetRich-Push-Policy` 按设备时区与当前偏好计算。关闭通知或处于免打扰时返回 `muted`。允许时返回空格分隔的 `enabled` 和可用的 `mail`、`chat`、`task`、`preview`、`sound` 标志。无法核实策略时只显示静音通用提示。

`WorkspaceNotificationEvent` 通过 `kind` 和 `mailNotice` 区分业务和状态，`senderEmail` 仅供允许预览的新邮件使用。站内跳转从 `target` 及已知状态重建，禁止直接使用任意地址。

## WebDAV 应用密码

访问凭据列表只增加 `generation` 和 `passwordAvailable`。复制时使用 `POST /api/account/webdav/credentials/{id}/reveal-password`，提交所选代次和当前管理员的 `accountPassword`。沿用集成服务的同源校验、账户密码验证、限流和访问审计。服务开启且凭据仍有效、代次一致时才返回 `{ value }`。前端直接写入剪贴板。密码不进入列表、查询缓存、持久化或日志，接口响应使用 `Cache-Control: no-store`。

新建和重置复用 `CredentialCrypto`，将密文绑定到工作区、凭据和授权代次。Basic Auth 仍使用 `password_verifier`。旧凭据可继续使用，复制时返回 `409 password_not_saved`。仅在主动重置时同时更换校验值、密文和代次。请求代次过期返回 `409 credential_changed`。撤销时清除密文并禁止回显。

## 统一数据语义、时间、金额与状态机

- **空值与 PATCH 语义**：PATCH 中「字段未传」保持原值、「显式 `null`」清空允许置空的字段、「具体值」执行更新；禁止使用魔法值表达未知或关闭。未知/不适用由明确枚举或可空结构表达。
- **时间与时区**：真实时间点统一使用 UTC（数据库 `TIMESTAMPTZ`，API RFC 3339），纯日期不做无意义 UTC 转换；用户与业务报表周期明确绑定 IANA Time Zone（如店铺时区），严禁使用服务器本地时区隐式决定统计边界。前端统一复用公共时间格式化工具。
- **金额、货币与汇率**：数据库采用 `NUMERIC` 或明确最小单位整数，Rust 采用精确十进制计算，API 优先十进制字符串，禁止 JS 普通浮点承担权威财务运算与跨币种直接相加；法定货币使用 ISO 4217，汇率记录来源、报价时间与基准/目标币种，历史订单保留原始金额与换算依据。
- **业务状态机**：各领域独立定义合法状态与转换（如 `pending`/`running`/`succeeded`/`failed`/`blocked`/`cancelled`），区分「操作意图」「服务端已受理」「执行中」「第三方确认」「待对账」；后端控制合法状态转换并保留外部原始状态映射。
- **事件与实时通信**：SSE/事件契约按需携带 `eventId`、`eventType`、`resourceType`、`resourceId`、`workspaceId`、`accountScope`、`resourceVersion`、`occurredAt`，用于局部缓存精确失效与断线补偿，不传输敏感正文，也不替代数据库权威状态。

### 全局客户搜索

全局搜索仅在用户输入后调用 `GET /api/account/crm/search?q=…`。该接口沿用登录账号的 CRM 作用域，匹配联系人、公司、主联系方式与关联公司名称，每次最多返回 11 个只含 `id`、`type`、`name` 的导航结果，不传备注、渠道身份或完整 CRM 快照。输入为空时不请求；客户端缓存只保留在当前会话内存中。助手按同一入口查找已有记录时只接受精确 ID 匹配。

### 客户目录

「设置 → 联系人」复用工作区标签接口。来源取自 `crmGetSnapshot` 的 `sources`。管理员按当前工作区的本地授权、店铺和会话连接读取账号展示名，同一平台多账号合为一项。自动来源带 `integration`、`accounts`、`inactive`、`readOnly`，不传凭据。未接入且无历史引用的平台不显示。停用后保留历史引用，重新接入复用原 ID。普通成员只管理本人手动来源，共享预置项只读。

`PUT /api/account/crm/sources`（`crmSaveSources`）只提交手动来源，`previous` 为打开时的 ID 和名称列表，`items` 为保存后的有序列表，新增项 ID 为空。服务端在同一事务校验版本、作用域、重名和联系人或公司的引用。冲突返回 409，整批回滚。新渠道档案按首个已验证身份记录来源，后续关联不改写原来源。

CRM 快照中的联系人和公司可带 `hasPendingTask`。该字段按当前工作区和账号的任务关联计算，仅表示是否有未完成且未取消的任务，不包含任务内容。完成、取消或重新关联任务后，客户端刷新当前作用域的客户目录。详情继续使用 `pendingTaskCount`。

联系人名片通过 `crmLookupIdentity` 按账号和渠道查询。可选参数 `identityScope`、`integrationAccountId` 限定收件连接。只有唯一匹配才返回 `record`。已关联客户使用 `crmListContactMail`，未关联邮箱使用 `GET /api/account/crm/mail/threads`，传入 `email`、本地 `threadId` 和可选分页参数。后者要求已登录、邮件已启用，且该地址出现在当前可见线程的发件人、收件人或抄送人中。两个列表均按本地逻辑线程 UUID 跳转，`totalCount` 统计线程数，`thread.count` 统计合并后的邮件数。

打开「关联」后，`crmMailParticipants` 在已启用的共享 Gmail 邮箱内按姓名或地址查询外部联系人，排除自有地址和发信别名。按邮箱地址升序分页，单页最多 50 条。Instagram 和 Facebook 候选来自有权限的 Chat Core 连接，参与者身份以渠道、提供方、收件连接及外部参与者 ID 确定。

管理员通过 `crmLinkIdentities` 一次提交当前身份、要新增的身份和要移除的身份 ID，新增和移除各限 32 个。服务器按工作区及登录账号检查归属，在一个事务内保存。当前身份和主身份受保护，选中不同档案或共享身份存在歧义时返回冲突。没有现有档案时，至少两种不同身份才能形成仅用于渠道关联的联系人（`isChannelProfile`），不计入 CRM 客户列表或全局客户搜索。若已有一个明确归属的档案，则沿用它。详情沿用 `/app/contacts/{id}`。
