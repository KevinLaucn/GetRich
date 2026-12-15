# 仓库目录整理与验收（历史记录）

下文记录当时的迁移阶段，不代表当前运行入口。旧 Node 后端已移除，现行结构见 [项目架构](architecture.md)，运行方式见 [开发与验证](development.md)。

基线：fetch 后的 `origin/main`，`6534de8`（PR #1 已合并）。本次只移动文件、更新路径及文档引用；不重复 Rust/TypeScript 迁移，不修改 API、权限、端口或运行环境变量。

## 最终结构

```text
app/
  frontend/
  backend/
    crates/                 原四个 Rust crate
    migrations/             原 29 个 SQL
    tests/                  数据库与对账回归
    config/                 可提交的后端配套文件，无真实凭据
    legacy-node/
      entries/              旧 Node 运行入口
      src/                  core、modules、integrations
  contracts/                OpenAPI 与可执行共享契约
docs/                       普通文档与 UI 规范
scripts/                    仓库级检查、测试、生成与运维
.agents/                    技能原位保留
.github/                    Actions 原位保留
dev/                        忽略的本机配置、数据库，原位保留
```

根目录继续保留 README、AGENTS、Cargo/npm workspace 与锁文件、Dockerfile、Compose 示例及其他工具配置；`preview.mjs` 和根目录 `dist/` 读取路径保持兼容。

## 路径对照

| 原路径 | 新路径 |
| --- | --- |
| `frontend/` | `app/frontend/` |
| `crates/` | `app/backend/crates/` |
| `backend/migrations/*.sql` | `app/backend/migrations/*.sql` |
| `backend/tests/` | `app/backend/tests/` |
| `backend/src/` | `app/backend/legacy-node/src/` |
| `backend/config/` | `app/backend/config/` |
| `scripts/preview.mjs`、`docker-network.mjs`、`nylas-webhook.mjs`、`nylas-mail-worker.mjs`、`mail-open-pixel.mjs` | `app/backend/legacy-node/entries/` 中的同名文件 |
| `contracts/` | `app/contracts/` |
| `UI.md` | [UI 规范](ui.md) |
| `backend/README.md` 及各层 README | [后端说明](backend.md)、`backend-{config,core,integrations,modules}.md` |
| `backend/migrations/README.md`、`backend/tests/README.md` | [迁移](migrations.md)、[数据库测试](database-tests.md) |
| 品牌、字体、聊天资源 Markdown | [品牌](brands.md)、[字体](optional-fonts.md)、[聊天资源](chat-assets.md) |

Cargo crate 间相对路径和前端 `@/`、`@contracts/` 别名的相对关系仍有效，无须改包名或别名。Vite 仍输出根目录 `dist/`。npm lockfile 只改变 workspace 路径，依赖版本未变。

## 保留的兼容入口

- 根目录 `preview.mjs` 与 `scripts/preview.mjs`：两层兼容转发，实际 Node 服务归入 `legacy-node/entries/`。开发模式的动态导入、Vite 根目录和静态白名单按实际文件位置解析，只放行原有三个共享契约，不放开整个契约目录。
- Node core、modules、integrations：183 项 Node 回归、契约检查、数据库后台任务测试、旧数据导入及旧预览仍直接使用；不因 Rust 合并而删除。
- Node Webhook、worker、pixel：保留旧运行入口及其原有鉴权边界；本次未启动这些入口或接入真实 Nylas。生产镜像仍只含四个 Rust 二进制和静态资源，不含 Node；旧 Node 导入命令仍需要原有 Node 执行环境。
- `scripts/facai-db.sh`、`scripts/migrate-nylas-docker.mjs`：保留迁移与运维兼容调用，只更新源码路径。本次未对真实部署执行。

## 本地分支清理

三个旧分支均通过 `git merge-base --is-ancestor <branch> origin/main`，且 `git rev-list --count origin/main..<branch>` 为 0，再使用 `git branch -d` 删除：

| 分支 | 处理 |
| --- | --- |
| `dot/rust-preview-fixes` | 无 worktree 占用，已删除 |
| `refactor/rust-axum-typescript` | 无未提交源码或私有配置，仅忽略的依赖/构建产物；非强制移除 worktree 后注册已解除，但旧目录仍残留生成文件，未强制删除；分支已删除 |
| `codex/production-admin-login` | 仅两个指向主工作区依赖目录的未跟踪符号链接；核实后仅解除链接，目标未动；非强制移除干净 worktree，再删除分支 |

用户随后明确要求本地只保留 `main`：本次 `refactor/repo-layout` 在提交完整推送到同名远端、核对内容且确认无用户文件后，使用非强制 worktree 移除和 `git branch -d` 清理。此分支尚未合并，因此该清理依据用户的最新明确指令及远端保存证据，不将其误报为已合并分支。PR 和远端分支保留，未合并或部署。

只读核对发现 `/Users/kevin/Library/LaunchAgents/local.getrich.preview.plist` 的命令仍指向根目录 `preview.mjs`；`launchctl print gui/501/local.getrich.preview` 当前报告服务未注册。未修改 plist、加载或重启 LaunchAgent。

主工作区原有 Obsidian 文件最初保留；用户随后明确要求删除后，仅删除已确认的 `.obsidian/` 五个文件、`2026-12-15.md`、`未命名.base`、`未命名.canvas`。这些文件未进入提交。`dev/`、现用 Compose、数据库与 4178 服务均未改动。

## 验证结果

| 命令或检查 | 结果 |
| --- | --- |
| `npm run api:generate` 连续两次 | 通过；OpenAPI 解析后的对象与基线完全相同，SDK 文件逐字节与基线相同，第二次无新增差异 |
| 29 个迁移 SQL 文件名及内容比较 | 与基线逐字节相同，顺序及 SHA-256 不变 |
| `npm ci --ignore-scripts --no-audit --no-fund` | 通过 |
| `./node_modules/.bin/tsc -p app/frontend/tsconfig.json --noEmit` | 通过 |
| `npm run check` | 通过；架构边界、主题、49 个契约及生成 SDK 检查保留 |
| `npm test` | 183 项通过 |
| `npm run build` | 通过；保留既有大 chunk 提示，未调整业务分包 |
| `cargo fmt --all --check` | 通过 |
| `cargo clippy --workspace --all-targets -- -D warnings` | 通过 |
| `cargo test --workspace` | 通过；两个原有数据库专用测试默认 ignored，详情见下文 |
| `node scripts/check-release-compose.mjs` | 默认及可选 profile 校验通过 |
| `bash scripts/check-db-migrations.sh` | 隔离空库迁移、重放、漂移拒绝、SQL smoke、后台任务测试通过；首次后台任务测试在 `lost.id` 处失败，完整复跑通过，未修改其实现 |
| `bash app/backend/tests/run-mail-reconciliation.sh` | 原 ignored 邮件对账回归单独通过；隔离 PostgreSQL + 本地 Nylas mock |
| `docker build -t getrich:repo-layout-review .` | Rust 生产镜像构建通过 |
| `node scripts/check-release-image.mjs getrich:repo-layout-review` | 生产页面、JS/CSS、API 隔离及镜像无源码/密钥/Node 检查通过 |
| `node scripts/check-admin-image.mjs getrich:repo-layout-review` | 随机回环端口与测试管理员；登录、拒绝错误凭据、跨源拒绝、Cookie、会话与登出通过 |
| 生产镜像 + 临时 PostgreSQL | 额外临时夹具复用管理员检查，并验证已登录后读取数据库支持的邮件偏好返回 200；邮件 provider 为 none，无真实邮箱请求 |
| 根目录 `preview.mjs` | 临时 19478 端口验证首页、邮件、客户和登录页面 HTTP 200 |
| 开发预览兼容 | 隔离 Node 容器和随机回环端口，验证两层兼容入口、Vite 前端源码和三个共享契约可访问；其他契约、后端源码、仓库 package.json 与 dotenv 不可访问 |
| Markdown 与残留路径检查 | 普通文档归入 docs；项目文档和自有技能的本地 Markdown 链接检查通过；历史不存在的第三方审计引用改为明确的历史路径文字 |
| `git diff --check` 及提交内容检查 | 通过；未加入凭据、本机资料、Obsidian 文件、数据库、依赖目录或构建产物 |

未执行：原 ignored 的 `scans_archived_mail_once_with_foreground_quiet_hours_and_legacy_push`；完整浏览器视觉/键盘回归；真实邮箱、Webhook 或外部授权验收；部署。关键页面本次验证范围为 HTTP 页面和静态资源，不将其描述为完整浏览器交互验收。

生产数据库临时夹具首次使用 internal 网络导致端口未发布，第二次遇到 PostgreSQL 初始化阶段的就绪判断过早；修正临时夹具的网络和 TCP 就绪等待后通过，仓库业务代码未因此改动。
