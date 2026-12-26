# 外部服务连接器

运行中的厂商适配器在 `app/backend/crates/getrich-integrations/src/`，包括 Gmail 官方 REST API、Zernio、Frankfurter、Codex、Google Translate、Amazon SP-API / Ads、Etsy、Medusa、物流和 Web Push；有连接器不代表对应完整业务页面、同步或生产联调已经完成。接入新服务按职责组织为 Rust 模块；不预建空目录或另建通用插件框架。

- 适配器负责厂商 HTTP 请求、鉴权、数据映射和错误转换，不建表、不决定业务流程。
- `getrich-server` 负责连接管理、版本和权限校验、同步及业务编排；`getrich-db` 负责 PostgreSQL 持久化，包括邮箱绑定、归档及密文配置。
- 普通接口只返回可展示的状态；显式管理员凭据回显受专门约束，见[外部集成接入约定](contracts/integrations.md)。普通业务前端不直接请求厂商 API；原生保险库的独立 Worker 按专门协议访问配置的 HTTPS Vaultwarden。邮件可选 R2 由服务端代理。
- [Gmail](gmail-mail.md) 通过 OAuth 直连真实邮箱，Watch/Pub/Sub 与 History 负责增量同步；[Zernio](zernio.md) 支持已绑定渠道的会话读取、现有会话回复与 Webhook 回执。配置、授权、已启用与实际健康状态分别判断。
