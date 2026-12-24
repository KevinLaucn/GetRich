# 业务模块

现行 Rust 服务端以 `app/backend/crates/getrich-server/src/routes/` 为 HTTP 业务入口，`getrich-db/src/` 实现持久化，`getrich-core` 定义共享 DTO 及规则；前端业务位于 `app/frontend/src/features/`，由 `services/` 调用接口。

| 业务 | 当前边界 |
| --- | --- |
| 邮件 | Gmail 授权、同步、收发、归档、翻译与通知；详见 [邮件运行说明](gmail-mail.md) |
| 客户 | `routes/crm.rs`、`getrich-db/src/crm.rs`：联系人、公司、分类、关联渠道、文件与客户任务；真实模式使用服务端数据 |
| 待办 | `routes/tasks.rs`、`getrich-db/src/tasks.rs`：统一任务、关联、活动与提醒；客户相关任务不另建第二套待办系统 |
| 助手 | [Agent + Codex](agent.md)；真实运行和演示隔离 |
| 社媒聊天 | [Zernio](zernio.md)；只对已授权、已实现的渠道能力开放操作 |
| 销售、订单、库存与例行任务 | 按真实业务接入进展开发；目录、样例或连接器存在并不代表完整业务已经上线 |

新增模块先核对 [架构约定](architecture.md) 的接入清单；不预建无用目录，不绕开共享契约、权限、后台队列及缓存。
