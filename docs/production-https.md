# 生产 HTTPS 部署

本页适用于搞钱办 Rust 生产镜像的**单管理员**部署。公网域名、内部监听和本机回环不是同一个配置：

| 配置 | 用途 |
| --- | --- |
| `FACAI_PUBLIC_ORIGIN` | 公网 HTTPS origin，例如 `https://getrich.example.com`。不填账号、密码、路径、查询或片段；建议只写规范域名，不带结尾斜杠。应用用它校验同源请求、生成 OAuth 回调。 |
| `PORT` | 容器内非特权端口，生产配置明确填写。Compose 把同一个值交给应用、健康检查、端口映射和内置 Caddy 上游。 |
| `FACAI_PUBLIC_PORT` | 历史命名。这里仅指宿主机 **127.0.0.1** 的映射端口；公开 HTTPS 地址不使用它。留空公开 origin 时，才用这个端口支持 localhost / SSH 隧道和本机回调。 |

公网模式要求配置有效的生产管理员；应用只接受公开 origin 对应的 Host，不信任客户端送来的 `Forwarded` / `X-Forwarded-*`。同一容器启用公网模式后，不能再用 `localhost` 当成第二个登录域名。本机开发和 SSH 隧道应继续用独立的本机编排，`FACAI_PUBLIC_ORIGIN` 留空，不开启 HTTPS profile。公开 HTTPS 不启用开发登录、发信等开发写入功能，也不代表已经启用 Webhook。

## 1. 准备环境与私有文件

部署主机需要 Docker 和支持 `gw_priority` 的 Compose（至少 v2.33.1）。运维脚本从同版本源码运行，使用 Bash、Python 3、OpenSSL 和 `shasum`；Node.js 24 仅在生成密码校验串的可信电脑上使用，不安装到生产镜像。

首次部署，在仓库根目录把同版本示例复制到独立目录。已有部署先备份，再合并配置，**不要覆盖已有 .env、密钥和数据卷**。

```sh
umask 077
export FACAI_DEPLOY_DIR="$HOME/getrich-production"
mkdir -p "$FACAI_DEPLOY_DIR/private/app-data"
install -m 0600 docker-compose.example.yml "$FACAI_DEPLOY_DIR/docker-compose.yml"
install -m 0600 .env.example "$FACAI_DEPLOY_DIR/.env"
install -m 0600 app/backend/config/Caddyfile "$FACAI_DEPLOY_DIR/Caddyfile"
install -m 0600 app/backend/config/no-provider-secret "$FACAI_DEPLOY_DIR/private/empty-secret"
# 只为新部署生成 32 个随机字节的 base64url 主密钥。必须备份；不能随镜像重建。
test -e "$FACAI_DEPLOY_DIR/private/master-key" || (
  set -C
  openssl rand -base64 32 | tr '/+' '_-' | tr -d '=\n' > "$FACAI_DEPLOY_DIR/private/master-key"
)
```

在部署目录的 `.env` 编辑以下值：

- `GETRICH_IMAGE`：本次适配之后发布的新镜像，优先使用完整 digest；旧镜像不会读取新配置。
- `FACAI_PUBLIC_ORIGIN`、`PORT`、`FACAI_PUBLIC_PORT`：按上表填写。自带 Caddy 使用标准公网 80/443。
- `FACAI_UID` / `FACAI_GID`：专用部署用户的数字 UID/GID（用 `id -u`、`id -g` 查询），应用容器须能读自己挂载的密钥。
- `FACAI_APP_DATA_SOURCE`、`FACAI_MASTER_KEY_SOURCE`、`FACAI_CADDYFILE`、`FACAI_EMPTY_SECRET_SOURCE`：填上述目录或文件的绝对路径。空文件只供未启用的集成挂载。
- `FACAI_PG_VOLUME`：指定该部署独有的外部卷名。已有数据库填写**现有**卷名；不要在已有卷上生成新的数据库口令。
- `FACAI_PG_SECRET_FILE`：独立 PostgreSQL 所有者密码文件的绝对路径（新卷可由数据库脚本生成）。开启 Nylas 或 Frankfurter 时另填 `FACAI_MAIL_DB_PASSWORD_SOURCE`，用于应用最小权限角色；开启其他邮件 profiles 时再设置各自独立的密钥文件。
- `FACAI_SUPER_ADMIN_EMAIL` 和 `FACAI_SUPER_ADMIN_VERIFIER`：在可信电脑从标准输入生成校验串，只把输出写入私有 `.env`，不要写入明文密码、Git 或镜像：

```bash
read -r -s -p '管理员密码: ' password; printf '\n'
printf '%s' "$password" | node scripts/admin-password-verifier.mjs admin@example.com
unset password
```

私有 `.env` 和密钥文件使用 0600。已有部署应沿用并备份主密钥、数据库口令及应用持久目录；仅更换环境文件不会轮换现有数据库账号。只对部署用户授权，不把 `docker compose config` 的完整输出发到群聊或日志中。

## 2. 初始化数据库，启动新镜像

从匹配镜像版本的源码根目录执行：

```sh
# 首次：准备外部卷、等 PostgreSQL TCP 就绪、应用带校验和的 SQL 迁移。
scripts/facai-db.sh up
# 严格区分数据库所有者和应用用户；仅在启用 Nylas 或 Frankfurter 时运行。
scripts/facai-db.sh mail-role

(
  cd "$FACAI_DEPLOY_DIR"
  docker compose --profile https config --quiet
  docker compose --profile https pull --policy always app https-proxy
  docker compose --profile https up -d --no-build --wait app https-proxy
)
```

数据库不发布 5432。升级前执行 `scripts/facai-db.sh backup` 并验证备份；保持原有持久数据和 Caddy 的 `caddy_data` / `caddy_config`。必要时执行 `scripts/facai-db.sh migrate`，不要修改已应用的迁移 SQL。数据库脚本使用 PostgreSQL 容器内的 `psql` / `pg_dump`，不依赖应用镜像中的 Node。旧 Node 邮箱绑定导入不受 Rust 生产镜像支持；如从旧文件迁移，保留私有备份，在页面上重新授权。详见 [PostgreSQL 初始化](postgresql.md)。

## 3. HTTPS、反代和 Nylas

- **使用模板自带 Caddy**：核对 DNS 指到这台服务器且公网 80/443 由 Caddy 独占；Caddy 负责证书、续期和 HTTP 跳转。如果服务器已有反代，不要再启用 `https` profile。
- **使用已有反代**：只启动 `app`，现有代理管理 80/443 和 TLS，转发到 Compose 的回环映射；若代理也在容器内，将它接到应用网络，用 `app:PORT`。只接收配置的域名，保留原始 Host 和 Origin，不把任意 Host 重写为正式域名，也不跳过后台会话校验。应用端口和数据库不得对公网发布。不要把带查询参数的 OAuth 请求写进代理访问或错误日志。
- **Nylas 授权**：用 `FACAI_MAIL_PROVIDER=nylas` 启用；设置 Client ID、区域和私有 API Key 文件。在 Nylas 控制台登记 **公开 origin + `/api/integrations/nylas/callback`**，例如 `https://getrich.example.com/api/integrations/nylas/callback`。应用启动授权、检查登记及换取令牌都生成同一个地址，不单设回调环境变量。改内部端口无须改登记；改公开域名则要重新登记。操作人员自己完成邮箱授权。
- **可选邮件入口**：[Nylas Webhook](nylas-webhook.md) 是单独的签名入站端点，不是 OAuth 回调；自带 Caddy 默认不转发它。跟踪像素也继续使用独立来源与角色。这两项不要和公开应用混用端口或权限。

本地隔离验收：`node scripts/check-https-image.mjs getrich:local`。该检查使用临时 TLS、数据库、测试账号及模拟 Nylas，不触发真实邮箱授权。公网证书签发、目标服务器网络及真实供应商授权须在正式部署时另外验证。
