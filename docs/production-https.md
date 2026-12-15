# 生产 HTTPS 部署

搞钱办采用单管理员模式。全新服务器只需在 `/opt/GetRich/` 准备 **`docker-compose.yml` 和私有 `.env`**，不需要克隆仓库、手工建数据库目录或复制 SQL。默认长期运行的只有 `app` 和 `postgres`；`migrate` 是用同一应用镜像运行的一次性初始化任务，成功即退出。

## 1. 准备配置

使用同一发布版本的 `docker-compose.example.yml` 和 `.env.example`，分别保存为 `docker-compose.yml` 和 `.env`。确保部署账号能运行 Docker Compose，`.env` 权限为 `0600`。只在私有 `.env` 填真实凭据，不要提交 Git、发到聊天或打印完整的 `docker compose config` 输出。

| 配置 | 用途 |
| --- | --- |
| `GETRICH_IMAGE` | 固定到验证过的镜像 digest，例如 `ghcr.io/kevinlaucn/getrich@sha256:<digest>`。应用与初始化任务使用同一个镜像。 |
| `GETRICH_PUBLIC_ORIGIN` | 正式 HTTPS origin，例如 `https://getrich.example.com`；不带路径、查询、片段或用户信息。应用用它校验站点并生成 OAuth 回调。仅本机或 SSH 预览可留空。 |
| `GETRICH_HOST_PORT` / `PORT` | 前者是宿主机映射端口，默认 `4178`；后者是容器内端口。绑定地址 `GETRICH_HOST_BIND` 默认 `127.0.0.1`，不要改成公网地址。这些值不改变正式 HTTPS 地址或回调。 |
| `GETRICH_ADMIN_EMAIL` / `GETRICH_ADMIN_VERIFIER` | 管理员邮箱与 scrypt 密码校验串。不填明文登录密码。生产模板要求配齐。 |
| `GETRICH_MASTER_KEY` | 32 个随机字节的无填充 base64url（43 个字符）。只在新部署生成，不能在升级、重启或换镜像时重生成。 |
| `POSTGRES_PASSWORD` 和 `GETRICH_{MAIL,WEBHOOK,SYNC,PIXEL}_DB_PASSWORD` | 独立的数据库所有者与各角色口令。每项用独立随机值（64 个十六进制字符），不复用管理员、第三方 Key 或其他角色的密码。所有者口令不注入长期运行的应用。 |
| `GETRICH_MAIL_PROVIDER` | 默认 `none`。启用 Nylas 时改为 `nylas`，另填 `NYLAS_CLIENT_ID`、`NYLAS_REGION` 和 `NYLAS_API_KEY`。仅设置 Key 不绑定任何邮箱。 |

如需一次性生成所有内部凭据，**仅首次部署**可用镜像自带的命令。先拉取已验证的镜像，再将输出直接写入尚不存在的 `.env`，不会在终端显示，也不会覆盖旧文件。若使用这种方式，不用再复制空 `.env` 模板，参照模板补齐域名、管理员等其余项即可。

```sh
# IMAGE 是你固定的正式镜像 digest / 不可变发布标签。
docker pull "$IMAGE"
(umask 077; set -C; docker run --rm --network none "$IMAGE" /usr/local/bin/getrich-app --generate-deployment-secrets > .env)
```

管理员校验串可从同版本源码的可信工作站生成，不需要把源码或 Node 安装到服务器：

```bash
read -r -s -p '管理员密码: ' password; printf '\n'
printf '%s' "$password" | node scripts/admin-password-verifier.mjs admin@example.com
unset password
```

运行时兼容文档列出的旧 `FACAI_*` 配置键，新的生产模板只使用 `GETRICH_*`。更换配置键名不是轮换密码。不要把不同值同时写入新旧键；文件式旧密钥切到 `.env` 时，应在受保护的环境中保留原值。数据库 schema、邮箱绑定和加密记录不会因为配置改名而搬迁。

## 2. 首次启动

```sh
cd /opt/GetRich
docker compose config --quiet
docker compose pull
docker compose up -d --wait
docker compose ps -a
```

`pull` 只下载镜像。第一次 `up` 才建立 `/opt/GetRich/data/postgres` 持久化目录、等待 PostgreSQL 就绪、按顺序应用镜像内的 SQL、配置最小权限角色并启动应用。所谓「迁移」在空库上就是建表及种子数据，不会从开发机、Macro、其他数据库或旧订单导入任何东西。已有库则校验已应用历史，只补缺失的 SQL，不重置数据库；失败时应用不会跳过初始化继续启动。

`docker compose ps -a` 中 `migrate` 显示成功退出是正常状态；只需 `app` 和 `postgres` 运行。不要发布 PostgreSQL 的 `5432`，不要为升级删除持久化目录，也不要用 `down -v` 处理数据。

## 3. 宿主机反代

生产编排不启动 Caddy、Nginx 或第二套路由入口。现有宿主机反代继续管理公网 `80/443`、HTTPS、证书和续期：

- 反代运行在宿主机时，把正式域名转给 `127.0.0.1:<GETRICH_HOST_PORT>`。保留请求的 `Host` 和 `Origin`；不要把任意 Host 改写成正式域名。应用不盲信 `Forwarded` 或 `X-Forwarded-*`。
- 反代也运行在容器中时，使用部署明确配置的共享应用网络（反代转到应用容器的 `PORT`），或仅绑定反代可达的私有宿主机地址；不要把反代加入数据库网络，也不要使用写死的 Docker 桥接 IP。避免暴露应用内部端口来绕过反代。
- 关闭 OAuth 回调路径上的访问日志或移除查询参数，避免记录授权码。启用 Nylas 时，在控制台登记 **`GETRICH_PUBLIC_ORIGIN` + `/api/integrations/nylas/callback`**。只修改内部端口不需要重新登记。
- [Nylas Webhook](nylas-webhook.md)、后台同步和[邮件像素](nylas-local.md#图片与邮件打开跟踪)默认关闭，只在确实需要且验收通过时开启。Webhook 和像素在同一个 Rust 应用内各用独立路由和数据库角色；像素使用专用 HTTPS 域名且只对外开放 `/mail-open/` 路径，不可把该域名转为应用的通用入口。

至少从公网验证证书可信、登录页能访问、未登录的受保护 API 被拒绝。仅容器健康不等于公网证书、正式邮箱授权、Webhook 投递或像素已验收。启用邮件能力应另做测试邮箱端到端验收。把公开入口和同步任务合并进生产应用，不会自动开启发信或开发模式的邮箱写入。

## 4. 升级和回退

### 从老编排一次性接管

老编排已经能运行时，用**副本**准备新的 `.env` 和 Compose；先安全备份旧文件与数据库，验收前不要删除。保留原 Compose 项目名（若用 `COMPOSE_PROJECT_NAME` 设置则继续保留）、实际的反代入口和私有数据目录，避免启动第二套容器或在原端口起冲突。原先使用容器反代的部署，确认 `GETRICH_HOST_BIND` 沿用反代能到达的原私有地址，或先接好共享应用网络，再更新编排；模板的回环默认值不是要求你临时换反代。

把既有凭据逐项复制至下列新变量，值保持不变。仅旧变量不存在且相应角色此前未配置口令时，生成该角色独立新值；不要把整组新生成的凭据覆盖到旧部署。

| 既有配置 | 新模板 |
| --- | --- |
| `FACAI_PUBLIC_ORIGIN`、`FACAI_PUBLIC_PORT` | `GETRICH_PUBLIC_ORIGIN`、`GETRICH_HOST_PORT`（保留原 `PORT`） |
| `FACAI_SUPER_ADMIN_EMAIL`、`FACAI_SUPER_ADMIN_VERIFIER` | `GETRICH_ADMIN_EMAIL`、`GETRICH_ADMIN_VERIFIER` |
| `FACAI_MASTER_KEY`（或原密钥文件内容） | `GETRICH_MASTER_KEY` |
| `FACAI_PG_PASSWORD`（或原数据库所有者密码文件内容） | `POSTGRES_PASSWORD` |
| `FACAI_MAIL_DB_PASSWORD`、`FACAI_WEBHOOK_DB_PASSWORD`、`FACAI_SYNC_DB_PASSWORD`、`FACAI_PIXEL_DB_PASSWORD`（或各自原密码文件内容） | `GETRICH_MAIL_DB_PASSWORD`、`GETRICH_WEBHOOK_DB_PASSWORD`、`GETRICH_SYNC_DB_PASSWORD`、`GETRICH_PIXEL_DB_PASSWORD` |
| `FACAI_MAIL_PROVIDER`，`FACAI_MAIL_PIXEL_ORIGIN`，`FACAI_FRANKFURTER_*` | `GETRICH_MAIL_PROVIDER`、`GETRICH_MAIL_PIXEL_ORIGIN`、`GETRICH_FRANKFURTER_*` |
| 既有 Nylas 配置与密钥 | 继续使用 `NYLAS_CLIENT_ID`、`NYLAS_REGION`、`NYLAS_API_KEY`、`NYLAS_WEBHOOK_SECRET`、`NYLAS_WEBHOOK_DESTINATION_ID`；如果老配置引用文件，仅复制原值，不提交文件。 |

旧数据库的内容、工作区、邮箱授权和 SQL 历史原样保留，不重新授权或重新导入。未启用的邮件开关默认继续关闭；有旧的独立同步进程时，按切换窗口先停旧进程，再开启新的应用内同步。

### 启动新版与回退

先按[数据库备份与恢复](postgresql.md#备份与恢复)安全备份数据库及现有主密钥，再固定新的 `GETRICH_IMAGE`。保留现有 PostgreSQL 大版本、原数据目录和凭据。新模板继续挂载 `/opt/GetRich/data/postgres`；线上升级前核对该目录的 `PG_VERSION` 和运行中容器的真实挂载源一致，绝不能把旧部署改挂一个空目录。有旧版独立邮件 worker 时，先停止它，再开启单体内同步，避免两个进程同时处理同一邮箱。

```sh
cd /opt/GetRich
set -e
docker compose config --quiet
# 旧库必须在线且仍挂原目录；先验证容器中的 PostgreSQL 数据目录已初始化。
docker compose exec -T postgres test -s /var/lib/postgresql/data/PG_VERSION
test "$(docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}')" = "$PWD/data/postgres"
docker compose pull app
docker compose up -d --wait app
```

不要用 `--no-deps` 跳过初始化依赖：Compose 必须等 `migrate` 成功再启动新版应用。采用新模板后，PostgreSQL 容器若因配置变更重建，也必须读原数据目录。回退前核对旧镜像能否读取新库、是否仍支持当前编排；涉及不兼容 schema 时，用已验证备份恢复到隔离环境后再决定停机切换，不覆盖唯一数据副本。

生产镜像默认进入「真实数据」，没有接入的集成显示未连接或空状态，不自动填充示例。本机开发预览仍可使用样例；浏览器中已明确选择的数据模式保留。
