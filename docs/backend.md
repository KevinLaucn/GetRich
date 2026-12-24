# 后端

应用的生产后端是 Rust/Axum 模块化单体。工作台 API、邮件回调、像素及后台同步共用应用运行时，但保留独立路由、模块、数据库角色和开关。PostgreSQL [初始化与升级](postgresql.md) 使用镜像的一次性入口。Gmail 的本机授权、同步与故障恢复见 [邮件接入](gmail-mail.md)。以下是源码组织中对应的职责。

| 目录                | 开始开发时的用途                         |
| ------------------- | ---------------------------------------- |
| 服务端业务模块      | 按订单、客户、库存等业务划分模块         |
| `getrich-core`         | 请求处理、错误处理、认证等跨模块基础能力 |
| `getrich-server/src/config.rs`       | 后端配置与环境变量校验                   |
| `getrich-integrations` | Etsy、Amazon、邮件等外部系统适配器       |
| `app/backend/migrations/`       | 按编号维护 PostgreSQL 迁移                 |
| `app/backend/tests/`            | 后端单元和接口集成测试                   |

数据库使用 PostgreSQL，暂不因预留目录安装服务依赖。开发顺序见 [架构说明](./architecture.md)。后端凭据不进入前端，也不使用 `VITE_` 前缀。

聊天后端接入前参照 [线程标识与在线状态契约](./contracts/chat-conversations.md)。
