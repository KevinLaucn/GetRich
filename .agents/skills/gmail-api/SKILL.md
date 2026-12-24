---
name: gmail-api
description: 开发、排查与验收搞钱办的 Gmail 官方 REST API 集成（OAuth 2.0、Pub/Sub Watch + History 增量、MIME/CID、消息级标签、发件对账、RFC 3464 DSN 退信与 Restricted Scopes 数据边界）。
---

# 搞钱办 · Gmail 官方 API 开发规范

以 [Google Gmail REST API 官方文档](https://developers.google.com/workspace/gmail/api/guides/sync) 为唯一权威契约；不引入第三方代理或非官方 CLI 运行时依赖。当前 MAIN 的实现及可复现验收见 [Gmail 邮箱接入](../../../docs/gmail-mail.md) 和 [Gmail 验收指南](../../../docs/gmail-migration-acceptance.md)。

## 1. OAuth 2.0 与 Restricted Scopes 数据边界

- **最小必要 Scopes**：默认仅申请 `https://www.googleapis.com/auth/gmail.modify`、`https://www.googleapis.com/auth/gmail.settings.basic`、`openid`、`userinfo.email`、`userinfo.profile`。默认不扩大至 `https://mail.google.com/`（完全权限）。
- **Restricted Scopes 与 Limited Use 边界**：
  - OAuth `client_secret`、`access_token`、`refresh_token` 仅后端加密落库（`CredentialCrypto`），严禁暴露给前端或写入日志。
  - 本地数据库（PostgreSQL）与桌面离线缓存（SQLite）仅保存授权邮箱自己的邮件元数据、正文与附件缓存；严禁将邮件正文、附件、完整地址或原始 Provider 响应写入结构化日志或遥测。
  - 翻译/AI 辅助仅在用户显式触发或已开启对应策略时按需传递最小必要片段，严禁在未授权情况下自动批量向外传输真实邮件正文。
- **External Testing vs Internal 应用**：External + Testing 状态下 Refresh Token 通常 7 天过期（不同于 `users.watch` 7 天续期）；同一 Google Workspace 组织推荐自建 Internal 应用，不可假设普通 Gmail 账号同属一组织。

## 2. Watch + History 增量契约

- **双水位分离**：严格区分 `processed_history_id`（已原子持久化完成的权威游标）与 `observed_latest_history_id`（来自 `watch` / Pub/Sub / `getProfile` 的上游观测目标）。`watch`、Pub/Sub 推送与 `getProfile` 只能唤醒或抬高观测目标，绝不跳过 `processed_history_id`。
- **完整分页与原子落库**：`users.history.list` 必须消费全部分页（`nextPageToken`），按 Gmail `messageId` 幂等处理 `messagesAdded`、`messagesDeleted`（永久删除 ≠ `TRASH`）、`labelsAdded`、`labelsRemoved`；所有写入与坏信记录（`gmail_bad_messages`）原子落库后才推进 `processed_history_id`。
- **404 语义隔离**：仅 `history.list` 返回 `404` 才判定游标过期（`HistoryExpired`）并触发有界安全重建；单封邮件 `messages.get` 返回 `404` 仅代表该消息不存在，不得触发全量重建或误删其它邮件。
- **Pub/Sub Push 校验**：Topic 须与 OAuth 客户端同项目**且**授予 `gmail-api-push@system.gserviceaccount.com` `roles/pubsub.publisher` 权限；服务端强制校验 OIDC JWT（Audience、Subscription、专用推送 Service Account、`email_verified`、Google JWKS），先持久化再 ACK（`204`）。

## 3. 消息级标签（Labels）操作矩阵

- Gmail 标签归属在 **Message** 而非 Thread 上；`threads.modify` 会作用于线程内全部现有成员，且新来信不会继承历史线程标签；`DRAFT` 不支持常规标签变更，严禁写入 `SENT` / `DRAFT`，严禁永久 `messages.delete`。
- 所有前端邮件动作（`unread` / `star` / `archive` / `spam` / `trash` / `restore`）必须先经服务端将本地 UUID / 逻辑会话 `conversation_id` 解析并校验归属为同账号的真实 Gmail 成员消息（含合并会话），再通过 `messages.batchModify` / `messages.trash` / `messages.untrash` 精确修改：
  - **归档 / 取消归档**：归档仅移除当前带有 `INBOX` 的非草稿消息；取消归档仅向非草稿、非 `SENT` 的入站消息恢复 `INBOX`，绝不把纯 `SENT` 邮件强行塞回收件箱。
  - **垃圾邮件 / 恢复**：标记垃圾移除 `INBOX` 并添加 `SPAM`；恢复时移除 `SPAM`，仅非 `SENT` 消息恢复 `INBOX`。
  - **废纸篓 / 还原**：仅对非草稿消息调用 `messages.trash` / `messages.untrash`，由 Gmail 还原原始标签。

## 4. 发件、对账与 RFC 3464 DSN 退信

- **不可变提交栅栏**：入队即生成不可变 MIME 与唯一 `RFC Message-ID`；提交前持久化 DB Submit Fence，任何超时/断流/未知响应（`submitting` / `submitted_uncertain` / `accepted`）禁止二次 POST，仅通过 `SENT` 标签 + `rfc822msgid:` 只读查询对账（3/5/15/60s 退避）。
- **发送并归档**：入队时冻结当时在收件箱中的具体消息 ID，发送确认后独立后置归档，绝不误归档发件期间新到达的回复。
- **RFC 3464 DSN 退信**：同步遇到 `multipart/report; report-type=delivery-status` 或 `message/delivery-status` 时，严格按同邮箱 `Original-Message-ID` 匹配唯一已发送任务，区分永久失败（`failed` / `5xx`）与临时延迟（`delayed` / `4xx`）；缺 `Original-Message-ID` 或匹配不唯一时跳过自动归因，严禁按主题猜测。

## 5. 限流、配额与错误恢复

- 遵循官方 [Gmail API Quotas](https://developers.google.com/workspace/gmail/api/guides/quotas) 方法权重与优先级调度（`Send > Interactive > BackgroundSync`）。
- 同步数量来自持久化正文计数，分母使用官方 `getProfile.messagesTotal` 观测，不以邮件数相等认定游标已追平。当前 `provider_limit` 也用于本地准入延迟；不得误称所有此类错误为 Google 返回 429。
- 429 / 403 配额错误触发邮箱级 `cooldown_until` 与单调 `cooldown_gen`；早发晚回的 `2xx` 响应绝不允许清除更新的 `429` 冷却窗口。
- 未知 `403`（含 `domainPolicy` / `orgPolicy` / `insufficientPermissions`）映射为权限受限，**不得**吊销 OAuth Refresh Token（仅 `401` 或刷新返回 `invalid_grant` 才标记需重新授权）。所有错误文本截断必须按 UTF-8 字符边界安全截断。
