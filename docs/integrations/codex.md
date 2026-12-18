# OpenAI Codex 集成说明

## 1. 运行架构与版本

- 采用官方 `@openai/codex`（已验证版本 `0.142.5`）的 `codex app-server --stdio` 模式，通过标准输入输出 JSON-RPC 2.0 通信，不对外暴露额外网络端口。
- 生产 Docker 镜像在构建阶段固定提取 `@openai/codex@0.142.5` 原生二进制至 `/usr/local/bin/codex`，最终镜像不包含 Node.js / npm 运行时，以非 root 用户 `1000:1000` 运行，镜像内不包含任何账号凭证；Compose 通过 named volume `codex_data:/var/lib/getrich/codex` 在只读根下持久化授权状态。
- 会话上下文策略：当前每轮对话在 Codex 侧开启新 thread 并注入服务端 PostgreSQL 持久化的最近 40 条上下文（暂不启用 Codex 原生 `thread/resume` 会话恢复）。

## 2. 账号隔离与安全策略

- 运行目录按账号作用域哈希隔离：`<app_data_dir>/ai/codex/accounts/<scope_hash>/{home, codex_home, workspace}`。
- 子进程启动时执行 `env_clear()`，仅透传基础运行环境变量及隔离后的 `HOME`、`CODEX_HOME`，严禁继承宿主机个人 `~/.codex` 登录状态，也不传入数据库密码、主密钥或第三方 API 密钥。
- 所有回合强制使用 `approvalPolicy = "never"` 与只读沙箱策略，任何服务端主动发出的权限审批请求均由客户端安全拒绝（`decline`）。

## 3. ChatGPT 授权与额度查询

- 在「设置 → 集成服务 → AI → OpenAI Codex → 管理」发起授权：
  - 远程 Docker 服务端推荐使用「设备码授权（`chatgptDeviceCode`）」，在页面查看授权链接与一次性设备码并在浏览器完成授权。
  - 本地环境也支持「浏览器 OAuth 授权（`chatgpt`）」。
- 授权成功后可查询官方 `model/list`、`account/read` 与 `account/rateLimits/read` 订阅额度窗口，关闭服务停用开关仅停止运行时而不清除账号凭证。
