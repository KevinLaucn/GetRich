# 搞钱办 · PostgreSQL 初始化

Mac mini 的本地部署编排与持久目录在 `dev/`，不发布 PostgreSQL 端口；源码及 SQL 迁移仍在仓库。生产部署使用独立目录和 [生产 HTTPS 配置](production-https.md)，不复用 `dev/` 的环境或数据。

以下源码脚本只用于本机兼容编排。生产服务器不需要仓库里的脚本、SQL 文件或开发工具链。

```sh
FACAI_DEPLOY_DIR="$PWD/dev" scripts/facai-db.sh status
FACAI_DEPLOY_DIR="$PWD/dev" scripts/facai-db.sh psql -c '\dt facai.*'
# 按需迁移，先确认目标并备份；不在每次应用启动时自动迁移。
FACAI_DEPLOY_DIR="$PWD/dev" scripts/facai-db.sh migrate
```

首次生产启动时，`migrate` 使用镜像内置的同版 SQL，等待 PostgreSQL 就绪后完成建表及有限角色设置。新库不读取旧文件，也不导入业务数据。应用不会以数据库所有者登录；需要查询或备份时，使用 PostgreSQL 容器里的客户端。单独修改 `config/postgres.env` 中的 `POSTGRES_PASSWORD` 不会替已经存在的数据库所有者轮换密码。

## 迁移与首次配置

下表前半部分记录历史基础表，保留已发布的旧连接器迁移名仅用于升级账本，不表示当前支持旧服务。

| 迁移 | 作用 |
| --- | --- |
| `0001_workspace_crm.sql` | 工作区、用户成员、设置、集成引用、CRM、来源、共用标签 |
| `0002_mail_chat.sql` | 邮件账号／线程／正文／文件夹／附件／同步进度；Chat 渠道、会话、消息 |
| `0003_commerce_jobs.sql` | 店铺、订单、Etsy 商品快照、广告日报、同步任务及运行记录 |
| `0004_default_workspace_catalog.sql` | 创建默认工作区及 10 个来源、6 个标签；不创建用户或业务记录 |
| `0005_rename_default_workspace.sql` | 更新默认工作区名称 |
| `0006_nylas_mailbox_bindings.sql` | Nylas 邮箱授权归属与最小权限角色 |
| `0011_mail_archive.sql` | 独立正文、参与人索引、附件元数据与同步断点 |
| `0012_nylas_webhook_queue.sql` | Webhook 队列、重复投递去重和独立服务权限 |
| `0013_mailbox_signatures.sql` | 按邮箱保存发件签名 |
| `0014_nylas_mailbox_disconnect.sql` | 断开邮箱连接，停止同步并保留本地归档 |
| `0015_mail_archive_repair.sql` | 精确识别缺失正文和本地删除的邮件归档 |
| `0016_mail_resync_request.sql` | 按邮箱防重复调度手动增量补齐 |
| `0029_background_jobs.sql` | 复用已有同步任务表，增加[后台任务](background-jobs.md)的租约和重试边界 |
| `0095`–`0099` | Gmail 原生授权、归档写入、同步及历史发送防重发 |
| `0100`–`0127` | 授权身份、租约和分页恢复、缓存/发送/通知一致性及性能回归 |
| `0128_gmail_pubsub_verification.sql` | 真实推送验证证据绑定当前配置及授权代次 |
| `0129_gmail_profile_sync_progress.sql` | Gmail 邮件总量观测及账户授权信息查询 |

迁移按文件名顺序执行；每个文件在独立事务中运行，记录 SHA-256 并用数据库锁串行化。已应用的迁移不可改，变更写新编号。首次预设只填默认工作区一次；后续不覆盖改名或已归档的选项。将来开户页面应在创建工作区的同一事务中复制经确认的预设，不能从别的工作区读数据。

**历史结构退役边界。** 已发布迁移中的早期报价、标签关系（`quotations`、`customer_labels`、`contact_labels`），旧聊天关系（`chat_channels`、`chat_conversations`、`chat_messages`、`chat_attachments`、`chat_conversation_labels`），以及店铺、订单、商品快照和广告日报（`store_accounts`、`orders`、`order_items`、`etsy_listing_snapshots`、`ad_daily_metrics`）不能仅凭未发现当前 Rust 读写入口视为可删除。旧聊天结构仍有 Schema 回归覆盖；店铺/订单等存在外键关系。应先核对真实数据、产品用途、升级兼容与外部消费者，再以新迁移完成明确退役；历史迁移不重写。

**来源和标签分开。** 来源是客户怎么来的：独立站、Etsy、Amazon、邮件、Instagram、WhatsApp、Facebook、微信、客户转介绍、手动录入。渠道预设不是外部服务已经授权的状态。「公海」是分配状态，不是获客来源。标签是可叠加的业务筛选：重点客户、回头客、印刷定制、等设计稿确认、报价跟进、售后；它们不会自动给客户打标，也不改变邮箱原生标签或跟进状态。
Macro 的 `crm_contact_sources` 存联系人从哪个已连接邮箱发现的证据，区别于这里的业务获客来源；它的标签选项可带颜色，按用户或团队区分。总局借鉴按工作区归属和独立标签选项，不复制 Macro 的通用属性体系。

## 使用边界

- 真实 CRM、待办与邮件使用 PostgreSQL，演示或无真实账户 API 的本机浏览器模式另有隔离存储。启用邮件归档后，可将已授权邮箱的正文和附件描述写入 PostgreSQL；不下载附件本体。详见[邮件归档契约](contracts/mail-archive.md)。

### 邮箱授权的存储边界

「设置 → 邮件」通过 Google OAuth 授权 Gmail 或 Workspace 邮箱。Google OAuth Client Secret 与每个邮箱的 access/refresh token 仅由后端加密保存，不在前端显示或写日志。一次性 OAuth intent 绑定发起会话、配置版本、回调及预期身份，提交时校验授权代次并防止迟到刷新覆盖新凭据。

Rust 应用将邮箱身份写入 `facai.mail_accounts`，OAuth 密文写入 `facai.gmail_oauth_credentials`，同步断点在 `facai.gmail_mailbox_sync`。按工作区、已授权 Gmail 账户、Google subject、应用配置与授权代次隔离；`getrich_mail_app`、`getrich_mail_sync`、`getrich_mail_webhook` 等角色遵循最小权限，不使用所有者执行应用请求。Redis 不存权威 OAuth 状态或同步游标。

[生产编排](production-https.md)将 `/opt/GetRich/data/postgres` 挂到 PostgreSQL 容器，不开放数据库端口。已有部署应明确保留原卷或原绑定目录，不能用新空目录替换旧库。只在你明确需要**全新独立环境**时才使用新的项目与独立持久目录；不会假定要导入任何历史邮箱绑定。

已有 PostgreSQL 业务数据随原库保留；历史旧服务邮箱绑定需重新执行 Google OAuth 才能连接 Gmail。不要清除客户、任务、草稿和发件历史。如果只剩旧版私有 `grants.json`，保留为私有备份，并在「设置 → 邮件」重新授权；Rust 镜像不带旧版 Node 导入器，`import-mail-bindings` 会明确拒绝，不会读写任何数据。重新授权不会自动导入旧版其他配置。

- 给 API 接库前先建立服务器端身份及工作区授权，建立最小权限应用角色，不复用迁移所有者。已加同工作区外键；**这不是 API 鉴权或行级安全策略**，不能单凭这些表对外开放。访问邮箱还要独立验证可见权限，网站访客不能读取 Chat 内部便签。
- 首先用测试邮箱验收同步：重复拉取去重；旧邮件变化对账；单文件夹历史扫描不能覆盖其他文件夹成员关系；邮箱重新授权外部 ID 改变不能盲目合并。原始 HTML 由隔离的阅读器安全展示。归档开关不启用发信或其他业务任务。

## 备份与恢复

从生产部署目录执行，命令只需要 Docker Compose 和服务器已有镜像。备份中包含业务数据，权限设为 `0600`，并另行安全保存原私有部署配置（尤其应用主密钥）及当前镜像 digest。不要把凭据和业务备份放进镜像或提交 Git。数据库 dump 不包括 Codex 的独立 `codex_data` 卷或其他进程外文件；需要保存此授权和工作目录时单独保护该卷，或者恢复后重新授权。

```sh
cd /opt/GetRich
set -e
umask 077
mkdir -p "$HOME/getrich-backups"
backup="$HOME/getrich-backups/facai-$(date +%F-%H%M%S).dump"
(set -C; docker compose exec -T postgres pg_dump -Fc --no-owner -U facai_owner -d facai > "$backup")
test -s "$backup"
docker compose exec -T postgres pg_restore --list < "$backup" > /dev/null
```

### 隔离恢复演练

先用同一个生产镜像及 PostgreSQL 大版本，在**另一个 Compose 项目、全新的数据库目录、不同回环端口**启动数据库和一次性初始化任务，让原有角色先在新实例创建。不要接入真实邮件服务。模板包含固定项目名 `getrich`，只换目录不等于换项目。必须使用独立私有配置和全新数据目录，并在每条命令显式传入同一个新项目名。以下在该隔离目录执行；`facai_restore` 是单独的新建数据库，不是应用当前连的 `facai`：

```sh
set -e
# 当前目录必须是专门创建的隔离恢复目录，绝非 /opt/GetRich
project="getrich-restore-$(date +%Y%m%d%H%M%S)"
test ! -e ./data/postgres/PG_VERSION
docker compose -p "$project" up -d --wait postgres
docker compose -p "$project" run --rm --no-deps migrate
docker compose -p "$project" exec -T postgres createdb -U facai_owner facai_restore
# 将 BACKUP_FILE 设置为待恢复的已验证备份绝对路径
test -s "${BACKUP_FILE:?请先设置备份绝对路径}"
docker compose -p "$project" exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner -U facai_owner -d facai_restore < "$BACKUP_FILE"
docker compose -p "$project" exec -T postgres psql -U facai_owner -d facai_restore -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM facai.schema_migrations;'
```

恢复后比对源库的业务计数、迁移账本和必要的账号权限；要验证应用能读历史加密记录，隔离环境必须使用备份时的主密钥。正式恢复需要独立变更计划和停机窗口，不能在生产库直接试跑 `pg_restore`。重启应用不能代替备份；不要用 `docker compose down -v` 来重启数据库。

## 数据库设计、数据保留与备份验收

- **设计与访问边界**：业务规则分层由 DB 约束（主键、外键、唯一/非空/`CHECK`）、Rust 领域逻辑与 OpenAPI 契约协同保证；严禁长事务内等待外部网络、无界查询与 N+1 扫描；不为单字段盲目建索引，也不将异构业务塞入单一 JSONB 表。
- **保留与删除策略**：邮件/消息、Webhook 接收记录、后台任务、执行历史、文件与缓存必须拥有明确的归档、软删除、永久删除或淘汰周期；去重记录在仍承担幂等保护期间不得提前清除；清理逻辑优先复用后台任务。
- **备份与 RPO/RTO**：按业务价值定义明确 RPO/RTO 目标，定期执行隔离恢复演练并校验加密主密钥与文件/库一致性；不以未演练的备份文件代替可恢复性验证。
