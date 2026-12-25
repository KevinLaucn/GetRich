# Gmail 官方 API 迁移与独立验收指南

> 当前维护分支：`main`，Gmail 直连从旧版 v0.1.51 迁入；正式合并版本 v0.1.53。以下是执行步骤及证据清单，不把某个历史分支测试结果当作当前提交的发布证明。运行说明见 [Gmail 邮箱接入](gmail-mail.md)。

## 1. Google Cloud Console 与 Pub/Sub 配置清单

1. **OAuth 2.0 客户端（Web application）**
   - 在 Google Cloud Console 启用 **Gmail API**。
   - **Authorized redirect URIs**：填写「设置 → 集成 → 服务连接 → Gmail」中显示的 OAuth 回调 URL（`<ORIGIN>/api/integrations/gmail/callback`）。
   - **最小必要 Scopes**：
     - `https://www.googleapis.com/auth/gmail.modify`
     - `https://www.googleapis.com/auth/gmail.settings.basic`
     - `openid`、`https://www.googleapis.com/auth/userinfo.email`、`https://www.googleapis.com/auth/userinfo.profile`
   - **OAuth 应用类型与 7 天 Refresh Token 说明**：
     - 若同意屏幕为 **External（外部）且处于 Testing（测试中）** 状态：仅 **Test Users** 列表中的邮箱可授权，且 **Refresh Token 通常在 7 天后过期**（不同于 `users.watch` 的 7 天订阅有效期）。
     - 若所有绑定邮箱同属同一个 **Google Workspace 组织**，官方推荐使用组织自有 **Internal（内部）** OAuth 应用（无 7 天 Refresh Token 过期限制）。不可假设两个普通 Gmail 邮箱同属一个组织。
     - 若面向外部通用 Gmail 账号正式上线，需发布为 Production 并完成 Google Restricted Scopes 安全验证。

2. **Cloud Pub/Sub Push 推送与 Watch**
   - 创建 GCP Pub/Sub Topic：**必须**与 OAuth 客户端处于同一 GCP 项目，**并且**为 `gmail-api-push@system.gserviceaccount.com` 授予该 Topic 的 `roles/pubsub.publisher` 权限（见官方 `users.watch` 文档：两者均需满足，缺一不可）。
   - 创建专用推送 Service Account；OIDC 由 Google Pub/Sub 服务签发。无需下载私钥或给应用服务账号广泛权限。按 [Google 已认证 Push 规范](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions) 为创建订阅的操作者配置必要的 actAs 权限，并为 Pub/Sub 服务代理授予签发 OIDC 所需权限。域组织限制如需例外只在明确授权的最小范围处理。
   - 创建 Push Subscription：
     - Endpoint URL 填写配置页显示的 `<ORIGIN>/webhooks/gmail/pubsub`。
     - **必须开启 Enable authentication（OIDC JWT）**：后端 `/webhooks/gmail/pubsub` 采用 Fail-Closed 策略，强制校验 Google OIDC 签名、Issuer、`email_verified`、专用推送 Service Account 邮箱、Subscription 名称与 Audience；未配置或 Host 不合法返回 404；Audience、服务账号或 JWT 不合法返回 401；订阅不匹配返回 403；载荷非法返回 400；验证服务或数据库暂不可用返回 503。禁用、过期配置、重复或解绑等无需继续处理的已验证通知可返回 204 而不新增入库。
     - Audience 填写同一个公开 HTTPS URL，并同步填入 GetRich 后台配置的 `OIDC Push Audience`、`Pub/Sub Subscription` 与专用推送 `Service Account Email`。
   - **验收 Ingress 无需实发邮件**：成功调用 `users.watch`（状态变更 `POST`）后，Google 会立即发送一条初始通知到 Pub/Sub；需同时验证当前授权代次与配置指纹对应的 `facai.gmail_pubsub_notifications` 持久化记录（而非仅 HTTP 204），再分别核对实际增量和正文归档。
   - 后端独立检查 Watch，按每日续订及剩余不足 24 小时触发续期，且 `watch` / Pub/Sub 只更新 `observed_latest_history_id`，绝不跳过已持久化的 `history_id`（API 显示为 `processedHistoryId`）。

## 2. 独立对账验证命令（需主人授权后执行）

> 仅在获得主人明确授权后才安装并登录 Google 官方 `gwscli`（参考 `https://developers.google.com/workspace/guides/workspace-cli`），或使用专用测试账号的最小只读 OAuth Token 调用官方 Gmail REST `GET` 接口。
> **严禁**将生产数据库中的 OAuth Token 复制到外部 CLI；**严禁**让临时 CLI 消费生产 Pub/Sub 订阅或调用 `users.watch` 覆盖正式环境注册。

1. **Google 官方 `gwscli` 只读验证（按实际版本 schema 核对后使用）**

```sh
# 先检查当前 CLI 版本的实际 schema，不假设辅助命令存在
gws schema gmail.users.getProfile
gws gmail users getProfile --params '{"userId":"me","fields":"emailAddress,messagesTotal,historyId"}'
## 将示例 ID 替换为准确 RFC Message-ID（不含首尾尖括号）
gws gmail users messages list --params '{"userId":"me","q":"rfc822msgid:sample@example.test","labelIds":["SENT"],"includeSpamTrash":true}'
gws gmail users labels list --params '{"userId":"me"}'
gws gmail users drafts list --params '{"userId":"me"}'
```

2. **官方 Gmail REST API `GET` 只读对账（`getProfile` / `history.list` / `messages.list` / `sendAs.list`）**

```sh
# 1) 只读核对当前测试邮箱基线 historyId 与邮箱地址
curl -sf -H "Authorization: Bearer $TEST_GMAIL_TOKEN" \
  "https://gmail.googleapis.com/gmail/v1/users/me/profile"

# 2) 按 RFC Message-ID 独立核对 SENT 候选。先将 TEST_RFC_MESSAGE_ID 设置为准确 ID（不含尖括号）
curl -sf -G -H "Authorization: Bearer $TEST_GMAIL_TOKEN" \
  --data-urlencode "q=rfc822msgid:${TEST_RFC_MESSAGE_ID:?请先填写RFC Message-ID}" \
  --data-urlencode "labelIds=SENT" \
  --data-urlencode "includeSpamTrash=true" \
  "https://gmail.googleapis.com/gmail/v1/users/me/messages"

# 以上 list 返回候选 ID；再用 messages.get(format=metadata) 核实 Message-ID 与 SENT 标签，确保唯一匹配。

# 3) 只读查看指定 History ID 之后的真实上游变更
curl -sf -G -H "Authorization: Bearer $TEST_GMAIL_TOKEN" \
  --data-urlencode "startHistoryId=<已处理的history_id>" \
  "https://gmail.googleapis.com/gmail/v1/users/me/history"

# 4) 只读核对已验证发件别名（sendAs）
curl -sf -H "Authorization: Bearer $TEST_GMAIL_TOKEN" \
  "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs"
```

3. **隔离测试环境 `users.watch`（状态变更 `POST`，仅限独立测试项目与测试订阅）**

> 仅在获得主人授权后，通过 GetRich 后台测试实例对独立测试邮箱触发 `watch` 绑定，观测返回的 `historyId`、`expiration` 与 Pub/Sub 立即推送的初始通知；勿使用手工 `curl` 覆盖生产 `watch`。

## 3. 数据库升级、回退限制与 Windows 客户端兼容性

- **向前兼容迁移**：`0095_gmail_native_migration.sql`、`0096_gmail_archive_writes.sql`、`0097_gmail_sync_hardening.sql`、`0098_gmail_tracking_account_connector.sql`、`0099_gmail_scoped_mail_reads_and_send_guard.sql` 不清空历史草稿、发送历史与 CRM/任务关联；历史已发布迁移 `0001`–`0094` 保持原样（checksum 不变）。
- **彻底切换与旧路由下线**：可执行 Nylas 客户端、集成配置、路由、Webhook、Worker 与前端 SDK 已移除；已发布的旧 SQL、仍兼容历史归档 connector 的数据库函数不等同于可运行旧服务，不得直接改已应用迁移；旧 `/api/integrations/nylas/*` 与 `/webhooks/nylas` 路由返回 `404`。新邮件接口统一迁移至 `/api/mail/*`，托管 Docker 由后台保存并启用 Gmail，无须设置 provider 环境变量；若旧启动配置仍显式指定 provider，使用 `GETRICH_MAIL_PROVIDER=gmail`（兼容 `FACAI_MAIL_PROVIDER=gmail`），旧 `nylas` 值在部署预检阶段即拒绝。
- **旧 Nylas 绑定与发件保护**：历史 Nylas 账号标记为 `auth_status = 'reauth_required'`；旧 Nylas `mail_send` 待确认/排队任务在迁移 `0099` 及运行时均被严格阻断（`blocked` / `nylas_migrated_blocked`），绝不通过 Gmail 重发。重新通过 Google OAuth 授权后，从 Gmail 权威数据全量/按设置范围重新同步。
- **回退限制（不可逆边界）**：旧版本回退依赖 Git 历史（`v0.1.51` / `adda3931d6a98f36e89e5778af311320a2006caa`）或旧版 Docker 镜像；**不承诺**仅切换代码即可回退数据库迁移（`0095` 起的已应用迁移）或已授权的 Gmail OAuth token / `watch` 状态。回退到旧镜像前须在评估库确认历史 Nylas 凭据与状态，且新授权的 Gmail 账号在旧镜像中不可用。
- **已移除邮箱的本机草稿**：成功解除连接后清理当前登录账号、该 opaque mailbox ID 的本机草稿及索引，不触及原 Gmail 邮件、远端草稿或服务器发件对账记录。浏览器端仅在成功读取真实邮箱目录时清理当前 Origin、当前登录账号下已不属于目录的旧草稿；缓存、加载失败、未配置集成以及需重新授权但仍出现在目录内的账号不触发清理。真实请求开始时间与本机草稿库的服务器/账号目录记录共同防止旧响应误删新草稿、切换账号以及跨标签的迟到写入。桌面 WebView 的旧键没有服务器归属，不按目录扫描其他服务器的旧草稿；明确移除当前邮箱时仅清理精确匹配的 mailbox ID。
- **旧版 Windows 客户端升级要求**：旧版 Windows 桌面客户端（`v0.1.51` 及之前）硬编码请求 `/api/integrations/nylas/mail/accounts`、`/api/integrations/nylas/mail/desktop-sync` 并依赖 `systemCapabilities.nylasEnabled`，与移除 Nylas 路由后的服务端不兼容（会收到 `404`）。升级服务端后，Windows 客户端必须同步升级至基于 MAIN 构建的 Gmail 原生版本（已切换为 `/api/mail/accounts`、`/api/mail/desktop-sync` 与 `mailEnabled`）。

## 4. 发布验收检查清单（可直接复制勾检）

### SQL 列表性能专项

`0106_mail_list_bounded_preview.sql` 保留现有列表筛选、排序和游标口径，参考 Macro [PR #14915](https://github.com/macro-inc/macro/pull/14915)，按当前页中的线程通过受限索引探测读取消息键，只为每个会话选中的一条预览加载联系人、主题和摘要字段，附件存在性使用有界探测。隔离 PostgreSQL 16 的 60,000 条模拟邮件（其中一个线程 50,000 条）对照测试：收件箱、全部、未读、收藏、已发送、垃圾、废纸篓、重要、其他、归档，含搜索和第二页，旧、新 JSON 完全相等；单次实测收件箱 1765→1031 ms、重要 2067→1147 ms。此数据非生产 SLA，仍需在不同规模和分布下持续基准测试；不牺牲业务语义换性能。

### A. 静态代码、契约与构建（每次发布重新验收）
- [ ] `cargo fmt --check`
- [ ] `node scripts/release/rust-preflight.mjs server`（Windows 原生检查在 Windows/CI 运行 `desktop` 预检）
- [ ] 按 [数据库测试](database-tests.md) 执行服务端六个 crate 测试，Windows 原生测试分别执行
- [ ] 依次执行 `npm run api:generate`、`git diff --exit-code app/contracts/openapi.json app/frontend/src/generated/api`（已提交候选版本）、`npx tsc --noEmit -p app/frontend/tsconfig.json`、`npm run check`、`npm test`、`npm run build`
- [ ] `node scripts/check-architecture.mjs`（含全仓 Nylas 防回流扫描）

### B. 隔离 PostgreSQL / Redis + Mock Gmail HTTP 全链路（每次发布重新验收）
- [ ] 按 [数据库测试](database-tests.md) 编译 bootstrap 并将其绝对路径传给 `scripts/check-db-migrations.sh`（完整验证迁移账本、升级和角色权限）
- [ ] 按 [真实 Redis 回归](database-tests.md#redis-真实回归) 使用隔离 Redis，显式要求真实集成测试；不能用普通跳过 Redis 的单测代替。
- [ ] `bash app/backend/tests/run-rust-postgres.sh`（含 `gmail_e2e_postgres`、`gmail_sync_guard_postgres`、`zernio_settings_postgres`、`mail_translation_postgres`、`integrations_e2e_postgres`、`crm_postgres`、`tasks_postgres`、`agent_postgres`、`contracts_and_protocol`）

- [ ] `node scripts/browser/mail-local-drafts.mjs --legacy-recovery`（同一隔离 Chromium profile 的 v1 IndexedDB、目录失败保留、确认目录缺失清理旧邮箱草稿与索引、保留需重新授权及其他登录账号、避免跨桌面服务器清理、明确解除连接失败／成功、零远端写入、刷新不复现；隔离 Vite 源码预览可另加 `--directory-race` 检查跨窗口迟到写入和乱序目录恢复）

### C. 本地生产 Docker 镜像与反向代理冒烟（按需在本机或 CI 执行）

先按照 [开发验证](development.md#github-自动构建镜像) 构建候选镜像 `getrich:local`。
- [ ] `node scripts/check-production-compose-image.mjs getrich:local`（实际生产镜像 + Compose + Redis + `/webhooks/nylas` 404）
- [ ] `node scripts/check-https-image.mjs getrich:local`（Caddy HTTPS + 模拟 Gmail OAuth + Pub/Sub OIDC JWT + Zernio/Frankfurter）
- [ ] `node scripts/check-mail-container-recovery.mjs getrich:local`（容器暂停/重启恢复 + Gmail 发件对账 + 坏邮件修复）

### D. 线上验收（须明确授权；每次切换按风险补验）
- [x] **真实 Google Cloud OAuth 首次授权（历史切换已验证，刷新/撤销实测另行授权）**：使用真实 Test User / Workspace 账号完成 `/api/integrations/gmail/callback` 授权。Token 刷新与撤销提示仍需隔离真实账号单独验收。
- [x] **真实 Pub/Sub Push & `users.watch`（历史切换已验证，目标版本仍应检查）**：历史生产切换期间已验证真实 Watch 和 OIDC Push 接收；当时历史回填尚未完成，未证明该封邮件由纯增量触发。
- [ ] **独立测试项目与稳态增量**：在独立 Google Cloud 项目与测试邮箱验证初始通知、增量同步、归档及端到端延迟；不复用生产订阅。
- [ ] **最小手工双向发件对账**：测试邮箱 A → B 与 B → A 各发 1 封（含 1 个允许的 `sendAs` 别名与 1 个内联 CID 图片），双方记录精确 `RFC Message-ID` 与 Gmail `SENT`/`INBOX` 只读比对，确认无重复发送、无遗漏归档。
- [ ] **真实 Windows 桌面客户端实机联调**：验证新版 Windows 安装包升级、版本协商、SQLite 缓存隔离与收发/同步。

### E. OAuth / Token / Watch 生命周期专项（0111–0112）

- Access Token 仅在即将过期或 Gmail 明确返回 HTTP 401 时刷新；按账号单飞，刷新结果按版本及授权身份比较后写入加密凭据。不将 `invalid_client`、`unauthorized_client` 或不明确的 OAuth 错误当作邮箱撤销。仅当前授权的明确 `invalid_grant` 可标记失效；旧刷新结果不能恢复已撤销的凭据。
- “删除邮箱连接”是 GetRich 本地解绑，删除本地加密凭据、停止该连接的处理，不会向 Google 执行项目级 grant revoke。Google 项目中的撤销可能使同一项目下的其他 OAuth 客户端失效；如需撤销 Google 授权，由用户在 Google 账号安全设置中单独管理。旧 Watch 至其上游到期前可能继续推送，已验证且确定属于旧/停用连接的通知直接安全确认，不再入队。停用实时推送不等于删除邮箱或关闭 History 补偿同步。
- Gmail Watch 记录实际成功续期时间及到期时间，按每日续期；只接受仍属于当前配置、授权和同步租约的响应，不能用 Watch 的 historyId 直接推进已处理游标。新授权与配置改变无需等下一次周期。真实 Watch/Pub/Sub 不健康时显示降级，History 周期补偿继续承担收件保障。
- 明确 HTTP 401 拒绝发送后，刷新该次请求所用授权，原子记录一次安全重试及原 MIME；连续 401 终止，不自动重复提交。HTTP 超时、网络中断、5xx 与不明确响应仍只进入 SENT 核对，不走这条重试路径。
- 隔离验收覆盖撤销后迟到的刷新写入、解绑/重新授权、配置错误、401 一次成功和连续 401 拒绝、Watch 续期/配置改变并行、失效通知及健康邮箱隔离。真实外部验收必须使用独立 Google Cloud **项目**和测试邮箱，不能仅更换同一项目的 OAuth Client ID；不要对生产授权执行撤销测试。

## 5. 历史实测与仍需验收的边界（2026-12-25）

以下为实际 Google 邮箱切换的证据，不是新版本的性能承诺，也不公开生产邮箱地址、密钥或邮件正文：

- 已在明确授权下完成两个 Gmail 邮箱的真实 OAuth 绑定和 Watch 注册；修正 Push Subscription 名称后观察到真实 OIDC 推送入库。
- 三封经授权的外部测试信已通过真实 Gmail 到达并归档；第三封使观测游标改变，从 GetRich 收到该通知到正文归档约 3.33 秒。当时历史回填仍在进行，不能据此证明本次正文一定由该推送触发或承诺稳态 SLA。
- 在旧、新分支测试镜像之间验证全量同步断点：暂停时 4,189 封，恢复后 4,340 封，更新镜像后 4,570 封；同一扫描批次及基线未被重置，分页游标继续推进，无重复上游 ID。App 更新后的旧租约等待约三分钟，PostgreSQL/Redis 未重启。
- v0.1.53 的本地针对性验收包括新增 0128/0129 迁移、真实 Chromium、隔离 Gmail HTTP 与受限数据库角色。正式 CI、签名 Windows 实机、真实双向发件/CID/退信、刷新令牌撤销及全量结束后的稳态 Push 延迟，必须记录各目标版本的独立实测结果。

进行诊断时区分 Gmail API、Watch 注册、真实 Push 接收、History 处理和正文持久化；单一绿色徽章或相等的邮件数不能替代整条链路证据。
