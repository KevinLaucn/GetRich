# GetRich 桌面客户端架构与发布规范

## 1. 目录与分层

- `app/desktop/core`（`getrich-desktop-core`）：跨平台桌面核心能力，包含安装目录跟随式路径、SQLite（WAL + FTS5 + 事务迁移 + 损坏重建 + 一致性备份）、系统安全凭据库（Windows Credential Manager / Keyring）、受限原生 HTTP 客户端（仅允许 `/api/*`）、同步状态机、桌面设置与通知去重。
- `app/desktop/updates`（`getrich-desktop-updates`）：跨平台在线更新状态机、可信更新源（HTTPS 白名单）与 SemVer 防降级校验。
- `app/desktop/windows/src-tauri`（`getrich-desktop-windows`）：Tauri 2 Windows 入口、受限 Capability、系统托盘、单实例、开机自启动、原生通知及 NSIS 钩子（`app/desktop/windows/installer/hooks.nsh`）。
- `app/frontend/src/lib/platform/`：唯一前端平台适配层，业务页面禁止直接引用 `@tauri-apps/*` 或 `__TAURI_INTERNALS__`。

## 2. 安装目录跟随式存储

所有桌面应用管理的数据均保存在可执行文件所在安装目录下：

- `data/accounts/{scope}/cache.db`（WAL + FTS5）及 `attachments/`、`thumbnails/`、`snapshots/`
- `config/`（`servers.json`、`desktop-settings.json`、`window-state.json`）
- `logs/`、`updates/`、`temp/`

严格禁止使用 `%LOCALAPPDATA%` 作为业务数据目录，不提供修改数据目录的单独配置，不区分普通模式和便携模式。覆盖升级与卸载默认保留 `data/` 和 `config/`。完整退出应用后可迁移整个安装目录，并用 `app/desktop/windows/installer/repair-install-location.ps1` 修复快捷方式与卸载注册表。

## 3. 安全边界

- 会话 Cookie 等敏感凭据仅存放在系统安全凭据库（Windows Credential Manager），不以明文写入 SQLite 或 JSON。
- 远程服务器地址强制 HTTPS，仅 `localhost` / `127.0.0.1` 允许本地开发 HTTP。
- 桌面端不得直连服务端 PostgreSQL，权威数据仍归属服务端，兼容性通过 `GET /api/system/capabilities` 协商。

## 4. 本地开发预览（macOS / Windows）

在项目根目录运行：

- `npm run dev:desktop`（可选 `--devtools`）：自动检测并复用或启动 Vite HMR 开发服务（`http://127.0.0.1:4178`），通过 `tauri dev` 启动真实原生桌面窗口，支持前端 HMR 热更新与 Rust 源码改动自动重编译重启。
- 开发模式（仅 `debug_assertions`）会将 SQLite、配置与日志隔离写入 `.desktop-dev-data/`，不污染正式客户端数据，并禁止触发真实的安装包覆盖更新；正式 `release` 构建严格忽略任何开发覆盖环境变量。

## 5. 版本管理与自动发布

- 根目录 `VERSION` 为全局唯一产品版本来源，使用 `node scripts/release/sync-version.mjs <version>` 同步各端配置，使用 `node scripts/release/check-version-consistency.mjs` 校验一致性。
- 普通 Push / PR 仅执行检查与验证构建，不发布更新；仅当推送 `vX.Y.Z` 或 `vX.Y.Z-beta.N` Tag 时，`.github/workflows/desktop-windows.yml` 自动构建、签名并发布到 GitHub Releases（需要配置 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`、`TAURI_UPDATER_PUBLIC_KEY` 及可选隐藏默认生产服务器域名的 `GETRICH_DEFAULT_SERVER_URL` Secret）。
