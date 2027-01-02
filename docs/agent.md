# GetRich 统一 Agent 基础设施

## 1. 模块分层

- `getrich-core::agent`：跨模块共享的 Agent 契约（`AiModel`, `ModelCapabilities`, `AgentEvent`, `AgentRunStatus`, `AgentPreferences`, `ProviderHealth`）。
- `getrich-agent`：独立运行时 Crate，包含 `AiProvider` Trait、`ProviderRegistry`、`AgentRuntime`、`AgentExecutionPolicy` 与测试专用 `MockAiProvider`（不依赖具体供应商实现、不依赖 `getrich-db` 或 `getrich-server`）。
- `getrich-integrations::codex`：官方 `codex app-server --stdio` 进程管理、JSON-RPC 协议、授权与额度适配器。
- `getrich-db::agent`：PostgreSQL 会话、消息、运行记录与默认模型偏好持久化（`0045_agent_codex.sql`）。当前多轮上下文采用「新建 Provider thread + 服务端最近 40 条消息上下文」策略，不依赖本地原生 `thread/resume` 恢复。
- `getrich-server`：HTTP 路由（`/api/account/agent/*`、`/api/account/integrations/codex/*`）与 `POST /api/account/agent/runs` SSE 流式响应。

## 2. 例行任务的独立文本处理

[AI 智能体](contracts/routines.md#ai-智能体) 使用 `AgentRuntime::stream_isolated`。按规则所属账号读取模型偏好，默认模型不可用时停止，禁止切换其他供应商。每次生成使用独立运行 ID 和临时会话，不接受历史消息与已有会话引用，不写入助手会话记录。供应商实现需遵守 `AiStreamRequest.isolated`，只提供最终文本，禁用工具和持久会话。Codex 使用临时 thread，关闭命令工具和网页搜索，过滤中间说明，并按 thread 和 turn 匹配完成事件。

## 3. 接入新供应商的最小步骤

1. 在 `getrich-integrations/src/<provider>/` 实现外部协议与认证，并构建实现 `getrich_agent::provider::AiProvider` 的适配器（或薄封装在 `getrich-server`）。
2. 在 `getrich_server::state::build_agent_subsystems` 中将新 Provider 注册到 `ProviderRegistry`。
3. 如需要集成卡片与配置弹窗，在 `app/frontend/src/config/integrations/index.ts` 与 `ConnectionsSettings.tsx` 登记稳定 ID。
4. 掌柜助手及业务模块仅通过 `/api/account/agent/*` 与 `services/agent/index.ts` 调用，无需修改业务 UI。
