---
name: gmail-api
description: 开发、排查与验收搞钱办的 Gmail 官方 REST API 集成（OAuth 2.0、Pub/Sub Watch + History 增量、MIME/CID、消息级标签、发件对账、RFC 3464 DSN 退信与 Restricted Scopes 数据边界）。
---

# 搞钱办 · Gmail 官方 API 开发规范

查项目实现时，有索引先用 [CodeGraph](../../../docs/development.md#codegraph) 追踪邮件入口、任务处理函数与存储调用。对异步队列两端再核对任务类型和状态流转。

以 [Google Gmail REST API 官方文档](https://developers.google.com/workspace/gmail/api/guides/sync) 为唯一权威契约；不引入第三方代理或非官方 CLI 运行时依赖。当前 MAIN 的实现及可复现验收见 [Gmail 邮箱接入](../../../docs/gmail-mail.md) 和 [Gmail 验收指南](../../../docs/gmail-migration-acceptance.md)。

## 1. OAuth 2.0 与 Restricted Scopes 数据边界

- **最小必要 Scopes**：默认仅申请 `https://www.googleapis.com/auth/gmail.modify`、`https://www.googleapis.com/auth/gmail.settings.basic`、`openid`、`userinfo.email`、`userinfo.profile`。头像功能默认另请求可拒绝的 `contacts.readonly`、`contacts.other.readonly`，仅在实际授予时按需读取头像；拒绝不影响邮件授权，不申请通讯录写权限。默认不扩大至 `https://mail.google.com/`（完全权限）。
- **Restricted Scopes 与 Limited Use 边界**：
  - OAuth `client_secret`、`access_token`、`refresh_token` 后端加密落库（`CredentialCrypto`）；邮箱 Token 永不回显，OAuth Client Secret 仅允许按 [管理员凭据回显契约](../../../docs/contracts/integrations.md) 在显式操作时临时显示，普通响应及日志不得包含任何明文。
  - 本地数据库（PostgreSQL）与桌面离线缓存（SQLite）仅保存授权邮箱自己的邮件元数据、正文与附件缓存；严禁将邮件正文、附件、完整地址或原始 Provider 响应写入结构化日志或遥测。
  - 翻译/AI 辅助仅在用户显式触发或已开启对应策略时按需传递最小必要片段，严禁在未授权情况下自动批量向外传输真实邮件正文。
- **External Testing vs Internal 应用**：External + Testing 状态下 Refresh Token 通常 7 天过期（不同于 `users.watch` 7 天续期）；同一 Google Workspace 组织推荐自建 Internal 应用，不可假设普通 Gmail 账号同属一组织。

## 2. Watch + History 增量契约

- **双水位分离**：严格区分 `history_id`（数据库已处理游标，API `processedHistoryId`；首次回填时另有 `bootstrap_live_history_id`）与 `observed_latest_history_id`（来自 `watch` / Pub/Sub / `getProfile` 的上游观测目标）。`watch`、Pub/Sub 推送与 `getProfile` 只能唤醒或抬高观测目标，绝不跳过 `history_id`。
- **完整分页与原子落库**：`users.history.list` 必须消费全部分页（`nextPageToken`），按 Gmail `messageId` 幂等处理 `messagesAdded`、`messagesDeleted`（永久删除 ≠ `TRASH`）、`labelsAdded`、`labelsRemoved`，同记录仅在通用 `messages` 出现的 ID 也要重新获取权威内容；具体事件优先，同版本删除最高优先，通用变化不能触发新邮件通知。各变更与坏信修复意图（`gmail_bad_messages`）必须持久化、可幂等重放，全部覆盖完成才推进 `history_id`；页内独立提交与断点不等同于已处理游标推进，不跨外部网络请求持有同一数据库事务。
- **404 语义隔离**：仅 `history.list` 返回 `404` 才判定游标过期（`HistoryExpired`）并触发有界安全重建；单封邮件 `messages.get` 返回 `404` 进入独立修复，不单独作为永久删除证据，不得因此触发全量重建或误删任何邮件。
- **长期缺失引用结案**：仅对持续 404 且从未归档的 History 引用，使用完整未过滤的消息 ID 分页（含垃圾和废纸篓）、前后稳定且已处理的 History ID、重新单独 messages.get 404，以及 DB 租约/身份代次/无本地记录的原子复核结案。分页异常、游标变化、已存在的邮件或新证据一律不结案，不触发全邮箱正文下载、不推进游标。
- **Pub/Sub Push 校验**：Topic 须与 OAuth 客户端同项目**且**授予 `gmail-api-push@system.gserviceaccount.com` `roles/pubsub.publisher` 权限；服务端强制校验 OIDC JWT（Audience、Subscription、专用推送 Service Account、`email_verified`、Google JWKS），先持久化再 ACK（`204`）。

## 3. 消息级标签（Labels）操作矩阵

- Gmail 标签归属在 **Message** 而非 Thread 上；`threads.modify` 会作用于线程内全部现有成员，且新来信不会继承历史线程标签；`DRAFT` 不支持常规标签变更，严禁写入 `SENT` / `DRAFT`，严禁永久 `messages.delete`。
- 所有前端邮件动作（`unread` / `star` / `spam` / `trash` / `restore`）必须先经服务端将本地 UUID / 逻辑会话 `conversation_id` 解析并校验归属为同账号的真实 Gmail 成员消息（含合并会话），再通过 `messages.batchModify` / `messages.trash` / `messages.untrash` 精确修改：
  - **归档 / 取消归档**：GetRich 内部工作流，按当前已知逻辑会话成员冻结具体本地 ID，仅写 PostgreSQL `getrich_archived`，不请求 Gmail 修改任何标签；取消归档恢复内部收件箱状态。后来的新 INBOX 邮件自然重新打开会话，旧同步不覆盖内部状态。历史 NULL 兼容原先 Gmail 归档视图。
  - **垃圾邮件 / 恢复**：标记垃圾移除 `INBOX` 并添加 `SPAM`；恢复时移除 `SPAM`，仅非 `SENT` 消息恢复 `INBOX`。
  - **废纸篓 / 还原**：仅对非草稿消息调用 `messages.trash` / `messages.untrash`，还原后确认目标入站邮件的 INBOX 标签；保留正常 SENT 成员，不将混合会话中所有已发送邮件强制移入收件箱。

## 4. 发件、对账与 RFC 3464 DSN 退信

- **不可变提交栅栏**：入队即生成不可变 MIME 与唯一 `RFC Message-ID`；提交前持久化 DB Submit Fence，任何超时/断流/未知响应（`submitting` / `submitted_uncertain` / `accepted`）禁止二次 POST，优先读取独立持久化的可信 Gmail Message ID 核实同邮箱 `SENT` 与发件身份，允许 Gmail 改写 RFC Message-ID（另行保存真实 RFC ID，用于退信）；未知 ID 时按 `SENT` + 精确 `rfc822msgid:` 唯一匹配只读对账。快查 3/5/15/60s 后还有持久化长间隔核对（300/900/1800/3600/21600/86400 秒）。明确 HTTP 401 拒绝可在同一授权代次下受控刷新并安全重试一次，未知结果不能走此路径。HTTP 客户端明确禁用自动重试与重定向；只读请求/已明确拒绝的可重放标签操作仅在同授权代次明确 HTTP 401 时由应用层受控刷新一次，不能用于发信或创建草稿的未知结果重放。429、5xx、超时等只读查询失败独立计数与退避（最多 24 次查询错误重试），不会消耗正常的无匹配核对机会；耗尽仍为待确认/blocked，不得重发。迟到可信回执的写入、旧载荷合并、最终状态必须按相同任务行锁顺序串行；同一回执最多触发一次额外只读恢复。
- **发送并归档**：入队时冻结已知会话的可归档本地邮件 ID，发送确认后独立写入 GetRich 内部状态，绝不误归档发件期间新到达的回复或覆盖后来手动恢复。
- **RFC 3464 DSN 退信**：同步遇到 `multipart/report; report-type=delivery-status` 或 `message/delivery-status` 时，严格按同邮箱 `Original-Message-ID` 匹配唯一已发送任务，区分永久失败（`failed` / `5xx`）与临时延迟（`delayed` / `4xx`）；缺 `Original-Message-ID` 或匹配不唯一时跳过自动归因，严禁按主题猜测。

## 5. 限流、配额与错误恢复

- 遵循官方 [Gmail API Quotas](https://developers.google.com/workspace/gmail/api/guides/quotas) 方法权重与优先级调度（`Send > Interactive > BackgroundSync`）。
- 同步数量来自持久化正文计数，分母使用官方 `getProfile.messagesTotal` 观测，不以邮件数相等认定游标已追平。当前 `provider_limit` 也用于本地准入延迟；不得误称所有此类错误为 Google 返回 429。
- 429 / 403 配额错误触发邮箱级 `cooldown_until` 与单调 `cooldown_gen`；早发晚回的 `2xx` 响应绝不允许清除更新的 `429` 冷却窗口。
- 未知 `403`（含 `domainPolicy` / `orgPolicy` / `insufficientPermissions`）映射为权限受限，**不得**吊销 OAuth Refresh Token（HTTP 401 先受控刷新，不能单独作为撤权证据；仅当前授权的明确 `invalid_grant` 可按版本比较标记凭据失效）。对外部错误只保留安全白名单分类，不记录可反射的外部原始文本。
