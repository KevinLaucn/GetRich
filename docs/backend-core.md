# 后端公共能力

`getrich-core` 已定义共享契约、纯规则、稳定 ID 与加解密原语。会话鉴权、运行时和具体业务编排由 `getrich-server` 负责；核心 crate 不依赖数据库、HTTP 服务端或厂商适配器。

- [后台任务](./background-jobs.md)：PostgreSQL 队列、租约与执行入口。
