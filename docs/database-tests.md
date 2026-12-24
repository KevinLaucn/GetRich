# 后端数据库测试

普通 `cargo test --locked --workspace` 不启动 Docker，会跳过必须连接 PostgreSQL 的用例。要完整验证，在项目根目录执行：

```sh
cargo test --locked --workspace
bash app/backend/tests/run-rust-postgres.sh
bash scripts/check-db-migrations.sh
```

GitHub 镜像构建前这些检查均须通过。数据库脚本自动按测试场景启动临时 PostgreSQL 16 容器，使用编排示例固定的镜像，必要时会拉取镜像。无需复制环境变量或创建数据库。每个容器都使用空库，由生产同款 Rust `getrich-bootstrap` 应用迁移和分配角色。脚本运行 `getrich-server` 中的所有 ignored 用例，避免新增服务端数据库用例被 CI 静默跳过。

真实 Gmail 收件、发件 supervisor 会扫描整个邮箱或任务队列，因此分别使用独立空库；不能与并行运行的其他模拟 Gmail 测试共享数据或模拟服务。其他回归仍可并行，不降低任何业务断言。

主要覆盖场景：

- 服务连接设置：用模拟 API 确认配置验证、加密存储及管理员权限。
- 邮件归档对账：验证重试、断点恢复和缺失邮件补齐，使用本地 Gmail 模拟服务。
- 邮件 Web Push：验证归档通知去重、前台确认、免打扰和旧加密订阅读取；不发送真实通知。

仅开放随机 IPv4 回环端口，不读取私有 `.env`、不挂载 `dev/`，不连接日常或生产数据库；结束时清理容器及其匿名数据卷。`scripts/check-db-migrations.sh` 另用一个隔离库验证 SQL 迁移、角色权限和 Rust 通用后台队列（去重、并发领取、续租、重试与恢复）。
