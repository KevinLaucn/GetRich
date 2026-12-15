# 共享契约

> Rust 迁移：由 Axum 注册和 DTO 生成 OpenAPI，前端共享 HTTP 层实际调用生成的 JSON SDK。下文的 Zod 契约仅用于旧 Node/浏览器调用兼容检查，不是新增接口的定义入口。二进制、SSE、OAuth 保留各自的协议路径。

这个目录收纳契约说明。运行代码留在仓库根目录的 [app/contracts/](../../app/contracts/)，不是第三方连接器。

[HTTP 契约目录](../../app/contracts/http/routes.mjs) 是 GetRich 前后端共享的运行时规则。每个操作有固定 ID、HTTP 方法、路径、查询规则，以及适用的请求体和成功响应规则。契约不用新服务，不在此放权限、密钥或数据库代码。

- **新增 JSON API**：先在目录登记，在后端通过已登记的入口解析输入、校验输出；前端从 `services/http-client.js` 按操作 ID 请求。不要在业务代码直接调用 `fetch` 或自行拼接 `/api/` URL。
- **请求**：参数错误要在业务读写前拒绝。PATCH 中没传表示不修改，绝不把字符串 `"false"` 或 `null` 当作布尔值。权限、工作区归属、第三方签名、邮件内容清洗、业务约束仍由原有逻辑负责。
- **响应**：保持类型、字段和可空约定；后端发现不匹配返回通用错误，日志只记录方法与路由，不记录请求值、邮件或凭据。前端也拒绝不合规的成功响应。
- **非 JSON**：Nylas OAuth 回调按已登记的重定向运行，附件保留二进制，站内邮件通知保留 SSE（事件数据有独立契约）。Nylas 外部 Webhook 和打开跟踪是独立监听器，仍遵守原有签名/凭据及传输协议，不走浏览器 API 客户端。
- **CI**：`npm run check` 检查操作唯一性、邮件路由覆盖、前端网络入口；`npm test` 运行真实 HTTP 路径和契约回归。静态检查不能判定两个不同名字的 schema 语义上是否重复，改字段是否兼容仍需回归。已有 CRM 与聊天浏览器数据不是 API，后续接后端时先补契约。

已有约定：[页面路径与回退边界](../../app/contracts/navigation/page-paths.mjs)、[邮件通知摘要](../../app/contracts/mail/notification-content.mjs)、[邮件设置](account-mail-preferences.md)、[邮件归档](mail-archive.md)、[聊天](chat-conversations.md)、[集成](integrations.md)。
