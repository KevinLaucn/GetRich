# 外部服务连接器

此处是后端连接器的唯一目录。接入服务时按提供方建子目录，例如 `etsy/`、`amazon/`、`nylas/`。先实现实际用到的能力，不预建空目录、框架或统一插件系统。

- 连接器负责外部 API 请求、厂商鉴权、错误转换等提供方相关细节；密钥和 OAuth Token 仅由后端管理。
- 业务模块负责何时同步、业务规则及数据持久化。连接器不引用设置 UI，也不决定业务流程。
- 系统设置通过自己的后端 API 读取连接状态、发起绑定或断开，只返回可展示的状态和元数据，不返回密钥或 Token。前端不直接请求外部厂商 API。
- Nylas 已有本机专用适配器。Zernio 提供[本机管理员只读连接检测](../../../docs/zernio.md)；没有配置凭据或完成授权时不展示已连接。

配套结构见 [外部集成接入约定](../../../docs/contracts/integrations.md)。接入时按前端注册的同一服务 ID 建目录；连接管理、权限和保存编排放在 `backend/src/modules/integrations/`，厂商适配器不依赖业务模块。现在不预建空连接器。

- 邮箱绑定文件按实际存储命名：`json-binding-store.mjs`、`server-configured-bindings.mjs`（包括旧迁移适配）、`postgres-bindings.mjs`。正文归档保持独立。Frankfurter 客户端只请求公开汇率；配置与迁移属于业务模块和数据库，不由客户端建表。
