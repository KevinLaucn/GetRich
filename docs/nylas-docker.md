# Nylas 本机 Docker 部署

先把 Nylas 配置好一次，之后日常操作只需要打开「设置 → 邮件」。Nylas 托管授权返回后自动保存。授权后可读收件箱和邮件详情；不意味着已支持发信或更改邮箱状态。

## 运行方式及边界

- 根目录唯一编排 `docker-compose.yml` 同时管理应用和 PostgreSQL。应用发布在 Mac mini 的 `127.0.0.1:4178`；浏览器用 `http://localhost:4178`。本机开发和 Nylas 共用该端口，不另开预览。需要 Docker Engine 28 或更新版本。
- 这是单用户本机部署，不是公网或多用户鉴权。容器非 root 运行，默认只接受 Docker 网桥网关的入站连接，验证 Host 和发起请求的站点，不相信 HTTP 转发头。不要改成发布所有地址；正式提供远程访问前须配置 HTTPS 和服务端用户授权。
- 环境文件只保存应用 ID（`NYLAS_CLIENT_ID`）、`NYLAS_REGION` 和本机路径等配置。Key 从 Docker Compose secret 文件读取，不进入浏览器、镜像或授权数据目录。
- 邮箱授权绑定持久化在 PostgreSQL，按应用 ID 和区域隔离，不保存 API Key 或访问令牌。
- 回调地址与浏览器使用的端口必须一致。默认在 Nylas 的 Hosted Authentication → Callback URIs 登记 Web 回调：`http://localhost:4178/api/integrations/nylas/callback`。只改部署端口时也要登记对应回调。已登记且端口不变就不用重设。

## 从旧版迁移

在项目根目录运行：

```sh
node scripts/migrate-nylas-docker.mjs
cp -n docker-compose.example.yml docker-compose.yml
(umask 077; cp -n "$HOME/.facai-zongju/compose.env.example" .env)
scripts/facai-db.sh up
scripts/facai-db.sh mail-role
docker build --target production -t getrich:local .
# 若有旧邮箱授权文件，切换之前运行 scripts/facai-db.sh import-mail-bindings。
docker compose up -d --no-build
```

迁移脚本从旧的本机部署读取配置，写到独立的私有目录。脚本拒绝覆盖已有目标，不删除旧配置；旧服务在验证新容器后可作为回退。同一个工作区 URL 和 OAuth 回调保留不变，不迁移业务记录。

## 新部署与换 Key

全新部署先复制 `docker-compose.example.yml` 和 `.env.example`，分别保存为 `docker-compose.yml` 和 `.env`。本机的两个文件被 Git 忽略。按示例填写路径，私有目录用 `0700`，密钥文件用 `0600`，所有者与应用容器 UID 一致。`FACAI_MAIL_PROVIDER=none` 不启用邮件也不需要 Nylas 凭据；如需启用，选 `nylas` 并填它的应用 ID、区域和私有 Key 文件路径。不要把密钥原文放进 `.env`、仓库或聊天。

模板从 `GETRICH_IMAGE` 读取应用和邮件子进程使用的同一镜像，不运行 `docker compose build`。如果使用 GHCR，请固定发布镜像并按 [开发与验证](development.md#github-自动构建镜像) 拉取；本机构建时才使用 `getrich:local`。已有本机私有 development 编排不需要替换。

旋转 Key 时，通过本机编辑器安全替换私有 Key 文件，再运行：

```sh
docker compose up -d --no-build --force-recreate app
```

## 应用主加密密钥

`FACAI_MASTER_KEY_FILE` 指向 Docker secret，Compose 的 `FACAI_MASTER_KEY_SOURCE` 只配置主机文件路径。该文件存放 32 随机字节的无填充 base64url 表示（43 个字符），不是 32 位数字，也不同于 Nylas API Key。迁移脚本会为新部署生成主密钥；手动部署必须准备该文件，且只能首次创建，不覆盖已有密钥：

```sh
(umask 077; set -C; node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url")+"\n")' > "$HOME/.facai-zongju/facai_master_key")
```

在已忽略的 `.env` 用 `FACAI_MASTER_KEY_SOURCE` 指向这个文件的绝对路径。容器启动会校验主密钥；项目中的 `backend/src/core/credential-crypto.mjs` 提供版本化 AES-256-GCM 加解密，每次加密用随机 nonce，并绑定用途、工作区和记录。将来由真正存储凭据的后端模块调用；当前不批量加密旧文件或业务表，Nylas Key 仍由它自己的 secret 文件提供。登录密码不做可逆加密。

把主密钥备份到与数据库备份分开的受保护位置。不要用覆盖文件的方式轮换已有密文的主密钥；需先保留旧密钥，分版本迁移并实测恢复。密钥丢失后无法还原用它加密的数据。

以下命令在项目根目录运行，用于查看或停止整套服务。停止不会删除数据；数据库卷是独立外部卷。

```sh
docker compose ps
docker compose stop
```
