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
