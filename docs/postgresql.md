# 搞钱办 · PostgreSQL 初始化

Mac mini 当前从源码根目录的 `dev/docker-compose.yml` 运行（Compose 项目 `getrich-local`），PostgreSQL 挂载宿主机 `dev/data/postgres-rust`，不发布 5432。迁移前的 Docker 数据卷已移除。应用日常启停在 `dev/`，源码及 SQL 迁移仍在仓库。

从源码根目录使用数据库脚本。源码根目录没有独立编排时，脚本查找 `dev/`。其他独立部署用 `FACAI_DEPLOY_DIR` 明确指定包含 `docker-compose.yml` 的目录，可选 `FACAI_COMPOSE_ENV_FILE` 指定环境文件。

```sh
FACAI_DEPLOY_DIR="$PWD/dev" scripts/facai-db.sh status
FACAI_DEPLOY_DIR="$PWD/dev" scripts/facai-db.sh psql -c '\dt facai.*'
# 按需迁移，先确认目标并备份；不在每次应用启动时自动迁移。
FACAI_DEPLOY_DIR="$PWD/dev" scripts/facai-db.sh migrate
```

数据库密码继续来自部署编排引用的私有文件。修改密码文件不会替数据库轮换已初始化账号的密码。

## 迁移与首次配置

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

迁移按文件名顺序执行；每个文件在独立事务中运行，记录 SHA-256 并用数据库锁串行化。已应用的迁移不可改，变更写新编号。首次预设只填默认工作区一次；后续不覆盖改名或已归档的选项。将来开户页面应在创建工作区的同一事务中复制经确认的预设，不能从别的工作区读数据。

**来源和标签分开。** 来源是客户怎么来的：独立站、Etsy、Amazon、邮件、Instagram、WhatsApp、Facebook、微信、客户转介绍、手动录入。渠道预设不是外部服务已经授权的状态。「公海」是分配状态，不是获客来源。标签是可叠加的业务筛选：重点客户、回头客、印刷定制、等设计稿确认、报价跟进、售后；它们不会自动给客户打标，也不改变邮箱原生标签或跟进状态。
Macro 的 `crm_contact_sources` 存联系人从哪个已连接邮箱发现的证据，区别于这里的业务获客来源；它的标签选项可带颜色，按用户或团队区分。总局借鉴按工作区归属和独立标签选项，不复制 Macro 的通用属性体系。

## 使用边界

- CRM 仍用已有存储。启用本机邮件归档后，可将已授权邮箱的正文和附件描述写入 PostgreSQL；不下载附件本体。详见[邮件归档契约](contracts/mail-archive.md)。

### 邮箱授权的存储边界

「设置 → 邮件」选择 Google Workspace 或 IMAP。两者都走 Nylas 托管授权，回调校验成功后回到邮件设置。IMAP 要求在 Nylas 授权页配置 SMTP。密码不经搞钱办前端或后端，Nylas 管理邮箱服务商的访问及刷新令牌。Nylas 应用 API Key 独立留在 Docker secret，一次性授权码不持久化。

本机 Docker 将授权绑定写入 `facai.mail_accounts`。数据按本机工作区 `studio`、Nylas 应用与区域隔离；单独的 `getrich_mail_app` 角色只能调用绑定读写函数，不直接访问业务表。只有本机预览端点使用该角色，不能借它开放多人访问。正式上线前必须建立身份、工作区和邮箱授权检查；私有邮箱不通过这组函数开放。

已有部署的导入操作：

```sh
# 本段只用于采用发布模板的新部署；先设置 FACAI_DEPLOY_DIR，并在部署 .env 配置独立的角色密码文件。
scripts/facai-db.sh migrate
scripts/facai-db.sh mail-role
# 已将 GETRICH_IMAGE 固定到发布版本。若用 getrich:local，按本机 Docker 文档先构建。
(cd "$FACAI_DEPLOY_DIR" && docker compose pull --policy always app)
# 仅当旧私有 grants.json 含已有绑定时运行。没有则直接重新授权。
scripts/facai-db.sh import-mail-bindings
(cd "$FACAI_DEPLOY_DIR" && docker compose up -d --no-build --no-deps --wait app)
scripts/facai-db.sh psql < app/backend/tests/nylas-bindings-smoke.sql
```

导入只在命令显式执行时发生，按 grant ID 更新或插入，不改旧文件。导入后应用运行时只读写数据库；旧文件留作私有备份即可。

- 给 API 接库前先建立服务器端身份及工作区授权，建立最小权限应用角色，不复用迁移所有者。已加同工作区外键；**这不是 API 鉴权或行级安全策略**，不能单凭这些表对外开放。访问邮箱还要独立验证可见权限，网站访客不能读取 Chat 内部便签。
- 首先用测试邮箱验收同步：重复拉取去重；旧邮件变化对账；单文件夹历史扫描不能覆盖其他文件夹成员关系；邮箱重新授权外部 ID 改变不能盲目合并。原始 HTML 由隔离的阅读器安全展示。归档开关不启用发信或其他业务任务。

## 备份

```sh
umask 077
scripts/facai-db.sh backup > "$HOME/.facai-db/facai-$(date +%F-%H%M%S).dump"
```

升级前先备份并在隔离数据库验证恢复。应用重启不能当作备份；不要用 `docker compose down -v` 来重启数据库。
