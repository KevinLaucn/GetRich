# 后端

当前没有通用业务 API 框架。已启用独立 PostgreSQL 基础库，见 [初始化与迁移](../docs/postgresql.md)。Nylas 可通过独立的 Mac 本机回环模式试用，详见 [Nylas 本地接入](../docs/nylas-local.md)。其他接入按下列结构保留。

| 目录                | 开始开发时的用途                         |
| ------------------- | ---------------------------------------- |
| `src/modules/`      | 按订单、客户、库存等业务划分模块         |
| `src/core/`         | 请求处理、错误处理、认证等跨模块基础能力 |
| `src/config/`       | 后端配置与环境变量校验                   |
| `src/integrations/` | Etsy、Amazon、邮件等外部系统适配器       |
| `migrations/`       | 按编号维护 PostgreSQL 迁移                 |
| `tests/`            | 后端单元和接口集成测试                   |

数据库使用 PostgreSQL，暂不因预留目录安装服务依赖。开发顺序见 [架构说明](../docs/architecture.md)。后端凭据不进入前端，也不使用 `VITE_` 前缀。

聊天后端接入前参照 [线程标识与在线状态契约](../docs/contracts/chat-conversations.md)。
