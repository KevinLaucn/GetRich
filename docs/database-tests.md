# 后端数据库测试

普通 Rust 单元测试不启动 Docker，会跳过必须连接 PostgreSQL 的 ignored 用例；未设置测试 Redis 时，部分真实 Redis 用例也不会执行。要完整验证，在项目根目录执行：

```sh
cargo test --locked -p getrich-core -p getrich-db -p getrich-agent -p getrich-infra -p getrich-integrations -p getrich-server
bash app/backend/tests/run-rust-postgres.sh
cargo build --locked --bin getrich-bootstrap
# 与 CI 一致，传入已编译的 bootstrap 绝对路径（支持外置构建缓存）
TARGET_DIR="$(cargo metadata --locked --no-deps --format-version 1 | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).target_directory')"
bash scripts/check-db-migrations.sh "$TARGET_DIR/debug/getrich-bootstrap"
```

CI 用 `bash scripts/check-postgres-regressions.sh` 并行运行上述迁移兼容性检查和 PostgreSQL 集成回归。两组各用独立容器、临时目录和回环端口，等待两组退出后汇总结果。发布镜像前，两组都必须通过。Windows 原生 Tauri crate 由 Windows CI 专门验证。

数据库脚本自动按测试场景启动临时 PostgreSQL 16 容器，使用编排示例固定的镜像，必要时会拉取镜像。无需复制环境变量或创建数据库。每个容器都使用空库，由生产同款 Rust `getrich-bootstrap` 应用迁移和分配角色。脚本运行 `getrich-server` 中的所有 ignored 用例，避免新增服务端数据库用例被 CI 静默跳过。

真实 Gmail 收件、发件 supervisor 会扫描整个邮箱或任务队列，因此分别使用独立空库；不能与并行运行的其他模拟 Gmail 测试共享数据或模拟服务。其他回归仍可并行，但共享队列的测试需使用各自唯一 workspace / account / dedupe 标识：不能让另一场景临时进入 pending 的任务被本场景的 claim 领取。不得通过串行化整个测试套件或放松业务断言消除测试竞态。

## Redis 真实回归

CI 启动隔离 Redis，显式设置 `GETRICH_REQUIRE_LIVE_REDIS=1` 与 `GETRICH_TEST_REDIS_URL`。本机复现时使用从 Compose 示例读取的固定 Redis 镜像创建独立临时容器，只映射随机回环端口，不连日常或生产 Redis。取得地址后执行 （先设置 `REDIS_TEST_PORT` 为该容器实际映射的端口号）`GETRICH_REQUIRE_LIVE_REDIS=1 GETRICH_TEST_REDIS_URL="redis://127.0.0.1:$REDIS_TEST_PORT" cargo test --locked -p getrich-infra`；结束删除该测试容器。复合业务故障使用 [容器恢复脚本](development.md#发件容器故障回归)。

主要覆盖场景：

- 服务连接设置：用模拟 API 确认配置验证、加密存储及管理员权限。
- 邮件归档对账：验证重试、断点恢复和缺失邮件补齐，使用本地 Gmail 模拟服务。
- 邮件 Web Push：验证归档通知去重、前台确认、免打扰和旧加密订阅读取；不发送真实通知。

仅开放随机 IPv4 回环端口，不读取私有 `.env`、不挂载 `dev/`，不连接日常或生产数据库；结束时清理容器及其匿名数据卷。`scripts/check-db-migrations.sh` 带上述 bootstrap 路径另用隔离库验证 SQL 迁移、角色权限和 Rust 通用后台队列（去重、并发领取、续租、重试与恢复）。
