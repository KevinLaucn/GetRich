# 外部集成接入约定

本文件定义职责和数据边界。Gmail 的接入与验收见 [运行说明](../gmail-mail.md)；其他服务暂不提前规定 URL 或运行栈。

| 位置                                                           | 职责                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| `app/frontend/src/pages/settings/sections/ConnectionsSettings.tsx` | 设置入口、分类与页面路由                                     |
| `app/frontend/src/features/integrations/`                          | 集成卡片、品牌展示、配置弹窗和字段渲染；不请求厂商接口       |
| `app/frontend/src/config/integrations/index.ts` | 静态服务目录、公开描述与分类；不表示已连接 |
| `app/frontend/src/config/integrations/frankfurter.ts` | 已接入的 Frankfurter 公开配置选项 |
| `app/frontend/src/assets/brands/integrations/`                     | 独立存放 Logo，按服务 ID 命名                                |
| `app/frontend/src/services/integrations/connection-state.ts` | 共享站内连接状态、在途请求去重与会话切换清理 |
| `app/backend/crates/getrich-server/src/`                            | 编排连接状态、测试、保存和权限               |
| `app/backend/crates/getrich-integrations/src/`                               | 封装该服务的 API、授权、探测和错误转换       |

新增集成，先用稳定的小写短横线 ID，例如 `gmail`；前端注册和后端连接器使用同一名称。仅展示目录时不建空连接器、不收凭据、不创建无效开关；实际跨前后端才新增共享契约。服务是否允许多账号、要不要 OAuth 回调、可选哪些同步范围，由各服务能力决定，不强塞成同一套字段。

连接状态区分「当前配置通过测试」「配置已保存」「账号已授权」。只读测试不修改业务数据、不更新已保存集成配置、不启动同步或发送邮件；Gmail 允许受控 OAuth Token 刷新及 CAS 持久化凭据；允许分阶段保存尚未完整的 Gmail 推送配置，但推送开关保持关闭；真正联通的测试结果必须对应当前已保存配置及授权身份，不把结构校验、Watch 注册或草稿结果当作真实投递。启停来自配置，不能用健康徽章倒推。显式保存失败不得覆盖之前已生效的连接；授权、断开与同步单独处理。普通接口只返回非敏感状态，OAuth Token 和原始厂商错误响应不交回浏览器。厂商地址由后端按服务限定，不信任表单传入的目标 URL。

已保存的 Google OAuth Client Secret 及 Zernio API Key 默认遮挡。管理员明确点击眼睛时，浏览器经同源 POST 提交单个字段和当前配置版本；服务器重新检查管理员会话，并仅在 HTTPS 或本机可信地址解密该字段，响应为 `no-store`。明文只在弹窗内临时展示，30 秒后、切走页面或更换配置时清除，不能当作编辑草稿，不写浏览器持久化存储。部署密钥、数据库密码和邮箱 OAuth 令牌不属于可回显凭据。

Frankfurter 用的是[按来源发布的参考汇率](https://frankfurter.dev/)，不是交易实时价。已选择的非基准资产都需有有效报价才通过验证。当前没有定时同步，旧频率字段只保留兼容。Zernio 的检测不修改外部账号；生产复用正式管理员会话，并单独验收真实授权、Webhook 和发送能力。

## 数据权威、同步恢复与请求预算

- **数据权威**：原始外部状态由对应第三方平台确认；本地投影与缓存不自动成为外部权威。禁止无条件用旧外部响应覆盖较新的本地状态，禁止每次打开页面无条件全量拉取第三方数据。
- **同步与对账**：优先「本地优先读 + 增量游标同步 + Webhook 去重 + 租约定期对账」；遇到外部结果不明确时标记 `blocked` 交由对账流程恢复。
- **外部请求边界**：所有第三方 HTTP 请求必须复用持久 `reqwest::Client`、设定显式超时与禁止不受控重定向，遵守供应商限流与有界重试（禁止多层叠加重试），并在集成停用时立即停止常规业务与附属头像查询。
- **AI 供应商边界**：AI 能力统一经 `getrich-agent` 暴露给业务模块；OpenAI Codex（`openai-codex`）通过官方 `codex app-server --stdio` 与隔离 `CODEX_HOME` 运行（见 [Codex 集成说明](../integrations/codex.md) 与 [Agent 架构](../agent.md)），停用集成立即回收运行时子进程且不删除账号凭证。
- **窄用途翻译**：[邮件翻译](../integrations/mail-translation.md) 复用 Google Cloud Translation，并提供独立的 OpenAI Responses 翻译适配器。它不是通用 Agent：无工具、无对话状态，也不复用 Codex 账号。只有管理员明确启用邮件翻译并选择提供商后才可发送邮件纯文本。连接测试只发送合成文本。

### Vaultwarden（可选工具集成）

Vaultwarden 是兼容 Bitwarden 客户端协议的 Rust 服务端。它独立部署、保存保险库和管理用户登录，GetRich 不存储保险库数据密钥、API 明文或保险库内容，也不代理客户端认证；用户明确选择服务器加密保存模式时，经过真实客户端验证的主密码由 GetRich 使用现有 AEAD 密钥存储、当前管理员会话一次性授权释放。此模式不是对 GetRich 的零知识。

- 默认无配置、无保险库导航、无 Vaultwarden 运行时请求/轮询/后台任务。独立服务不会随 GetRich 默认 Compose 自动启动或拉取。可选 vault profile 使用独立镜像、网络及外部数据卷。
- 管理员可在「设置 → 集成服务 → 工具 → Vaultwarden」填写独立服务公网 HTTPS 根地址或固定的 `/vault` 前缀（标准 443 端口）；服务测试通过 DNS pinning、禁止重定向及内网目标限制，仅访问固定的 `/api/alive`、`/api/config`、`/api/version`，验证实际协议和同一公开域名及路径前缀。服务验证不代表账号已登录。
- 管理员启用时再次实际验证服务，成功后保存公开地址及版本和配置修订号。停用保留配置且不访问独立服务。自托管服务可在同一机器上独立启动，通过独立 HTTPS 域名或精确 `/vault/` 路由连接；不扫描 Docker socket，不自动控制容器生命周期。停用或解除集成不会删除独立数据。
- 会话接口需要客户端主动发送 `x-getrich-vaultwarden: 1` 才返回已启用且已验证的可选 `vaultwardenOrigin`。普通旧客户端不会收到该新字段；关闭或未配置时不返回。Web 与桌面均按会话能力控制导航，按需加载页面。
- 保险库入口固定为 GetRich 原生 /app/vault，不跳转到容器的 Web Vault、不使用 iframe。默认正式 Web 与桌面构建不含专用 GPL SDK，仅显示尚未启用。经独立许可证与安全审查前，仅允许私有开发原型显式启用：使用官方 @bitwarden/sdk-internal 0.2.0-main.1277 Worker，浏览器直接访问配置后的 HTTPS Vaultwarden API；Token、数据密钥和保险库完整明文不经过 GetRich 后端，也不持久化在浏览器存储；已明确开启服务器加密保存时，主密码通过独立 Worker 同源请求存储及自动解锁。详见 [原生开发验收](../integrations/vaultwarden-client.md)。

本机隔离测试仅在显式构建参数 `--build-arg GETRICH_LOCAL_VAULTWARDEN_TEST=1` 的独立开发镜像、Docker 4178 回环入口及运行时 `FACAI_VAULTWARDEN_DEV_ORIGIN=http://127.0.0.1:8222` 同时存在时允许这一精确的测试地址。服务应仅监听回环 8222 端口，使用固定的开发网络别名 `getrich-vaultwarden-dev`，且公开 DOMAIN 一致；除此之外任何 HTTP、内网地址均拒绝。HTTP 仅供探活（Vaultwarden 1.38.0 的 Web Vault 注册/登录要求受信任的 HTTPS）；不应使用该 HTTP 测试入口录入真实主密码。正式镜像不启用该编译特性。账户会话读取仅使用单应用启动时载入并在配置成功提交后立即更新的非敏感内存能力快照，不查询数据库、不访问保险库。

同域路径及原生 React 保险库共享 GetRich 浏览器安全上下文，并不提供独立安全边界。Worker 可限制密钥/Token 的可见性，但不能抵御同源 XSS：表单及已显示的明文仍处于页面内存和 DOM。GetRich 会话 cookie 限定在 /api 或 /api/account，通知 service worker 限定在 /app/ 且无 fetch/cache handler。正式启用必须完成独立安全和许可证审查，不能把密码管理原型当作已审计的生产客户端。详见 [可选部署说明](../production-https.md#可选-vaultwarden-独立服务)。
