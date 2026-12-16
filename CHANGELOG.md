# Changelog

All notable changes to GetRich (搞钱办) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.7] - 2026-12-17

### Added
- 回复邮件可以选择「发送」或「发送并归档」，默认动作可在邮件设置中更改。

### Changed
- Gmail「重要」和「其他」仅覆盖原生收件箱，「所有邮件」显示原生收件箱的已读及未读邮件。

### Fixed
- 修复邮件偏好无法读取和保存的问题。
- Gmail 归档只移除收件箱标签并保留其他标签；回复发出但归档失败时单独提示，不会重复发送。

## [0.1.6] - 2026-12-17

### Fixed
- 同步更新 `Cargo.lock` 中的桌面端 crate 版本记录至 `0.1.6`，修复 CI 执行 `cargo test --locked` 时因锁文件版本未同步导致的失败。

## [0.1.5] - 2026-12-17

### Fixed
- 修复桌面端 `app/desktop/windows/src-tauri/src/lib.rs` 在 Windows 目标下触发 `clippy::default-constructed-unit-structs` 报错的问题，同时保持 macOS 开发预览编译兼容。

## [0.1.4] - 2026-12-17

### Fixed
- 修复 `scripts/check-api-contracts.mjs` 在 Windows 环境下因反斜杠路径分隔符导致误报生成 SDK `fetch` 校验失败的问题。

### Changed
- 规范 GitHub Actions 工作流名称为 `Server / Docker Image` 与 `Desktop / Windows Client`。

## [0.1.3] - 2026-12-17

### Added
- 新增数据库迁移 `0038_mail_list_page_size_50.sql`，将本地归档邮件列表分页条数由 15 提升至 50。

### Changed
- 统一邮件与 Chat 列表空状态展示（`ListEmpty`、`LiveMailWorkspace`、`ChatWorkspace`），接入居中托盘插画与语义化空态文案。
- 同步将邮件后端分页路由与 Nylas 线程列表请求的默认单页条数调整为 50，减少首屏二次加载。
- 调整 GitHub Actions 工作流（`docker-image.yml`、`desktop-windows.yml`）仅监听 `main` 分支，开启新推送自动取消旧构建，并在构建通过后按 `VERSION` 自动打标签与发布。

## [0.1.2] - 2026-12-17

### Added
- 仓库 `AGENTS.md` 新增「每次推送强制迭代版本号与发布说明」工程约束。

### Changed
- 重写根目录 `README.md`，全面梳理 GetRich（搞钱办）核心业务功能（邮件、社媒收件箱、CRM、经营看板、右侧上下文面板与招财 AI、Windows 桌面端）及最新技术架构与命令索引。

## [0.1.1] - 2026-12-17

### Added
- Windows desktop client infrastructure built on Tauri 2 (`app/desktop/core`, `app/desktop/updates`, `app/desktop/windows`).
- Install-directory-anchored SQLite persistence (`data/accounts/{scope}/cache.db`) with WAL mode, FTS5 search, integrity checks, and consistent backup.
- Unified frontend platform adapter (`app/frontend/src/lib/platform`), desktop server connection/login flow, desktop settings tabs, and ReUI auto-updater dialog.
- Global `VERSION` source of truth, `scripts/release/` tooling, NSIS upgrade/uninstall data protection hooks, and automated Windows x64 GitHub Actions release workflow.
- Server compatibility discovery endpoint `GET /api/system/capabilities`.

## [0.1.0] - 2026-12-16

### Added
- Initial GetRich full-stack commerce & workspace baseline (React + TypeScript + ReUI + Rust/Axum + PostgreSQL).
