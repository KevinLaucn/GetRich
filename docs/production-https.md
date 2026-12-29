# 生产 HTTPS 部署

搞钱办采用单管理员模式。生产服务器不需要克隆仓库、手工建数据库目录或复制 SQL。默认长期运行 `app`、`postgres`、`redis` 三个服务；Redis 为可降级的加速层，不存业务权威数据；`migrate` 是用同一应用镜像运行的一次性初始化任务，成功即退出。

## 1. 准备配置

使用同一发布版本的部署示例，放到 `/opt/GetRich/`：

```text
/opt/GetRich/
├── docker-compose.yml    # 复制 docker-compose.example.yml
├── .env                  # 复制 .env.example，配置镜像、端口及可选 Redis 运行模式
├── config/
│   ├── app.env           # 复制 config/app.env.example
│   ├── postgres.env      # 复制 config/postgres.env.example
│   └── database-roles.env # 复制 config/database-roles.env.example
└── data/postgres/        # 第一次启动创建；已安装的站点始终保留原目录
```

使用支持 `env_file.format: raw`、`--env-from-file` 和 `gw_priority` 的 Docker Compose。让部署账号可以读这些配置，建议 `config/` 权限为 `0700`、所有私有环境文件为 `0600`；复制时用 `umask 077`。不要提交、转发真实配置，也不要打印完整的 `docker compose config`。服务配置文件一行一个 `KEY=value`，不加引号或行尾注释。

| 文件 | 配置与使用者 |
| --- | --- |
| `.env` | Compose 用 `GETRICH_IMAGE` 固定已验证的镜像 digest；应用与初始化任务使用同一镜像。宿主机默认从 `127.0.0.1:4178` 访问（`GETRICH_HOST_BIND` / `GETRICH_HOST_PORT`）；容器监听由 `PORT` 指定。端口不改变正式 HTTPS 地址或 OAuth 回调。默认 `GETRICH_REDIS_MODE=hybrid`、`GETRICH_REDIS_URL=redis://redis:6379`；有意关闭 Redis 使用 `disabled`，只加速缓存使用 `cache_only`。 |
| `config/app.env` | 只给应用：`GETRICH_PUBLIC_ORIGIN` 为正式 HTTPS origin，不带路径、查询、片段或用户信息；仅本机或 SSH 预览可留空。配置 `GETRICH_ADMIN_EMAIL`、`GETRICH_ADMIN_VERIFIER`（不要写明文密码）、`GETRICH_MASTER_KEY`（32 个随机字节的无填充 base64url），以及可选的专用像素域名。密钥职责分离使用下方一次性离线切换；切换后还必须提供 `GETRICH_STABLE_ID_KEY` 和 `GETRICH_VISITOR_SIGNING_KEY`。邮件 R2 缓存为可选：仅在此文件配置 MAIL_R2_*，先建立私有桶并设置 mail/ 30 天生命周期；不配置则继续 Gmail 回源。 |
| `config/postgres.env` | 只给 PostgreSQL 和初始化任务：`POSTGRES_PASSWORD`，应用不会得到数据库所有者口令。 |
| `config/database-roles.env` | 只给应用和初始化任务：`GETRICH_{MAIL,WEBHOOK,SYNC,PIXEL}_DB_PASSWORD`；每项用独立随机值（64 个十六进制字符），不复用所有者或其他角色密码。 |

**仅首次部署**可使用固定镜像中的 `--generate-deployment-secrets`。先拉取已验证镜像，把生成结果写入仅部署账号可读的临时文件；按变量名分别填入上表的三个私有配置文件，再移除临时文件。不要把结果整体写进 `.env` 或 `app.env`，也不要在升级时重生成现有主密钥或数据库密码。

```sh
set -e
# 仅提取 .env 中已经核实的非秘密镜像摘要，不执行整个环境文件
IMAGE="$(sed -n 's/^GETRICH_IMAGE=//p' .env)"
printf '%s\n' "$IMAGE" | grep -qE '^[^[:space:]]+@sha256:[0-9a-f]{64}$'
docker pull "$IMAGE"
(umask 077; set -C; docker run --rm --pull never --network none "$IMAGE" /usr/local/bin/getrich-app --generate-deployment-secrets > config/generated.env)
```

管理员校验串可从同版本源码的可信工作站生成，不需要把源码或 Node 安装到服务器：

```bash
read -r -s -p '管理员密码: ' password; printf '\n'
printf '%s' "$password" | node scripts/admin-password-verifier.mjs admin@example.com
unset password
```

业务集成的凭据在后台集成设置中保存，运行时应用从数据库读取。Gmail OAuth Client ID/Secret 凭据不等于已授权邮箱；新站点还需在「设置 → 邮件」中完成真实 Google OAuth 授权连接邮箱。由旧环境迁入集成设置见下方升级步骤。

## 2. 首次启动

```sh
cd /opt/GetRich
grep -qE '^GETRICH_IMAGE=[^[:space:]]+@sha256:[0-9a-f]{64}$' .env
docker compose config --quiet
docker compose pull
docker compose up -d --wait
docker compose ps -a
```

`pull` 只下载镜像。第一次 `up` 才建立 `/opt/GetRich/data/postgres` 持久化目录、等待 PostgreSQL 就绪、按顺序应用镜像内的 SQL、配置最小权限角色并启动应用。所谓「迁移」在空库上就是建表及种子数据，不会从开发机、Macro、其他数据库或旧订单导入任何东西。已有库则校验已应用历史，只补缺失的 SQL，不重置数据库；失败时应用不会跳过初始化继续启动。

`docker compose ps -a` 中 `migrate` 显示成功退出是正常状态；正常应见 `app`、`postgres`、`redis` 运行；`docker compose exec -T redis redis-cli ping` 可检查内部 Redis。Redis 默认无持久化、限制内存 256 MiB（容器 320 MiB），不可用时应用以 PostgreSQL 为权威降级。不要发布 Redis 的 `6379` 或 PostgreSQL 的 `5432`，不要为升级删除持久化目录，也不要用 `down -v` 处理数据。

## 3. 宿主机反代

生产编排不启动 Caddy、Nginx 或第二套路由入口。现有宿主机反代继续管理公网 `80/443`、HTTPS、证书和续期：

宿主机 Caddy 可以直接指向回环映射。把此站点块加入现有 Caddy 配置，不要启动第二个反代。替换域名和宿主机绑定端口，保留原始 HTTP `Host`、`Origin`；应用不以代理头推导公开地址。

```caddyfile
getrich.example.com {
    reverse_proxy 127.0.0.1:4178 {
        header_up -Forwarded
    }
}
```

如果现有 Caddy **本身在容器内**，它的 `127.0.0.1` 不是宿主机。优先在它的持久编排和 GetRich 的私有 `docker-compose.override.yml` 中同时接入一个明确的外部代理网络，只把 GetRich 的应用加入，不把数据库或迁移任务加入。应用保留回环映射作维护入口；Caddy 上游改为共享网络内的 `getrich-app:<PORT>`。不要使用写死的 Docker 桥接 IP，也不要为此把应用端口绑定公网。

```yaml
services:
  app:
    networks:
      edge:
        aliases:
          - getrich-app
networks:
  edge:
    name: getrich-proxy
    external: true
```

这个例子要求外部网络 `getrich-proxy` 已创建，并已在 Caddy 自身的编排中配置；先用 `docker compose config --quiet` 检查合并后的配置。保留默认应用出口网络和内部数据库网络。复用 Caddy 只新增 GetRich 专属站点，不改已有应用的域名、证书和路由。

- 关闭 OAuth 回调路径上的访问日志或移除查询参数，避免记录授权码。启用 Gmail 时，在 Google Cloud Console 登记 **`GETRICH_PUBLIC_ORIGIN` + `/api/integrations/gmail/callback`**。只修改内部端口不需要重新登记。
- 在后台 Gmail 集成设置中填写 Google Cloud OAuth 凭据、Pub/Sub Project / Topic / Subscription、OIDC Audience 与专用推送 Service Account 邮箱，（不需要下载 Service Account 私钥；按 [Gmail 验收指南](gmail-migration-acceptance.md) 配置同项目 Topic、发布者及 OIDC IAM 权限），并在 Google Cloud Pub/Sub 登记推送地址 **`GETRICH_PUBLIC_ORIGIN` + `/webhooks/gmail/pubsub`**；同时在「设置 → 邮件」按账号开启邮件打开跟踪。Pub/Sub 推送与像素在同一个 Rust 应用内各用独立路由和数据库角色。像素可使用专用 HTTPS 域名，也可将 `GETRICH_MAIL_PIXEL_ORIGIN` 配置为与 `GETRICH_PUBLIC_ORIGIN` 相同的 HTTPS 域名，只对 `/mail-open/` 像素路径免登录放行并关闭访问日志。

至少从公网验证证书可信、登录页能访问、未登录的受保护 API 被拒绝。仅容器健康不等于公网证书、正式邮箱授权、Webhook 投递或像素已验收。启用邮件能力应另做测试邮箱端到端验收。同一应用内的收发和邮件状态写入仍要求有效会话、同源请求及实际邮箱授权；公开入口上线不等于各项集成都已验收。

### 可选 Vaultwarden 独立服务

默认 GetRich 主 Compose 不启动、拉取或依赖 Vaultwarden；`vaultwarden` 属于可选 `vault` profile，仍使用独立网络、容器、镜像和外部持久卷（无共享 PostgreSQL、Redis 或 Docker socket）。只有启用保险库时操作该服务。配置主项目 `.env`（不写进 GetRich App 环境）：

```sh
# .env：使用实际 HTTPS 域名（根地址或 /vault，无末尾斜杠）
GETRICH_VAULTWARDEN_PUBLIC_URL=https://app.chnprints.com/vault
```

在部署目录准备版本锁定的 [Dockerfile.vault](../Dockerfile.vault)，构建独立镜像，首次初始化时单独创建外部卷。已有保险库直接复用原卷，不重新创建内容：

```sh
docker build -f Dockerfile.vault -t getrich-vault:1.38.0 .
docker volume inspect getrich-vaultwarden_vaultwarden_data >/dev/null 2>&1 || \
  docker volume create getrich-vaultwarden_vaultwarden_data
docker compose --profile vault config --quiet
docker compose --profile vault up -d --no-deps --pull never vaultwarden
docker compose --profile vault ps vaultwarden
```

版本锁定为 upstream 1.38.0 官方多架构 manifest（自动选择宿主机架构），本地独立镜像名 `getrich-vault:1.38.0`、容器 `GetRich-Vault`；回环端口 8223 指向独立服务。`/data` 使用外部命名卷 `getrich-vaultwarden_vaultwarden_data`，请勿删除该卷、勿运行 `down -v`。默认关闭公开注册及普通用户邀请，初始化账号需通过 Vaultwarden 官方管理员预邀请流程单独处理（切勿把主密码写入环境变量或日志）；没有管理员令牌时管理入口不可用。未启用 profile 时无需新镜像和该数据卷。主应用升级不能顺带开启 vault profile；仅保险库更新时明确更新、启动该服务，不运行全站 `up`。

将 [示例处理器](examples/vaultwarden/Caddyfile) 合并到**现有** GetRich HTTPS 站点。它仅对精确 `/vault` 做 308 跳转到 `/vault/`，只将 `/vault/*` 原路径转发到回环 8223，不 strip 前缀；Caddy 自动处理 WebSocket 升级。其他所有路径，包括 `/app/tools/vault`（GetRich 导航）、`/api/` 和 `/webhooks/gmail/pubsub`，保持原有 GetRich 路由。Vaultwarden 路径禁用访问日志，上游响应头限制 64 KiB，使用现有 Caddy 全局请求头限制，不改全站策略。反代仅在保险库路径过滤 GetRich 保留 cookie 名称前缀 getrich_ 和 fcj_，拒绝上游同名前缀 Set-Cookie（转为空值，浏览器忽略），保留 Vaultwarden 自己的 cookie 和 Authorization；这些规则适用于同一 reverse_proxy 的普通 HTTP 及 WebSocket 握手。先 `caddy validate --config /etc/caddy/Caddyfile`，确认现有站点中没有重复或更宽的路径处理器，再执行配置热重载，不重启 GetRich 或数据库。

若反代运行在容器内，不能直接使用宿主机的 127.0.0.1:8223。优先让反代与独立 Vaultwarden 加入专用外部代理网络，由明确别名提供上游；若现有 Caddy 已通过宿主机桥接连接其他上游，可在主 Compose 的 vaultwarden ports 额外绑定已核实的私有桥接 IP（生产示例为 `172.17.0.1:8223:80`），不绑定公网地址。两种方案均不加入 GetRich database 网络。现有其他 GetRich 路由和服务配置保持不变。同一 Compose 内独立升级、停止和启动 profile 服务，始终明确指定 `vaultwarden`。比如 `docker compose --profile vault stop vaultwarden` 后独立测试 GetRich 登录/邮件，再 `docker compose --profile vault start vaultwarden` 恢复。

验收：公开可信 HTTPS 下 `/vault/api/config` 必须返回包含 `/vault/api`、`/vault/identity`、`/vault/notifications` 的 Vaultwarden 配置，`/vault/api/version` 返回 1.38.0；`/api/account/session` 仍然走 GetRich；`/webhooks/gmail/pubsub` 及 `/app/mail` 的原路径不变。用隔离测试账号完成注册、登录、同步、锁定后，在 GetRich 集成设置填写 `https://app.chnprints.com/vault` 验证并启用，Bitwarden 客户端自托管地址也填写同一 URL。GetRich 默认发布客户端仅验证服务连通；私人原生客户端账号验证后，如明确开启服务器加密保存，可将密码加密保存；服务器主密钥控制方可解密，区别于零知识客户端模式。 若本地开发容器因 Clash Fake-IP 等代理 DNS 返回 198.18.0.0/15 等保留地址，服务测试会按 SSRF 安全规则拒绝目标；不要放宽规则。应先独立核验公开 DNS 和原域名 HTTPS 证书，必要时在本机私有开发 Compose override 的 app 服务针对唯一已验证域名配置 `extra_hosts`，使用本地环境变量保存真实公网 IP。代理恢复真实 DNS 后移除此条映射；不要将本地固定 IP 写入业务源码或正式编排。

**安全边界：** 同域不同路径共享浏览器 origin，其 JavaScript、存储及同源请求权限不是隔离的。路径分流、独立容器、会话 cookie Path 与 GetRich 限定在 /app/ 的 service worker 仅防止意外路由/缓存串扰，不能防止同源 XSS；GetRich 与保险库任一方遭受脚本注入都可能危及另一方。更强的隔离方案是独立域名/子域名，仍受 GetRich 支持。切勿放宽 GetRich 全局 CSP、跨域认证或 cookie 安全属性。

## 4. 升级和回退

### 从老编排一次性接管

老编排已经能运行时，用**副本**准备新的配置；先安全备份旧文件与数据库，验收前不要删除。保留原 Compose 项目名（包括现有 `COMPOSE_PROJECT_NAME`）、实际反代入口和持久数据目录。不改旧库密码，不重新初始化已有库。

| 既有配置 | 新模板位置 |
| --- | --- |
| `GETRICH_IMAGE`、`PORT`、`GETRICH_HOST_BIND`、`GETRICH_HOST_PORT`（旧 `FACAI_PUBLIC_PORT`） | `.env` |
| `GETRICH_PUBLIC_ORIGIN`（旧 `FACAI_PUBLIC_ORIGIN`）、管理员邮箱/校验串（旧 `FACAI_SUPER_ADMIN_EMAIL`、`FACAI_SUPER_ADMIN_VERIFIER`） | `config/app.env` |
| `GETRICH_MASTER_KEY`（旧 `FACAI_MASTER_KEY`，或旧密钥文件原值）、像素域名 | `config/app.env` |
| `POSTGRES_PASSWORD`（旧 `FACAI_PG_PASSWORD`，或旧密码文件原值） | `config/postgres.env` |
| 邮件各角色口令 `GETRICH_{MAIL,WEBHOOK,SYNC,PIXEL}_DB_PASSWORD`（旧 `FACAI_` 同后缀，或各自旧密码文件原值） | `config/database-roles.env` |
| Gmail OAuth 与 Pub/Sub | 后台集成设置；旧 Nylas 凭据不能导入为 Gmail 授权，必须重新配置并授权邮箱 |
| Zernio API Key | 后台集成设置，或仅按一次性导入示例允许的键导入；不放进长期环境文件 |
| Frankfurter 等旧业务参数 | 如仅旧环境配置过汇率，用一次性导入；数据库已有设置优先，不要把原环境变量整份注入新容器 |

只在旧角色从未配置口令且新版本需要时，生成该角色的独立新口令；不要整组覆盖。旧 PostgreSQL 库中的工作区、邮箱授权和 SQL 历史原样保留。切换时若有旧版独立同步进程，先停旧进程再启用应用内同步。不要让新旧进程同时处理相同邮箱。

#### 凭据主密钥一次性离线切换（必须计划执行，不在普通升级中自动发生）

0159 仅新增非秘密指纹记录。以前只配置 `GETRICH_MASTER_KEY`（兼容旧 `FACAI_MASTER_KEY`）的部署可以先保持旧密文运行，直到管理员安排停机并完成本步骤；不要直接更换主密钥。切换完成后运行时仅使用当前 AEAD 密钥，另外两个职责分离的用途中：

- `GETRICH_MASTER_KEY`：AES-256-GCM 加密/解密现有第三方凭据。
- `GETRICH_STABLE_ID_KEY`：保留旧主密钥材料，原有邮件账号、Watch 重试、通知归属和其他 HMAC 稳定 ID 字节级结果不变，不用于凭据解密。
- `GETRICH_VISITOR_SIGNING_KEY`：保存由旧密钥推导出的专用签名材料；原访客 HMAC 的 64 字节 ASCII hex 密钥保持原样，已有未过期访客凭据不因本次切换失效。

每个变量均为独立 32 字节无填充 base64url（43 字符），或仅使用对应 `_FILE`。严禁同时提供直接值和文件；两个新用途必须一起配置。新旧环境变量别名若同时设置且不同，启动失败。离线工具验证稳定 ID 和访客签名指纹相同，按实际旧密文 AAD 加密并重新解密核验。成功提交后，启动时必须与数据库记录的三个非秘密 key ID 完全匹配；缺失、错误、混合密钥配置或尚未记录的分离配置均拒绝启动，不会降级尝试旧主密钥。若怀疑旧材料已经泄露，不应直接保留旧身份或签名材料，须另行制定身份/签名轮换计划，本工具仅处理正常职责分离。首次切换为了保持稳定 ID，必须保留原密钥字节作为 identity key；其派生签名材料也与旧密钥有关，因此不等同于彻底销毁旧材料或实现旧身份/签名材料的统计独立。旧备份仍需独立保护。

**范围与停机准备**

| 表和字段 | 现有 AEAD AAD |
| --- | --- |
| `integration_settings.encrypted_config` | integration-settings / studio / provider |
| `integration_oauth_intents.encrypted_payload` | integration-oauth-intent / studio / state_digest |
| `gmail_oauth_credentials.encrypted_tokens` | gmail-oauth-tokens / workspace UUID / account UUID |
| `vaultwarden_connection.encrypted_master_password` | vaultwarden-master-password / studio / revision UUID |
| `mail_push_subscriptions.encrypted_subscription` | mail-web-push / 用户类型 production-admin 或 local-preview / device UUID |
| `gmail_oauth_pending_states` | 临时 Gmail 授权状态；任何未过期记录都使切换拒绝，等待 TTL 后仅清理已过期记录，不触碰 Gmail 已授权账号 |

先独立备份/恢复演练原 PostgreSQL 与旧密钥。数据库备份应加密保存（参照[数据库备份与恢复](postgresql.md#备份与恢复)），三份密钥及旧密钥的受控备份须与数据库备份分开保存。不要打印、粘贴或通过终端命令行传真实密钥；在私有环境文件或只读密钥文件中注入。以下命令仅为授权后的管理员操作方案，开发或普通上线不运行本工具。

1. 保留已验证镜像摘要、旧配置和旧密钥；确保新版本 SQL 迁移已运行。停止 `app` 及任何旧独立 webhook/同步/发送 worker；工具检测本数据库四个服务角色的现存连接并尝试 NOWAIT 排他锁，发现活跃服务立即失败。保持停机直至配置切换验证完毕。
2. 在受限目录中一次性准备旧密钥文件（0600）及新的私有目录（工具要求新建，不覆盖）。容器用户为 UID 1000，部署账号应核对绑定目录的所有权及权限，不要为解决挂载问题放宽 group/other 权限。以下假设 `KEY_DIR` 是宿主已准备好的 **绝对私有目录**，其中 `legacy.key` 为现有主密钥原值，未在终端输出。若旧配置使用文件，复制核实的原文件；直接变量可以在受控环境中提取至私有文件，不执行或打印整个环境文件。

```sh
# 在 /opt/GetRich 中执行，须已完成独立备份并停止 app 及独立 worker。
docker compose stop app
docker compose run --rm --no-deps migrate
# 首次分离旧密钥，生成三份私有文件，输出只有非秘密状态。
docker compose run --rm --no-deps -v "$KEY_DIR:/run/credential-keys" migrate \
  /usr/local/bin/getrich-bootstrap --prepare-credential-keys \
  /run/credential-keys/legacy.key /run/credential-keys/new
```

3. 核对新私钥目录所有者及安全备份。只读 Dry Run：实际解密全部旧密文、内存重加密并验证，输出各表计数及 key ID；任何数据失败均无提交，等待未过期的 Gmail OAuth intent 后再进行。执行命令与 Dry Run 完全同一入口，只改变模式：

```sh
# 完成 dry-run 并核对输出，再明确批准执行；将 mode 参数逐次改为 execute、verify。
docker compose run --rm --no-deps -v "$KEY_DIR:/run/credential-keys:ro" migrate \
  /usr/local/bin/getrich-bootstrap --rotate-credentials dry-run \
  /run/credential-keys/legacy.key /run/credential-keys/new/encryption.key \
  /run/credential-keys/new/stable-id.key /run/credential-keys/new/visitor-signing.key
```

上面的参数只有路径。工具在一次 PostgreSQL 事务内完成所有重加密、实际行返回值验证、身份/签名指纹写入，Gmail 授权代次和 Token 版本、配置 revision、设备订阅归属、业务数据等保持原样。任何错误回滚全部写入。重复执行已成功的方案只核验现有目标密文，不重新加密；未记录/混合密文或错误 key ID 直接失败。务必核对三次输出的表计数。

4. 停机期间原子替换 `config/app.env`（保留权限 0600、同目录临时文件再 rename），填入三份新文件中的对应值，或通过已审核的 Compose 只读 secret bind mount 各自的 `*_FILE` 路径；不要把原主密钥作为运行时解密密钥使用；首次切换仅作为稳定 ID 密钥保留其材料。不要将原密钥/新密钥复制至镜像、迁移器长期环境或数据库备份。GETRICH_MASTER_KEY 的新值必须是 `encryption.key`，不是 `stable-id.key`。
5. 以已验证镜像启动 App，确认 readiness 正常，检查原邮箱、Gmail 收发/Watch、集成配置、Vaultwarden 解锁、浏览器订阅与访客会话。真实联调仍需单独授权；不能以容器启动或迁移计数替代实际业务验收。

输出的 `webdav` 计数只包含已加密保存的应用密码。轮换保持 WebDAV 校验值和授权代次不变，已有客户端可继续使用原密码。仅有校验值的旧凭据无需补录或重置。

**回滚与后续轮换**

- 未提交：数据库事务自动回滚，旧配置继续可用。
- 已提交但新 App 未启动：以同一个已验证新版本维护命令交换 source/target 文件路径，先 `dry-run` 再 `execute`、`verify`；明确反向加密完成后恢复原配置。首次切换的反向目标为旧单密钥，恢复原一项设置，移除新两项设置；数据库指纹也在同一事务更新。
- 新 App 已运行并发生真实 Token 刷新/业务写入：不要覆盖数据库或恢复旧备份。需要回退时停全部服务，使用同样的反向加密流程转换**当前**凭据，保留当前行及版本；应用版本兼容 SQL 的要求仍按下文执行。备份只用于真正灾难恢复；先在隔离环境确认数据与对应密钥可恢复。
- 以后仅轮换凭据加密密钥时，保留原 stable-id / signing 文件，并独立安全生成另外一个随机 32 字节密钥到新的 0600 文件。用相同命令指定当前和目标加密文件；后续轮换不保留前一份 AEAD 密钥用于运行时解密。禁止通过重新派生 stable-id 或签名密钥改变身份。

#### 一次性导入旧集成凭据（可选）

从 `config/integration-import.env.example` 复制一份临时私有文件 `config/integration-import.env`（权限 `0600`），只填写该示例允许的集成变量。若旧版通过 `*_FILE` 读取密钥，复制原值到临时配置，不把旧文件路径带进新容器。不要将整个旧 `.env` 交给导入命令。

先确认现有 PostgreSQL 实际挂载源与备份（确保 `./data/postgres/PG_VERSION` 已就绪，若旧部署使用命名卷请先在 `docker-compose.override.yml` 原位保留该外部卷或完成迁移，切勿在未核对前直接拉起新空库），参照下节先拉同镜像，确认数据库和初始化任务成功后再导入：

```sh
test -s ./data/postgres/PG_VERSION
docker compose up -d --wait postgres
docker compose run --rm --no-deps migrate
docker compose run --rm --no-deps --env-from-file config/integration-import.env app \
  /usr/local/bin/getrich-app --import-integration-settings
```

当前导入仅处理 Zernio API Key 和支持的 Frankfurter 默认设置；旧邮件开关不再读取，Gmail OAuth、Watch 与同步由后台管理。导入只填补尚未保存的提供商设置，不覆盖数据库中已有的配置，不请求第三方服务，也不导入历史业务数据或重新授权邮箱。成功后清理临时文件，再正常启动应用。若已经在后台配置过账号、或没有旧集成凭据，跳过这一步。

### 启动新版与回退

先按[数据库备份与恢复](postgresql.md#备份与恢复)安全备份数据库及现有主密钥，再固定新的 `GETRICH_IMAGE`。保留现有 PostgreSQL 大版本、原数据目录和凭据。新模板继续挂载 `/opt/GetRich/data/postgres`；线上升级前核对该目录的 `PG_VERSION` 和运行中容器的真实挂载源一致，绝不能把旧部署改挂一个空目录。有旧版独立邮件 worker 时，先停止它，再开启单体内同步，避免两个进程同时处理同一邮箱。

```sh
cd /opt/GetRich
set -e
grep -qE '^GETRICH_IMAGE=[^[:space:]]+@sha256:[0-9a-f]{64}$' .env
docker compose config --quiet
# 如部署目录可运行仓库预检脚本，可执行：node /path/to/GetRich/scripts/check-production-deploy.mjs --dir /opt/GetRich
# 旧库必须在线且仍挂原目录；先验证容器中的 PostgreSQL 数据目录已初始化。
docker compose exec -T postgres test -s /var/lib/postgresql/data/PG_VERSION
test "$(docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}')" = "$PWD/data/postgres"
docker compose pull app redis
# 邮件队列函数可能在迁移中变更；先让旧 App 优雅退出，避免新库与旧 worker 同时运行。
docker compose stop app
docker compose up -d --wait app redis
```

启动新版不要用 `--no-deps` 跳过初始化依赖：Compose 必须等 `migrate` 成功再启动新版应用。采用新模板后，PostgreSQL 容器若因配置变更重建，也必须读原数据目录。

**已完成迁移后的回退不同于升级。** 将 `.env` 指回旧镜像再运行普通 `docker compose up app` 会尝试重跑旧迁移器；旧迁移器会拒绝较新的迁移记录，这是预期保护。不要删迁移记录、降级 PostgreSQL 或放宽校验。

仅当目标旧 **App** 已在隔离环境用当前 schema、固定摘要和当前 Compose 配置验证通过，才可以只回退 App、保留当前数据库与成功的迁移器。Gmail Native 切换后不支持直接退回旧邮件连接器继续处理 Gmail 账户，详见 [迁移与回退边界](gmail-migration-acceptance.md)。验收必须涵盖仍要使用的功能，包括登录、邮箱同步、已入队发送恢复、发送结果对账与不重发；仅首页或登录成功不代表可以回退。特别是 v0.1.38 在 v0.1.39 的数据库上能启动和登录，但其旧发件对账 worker 不支持新版的查询结果记录和限流处理，不能仅凭登录烟测批准这一回退。

```sh
# 在 /opt/GetRich，确认 .env 仍记录已迁移的当前发布版本，并验证回退目标后执行。
test -n "${GETRICH_ROLLBACK_IMAGE:?必须提供隔离验收通过的回退镜像摘要}"
printf '%s\n' "$GETRICH_ROLLBACK_IMAGE" | grep -qE '^[^[:space:]]+@sha256:[0-9a-f]{64}$'
GETRICH_IMAGE="$GETRICH_ROLLBACK_IMAGE" docker compose pull app
docker compose stop app
# 此处是已有数据库的 App 单独回退，不启动旧 migrate，不改 PostgreSQL/Redis。
GETRICH_IMAGE="$GETRICH_ROLLBACK_IMAGE" docker compose up -d --wait --no-deps app
docker compose ps app postgres redis
```

回退期间保留当前 `.env` 与已通过的 `migrate` 容器，记录实际运行的 App 摘要；普通 `up` 会按 `.env` 重新启动当前版。若目标尚未完成业务兼容验证，优先准备向前修复；涉及不兼容 schema 或迁移未完整成功时，用已验证备份恢复到隔离环境评估后再决定切换，不覆盖唯一数据副本。

生产镜像默认进入「真实数据」，没有接入的集成显示未连接或空状态，不自动填充示例。本机开发预览仍可使用样例；浏览器中已明确选择的数据模式保留。
