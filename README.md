# GetRich

个人自用的日常运营工作台。Web React + TypeScript，Rust/Axum 服务端，PostgreSQL 持久化，Redis 可选加速，Windows Tauri 客户端。

## 开发与运维

- [架构与模块边界](docs/architecture.md) · [开发与本地验证](docs/development.md) · [项目 AGENTS.md](AGENTS.md)
- [Gmail 邮箱接入及运行](docs/gmail-mail.md) · [OAuth / Pub/Sub 验收](docs/gmail-migration-acceptance.md) · [邮件归档契约](docs/contracts/mail-archive.md)
- [生产 HTTPS 部署](docs/production-https.md) · [PostgreSQL 迁移](docs/postgresql.md) · [后台任务](docs/background-jobs.md)
- [桌面客户端](docs/desktop.md) · [接口契约](docs/contracts/README.md) · [发布历史](CHANGELOG.md)

当前邮件连接器为 Gmail 官方 API 直连；旧版邮箱代理不再提供运行时兼容。服务端与 Windows 客户端须使用匹配的版本。
