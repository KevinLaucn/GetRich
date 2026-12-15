# Zernio 接入

搞钱办在「设置 → 服务连接 → 社媒 → Zernio」提供连接检测。后端使用官方 `@zernio/node` 的
[v2 REST 接口](https://zernio.com/openapi-v2.json)。检测按游标读取当前 Key 可见的账号，
仅返回已连接、需重新授权和已暂停的数量，不保存账号名单、同步私信、创建草稿或发布内容。
已绑定的账号和 API Key 可继续使用，Codex MCP OAuth 不受此变更影响。

## 本机 Docker

1. 在 [Zernio 控制台](https://zernio.com) 连接需要的账号并创建 API Key。建议使用限定
   到目标 Profile、具有账号读取权限的[只读 Key](https://docs.zernio.com/api-keys/create-api-key)。
2. 在项目根目录已忽略的 `.env` 中设置 `ZERNIO_API_KEY`。更适合共享部署的方式是
   将密钥放在仓库外的私有文件，并用 `ZERNIO_API_KEY_SOURCE` 指向它，再留空
   `ZERNIO_API_KEY`。不要把 Key 放进聊天、Git、前端环境变量或镜像，也不要打印它。
3. 编排只把配置传给应用后端。如果使用文件，编排把它作为 `zernio_api_key`
   secret 挂载。非空文件优先；未提供文件时挂载空文件并回退到 `ZERNIO_API_KEY`。
   使用环境变量时，不要分享 `docker inspect` 或展开后的 Compose 配置。
4. 初次安装 SDK 或新增挂载后运行 `docker compose up -d --build --no-deps app`。
   之后，用配置在 `FACAI_SUPER_ADMIN_EMAIL` 的已验证本机开发账号登录，切换到「真实数据」，
   打开 Zernio 的「连接详情」并点击「测试连接」。

如果从头重建本机开发编排，可将以下几项分别合并到现有的 `app` 环境、`app`
挂载列表与顶层 `secrets`，不需要新增端口：

```yaml
services:
  app:
    environment:
      ZERNIO_API_KEY: '${ZERNIO_API_KEY:-}'
      ZERNIO_API_KEY_FILE: /run/secrets/zernio_api_key
    secrets:
      - zernio_api_key
secrets:
  zernio_api_key:
    file: '${ZERNIO_API_KEY_SOURCE:-./app/backend/legacy-node/config/no-provider-secret}'
```

## 边界

- `GET /api/account/integrations/zernio/status` 使用已验证的本机会话，只允许配置的超级管理员。
  模拟数据和空状态不会请求真实服务。Key 有效不等于账号已连接；界面分别显示账号总数和需重新授权数。
- 生产镜像没有开发登录或该检测路由。上线时先接入真实服务端身份及工作区授权，不能公开本机接口。
- 后端连接器另有仅保存草稿的方法，明确设置 `isDraft: true`，并要求调用方为每份草稿提供
  可复用的幂等编号。此方法没有页面或 HTTP 入口，目前只用模拟 API 验证；没有调用真实发帖接口。
