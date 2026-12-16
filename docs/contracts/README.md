# 共享契约

> Rust 迁移：由 Axum 注册和 DTO 生成 OpenAPI，前端 `@hey-api/openapi-ts` 自动生成 `types.gen.ts`、`sdk.gen.ts` 与 `zod.gen.ts`，共享 HTTP 层（`app/frontend/src/services/http-client.ts`）在边界层统一调用生成的 SDK 与 Zod 响应校验。`app/contracts/http/routes.mjs` 仅保留旧调用兼容检查，不是新增接口的定义入口。二进制、SSE、OAuth 保留各自的协议路径。
>
> 公共业务约定：新增第三方集成必须接入统一生命周期契约（`integrationLifecycleList` / `integrationSetEnabled`）并在后端业务/任务/头像入口执行停用门禁；新增联系人头像场景必须复用 `ContactAvatar`（`app/frontend/src/components/common/ChatAvatar.tsx`）与 `resolveContactAvatar`，禁止复制头像组件或缓存实现。

这个目录收纳契约说明。运行代码留在仓库根目录的 [app/contracts/](../../app/contracts/)，不是第三方连接器。

[HTTP 契约目录](../../app/contracts/http/routes.mjs) 是 GetRich 前后端共享的运行时规则。每个操作有固定 ID、HTTP 方法、路径、查询规则，以及适用的请求体和成功响应规则。契约不用新服务，不在此放权限、密钥或数据库代码。

- **新增 JSON API**：先在目录登记，在后端通过已登记的入口解析输入、校验输出；前端从 `services/http-client.js` 按操作 ID 请求。不要在业务代码直接调用 `fetch` 或自行拼接 `/api/` URL。
- **请求**：参数错误要在业务读写前拒绝。PATCH 中没传表示不修改，绝不把字符串 `"false"` 或 `null` 当作布尔值。权限、工作区归属、第三方签名、邮件内容清洗、业务约束仍由原有逻辑负责。
- **响应**：保持类型、字段和可空约定；后端发现不匹配返回通用错误，日志只记录方法与路由，不记录请求值、邮件或凭据。前端也拒绝不合规的成功响应。
- **非 JSON**：Nylas OAuth 回调按已登记的重定向运行，附件保留二进制，站内邮件通知保留 SSE（事件数据有独立契约）。Nylas 外部 Webhook 和打开跟踪是独立监听器，仍遵守原有签名/凭据及传输协议，不走浏览器 API 客户端。
- **CI**：`npm run check` 检查操作唯一性、邮件路由覆盖、前端网络入口；`npm test` 运行真实 HTTP 路径和契约回归。静态检查不能判定两个不同名字的 schema 语义上是否重复，改字段是否兼容仍需回归。已有 CRM 与聊天浏览器数据不是 API，后续接后端时先补契约。

已有约定：[页面路径与回退边界](../../app/contracts/navigation/page-paths.mjs)、[邮件通知摘要](../../app/contracts/mail/notification-content.mjs)、[邮件设置](account-mail-preferences.md)、[邮件归档](mail-archive.md)、[聊天](chat-conversations.md)、[集成](integrations.md)。

## 统一数据语义、时间、金额与状态机

- **空值与 PATCH 语义**：PATCH 中「字段未传」保持原值、「显式 `null`」清空允许置空的字段、「具体值」执行更新；禁止使用魔法值表达未知或关闭。未知/不适用由明确枚举或可空结构表达。
- **时间与时区**：真实时间点统一使用 UTC（数据库 `TIMESTAMPTZ`，API RFC 3339），纯日期不做无意义 UTC 转换；用户与业务报表周期明确绑定 IANA Time Zone（如店铺时区），严禁使用服务器本地时区隐式决定统计边界。前端统一复用公共时间格式化工具。
- **金额、货币与汇率**：数据库采用 `NUMERIC` 或明确最小单位整数，Rust 采用精确十进制计算，API 优先十进制字符串，禁止 JS 普通浮点承担权威财务运算与跨币种直接相加；法定货币使用 ISO 4217，汇率记录来源、报价时间与基准/目标币种，历史订单保留原始金额与换算依据。
- **业务状态机**：各领域独立定义合法状态与转换（如 `pending`/`running`/`succeeded`/`failed`/`blocked`/`cancelled`），区分「操作意图」「服务端已受理」「执行中」「第三方确认」「待对账」；后端控制合法状态转换并保留外部原始状态映射。
- **事件与实时通信**：SSE/事件契约按需携带 `eventId`、`eventType`、`resourceType`、`resourceId`、`workspaceId`、`accountScope`、`resourceVersion`、`occurredAt`，用于局部缓存精确失效与断线补偿，不传输敏感正文，也不替代数据库权威状态。
