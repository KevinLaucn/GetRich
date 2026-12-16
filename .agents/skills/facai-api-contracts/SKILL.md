---
name: facai-api-contracts
description: 新增、修改或验收搞钱办的 HTTP 接口、前端数据访问、第三方集成和接口兼容性时使用。
---

# 搞钱办 · API 契约

站内 JSON API 以实际 Rust/Axum 路由和 Serde DTO 为准，由 utoipa-axum 输出 OpenAPI，再由 @hey-api/openapi-ts 生成类型及 SDK。读 [接口约定](../../../docs/contracts/README.md)，不新建同形的手写 Zod 或 TypeScript 契约，也不手改生成文件。

1. 在同一次路由注册中声明操作、查询、请求与响应。明确缺省、可空、分页、错误和字节上限；PATCH 不写入未传字段。Rust 必须在业务读写前验证输入。生成规范不能代替鉴权及资源归属判断。
2. 前端从 `app/frontend/src/services/http-client.ts` 经共享请求层调用生成的 JSON 操作。不要在业务组件里直接调用 SDK、`fetch` 或拼接 API URL。旧 Zod 仅校验对迁移前调用方的兼容，不是新接口的定义入口。
3. OAuth 回调、附件、MIME、SSE 按实际传输保留，不强制套 JSON。第三方凭据只在后端处理，日志不记录敏感信息。
4. 后台异步任务与延迟执行统一通过 `getrich_core::contracts::job_queue::JobQueueStore` 与 `BackgroundJobQueue`（见 [后台任务](../../../docs/background-jobs.md)），禁止业务模块自建独立队列、通用重试循环或提前引入 Redis。发信专用载荷是现有例外，新增通知任务只存引用；事件契约与当前投递边界见 [架构规范](../../../docs/architecture.md#通知边界)。
5. 运行 `npm run api:generate`、`npm run check`、`npm test` 及 Rust 测试。到实际 HTTP 入口验证请求拒绝、响应兼容与权限，不能只看定义或数量。
