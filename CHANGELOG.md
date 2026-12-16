# Changelog

All notable changes to GetRich (搞钱办) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Windows desktop client infrastructure built on Tauri 2 (`app/desktop/core`, `app/desktop/updates`, `app/desktop/windows`).
- Install-directory-anchored SQLite persistence (`data/accounts/{scope}/cache.db`) with WAL mode, FTS5 search, integrity checks, and consistent backup.
- Unified frontend platform adapter (`app/frontend/src/lib/platform`), desktop server connection/login flow, desktop settings tabs, and ReUI auto-updater dialog.
- Global `VERSION` source of truth, `scripts/release/` tooling, NSIS upgrade/uninstall data protection hooks, and automated Windows x64 GitHub Actions release workflow.
- Server compatibility discovery endpoint `GET /api/system/capabilities`.

## [0.1.0] - 2026-12-16

### Added
- Initial GetRich full-stack commerce & workspace baseline (React + TypeScript + ReUI + Rust/Axum + PostgreSQL).
