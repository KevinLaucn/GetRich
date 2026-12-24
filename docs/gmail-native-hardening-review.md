# Gmail Native review branch hardening — 2026-12-24

> 历史专项审查记录：用于追溯当次基准和证据，不代表当前 MAIN 状态。现行运行说明和发布验收见 [Gmail 邮箱接入](gmail-mail.md) / [验收指南](gmail-migration-acceptance.md)。

Base: `26d6bbe` (Gmail OAuth/Watch lifecycle fixes). This is a review build, not a production release or a successful real-Google acceptance.

## Evidence and scope

- Previous first-page cache after committed send/receive remained stale. Restart regression (old 100 vs expected 200) was independently reproduced. Preserve per-runtime namespaces; register generation fences before Redis I/O, isolate an individual mailbox, heal failures and invalidate after committed changes including partial failures. Live isolated Redis 13 tests passed.
- The initial label-delta implementation failed restricted sync-role SQL: `permission denied for table mail_messages`. Direct archive table access was removed. Replay the authoritative message state, protect request-start observations, use scoped security-definer functions and mailbox locks; a detail 404 is durable repair evidence rather than deletion. Keep empty synchronized accounts available. The new SQL regression runs under the restricted roles, including same-history label protection.
- Send acceptance retains the immutable MIME/fence, one controlled definitive HTTP 401 retry and only readback for uncertain submission. Added bounded mailbox-aware claims and a separate durable sent-projection job; reconciliation errors have a distinct retry budget. Queue regression tests exercised claim/fence, projection and mutation retry behavior.
- Scope and OAuth intent are separately fenced through 0115; only the bound browser session can complete the one-time callback. Read-only initial authorization is explicit; reduced scopes cannot replace working credentials. Google callback uses a same-origin completion navigation to respect Strict cookies. Desktop opens server settings for browser authorization without exporting its session.
- The notification preview uses inbound message IDs rather than thread IDs, canonical thread navigation and mailbox scope; same-thread multiple messages are tested. Web and desktop refresh affected state, retain fallback notification polling, and distinguish content changes from poll health.
- MIME charset support uses encoding_rs; external text body hydration checks attachment bytes, preserves charset, and surfaces missing data. Incomplete provider draft lists carry failed IDs and stop pagination instead of silently dropping rows. Existing local draft UI remains unchanged.
- Gmail runtime migration report surface removed, published migration history and business records retained. CI generates contracts, validates Rust/TypeScript, runs Docker smoke/recovery and Windows verification. This branch may publish a commit-specific AMD64 image and unsigned installer artifact, **not** main/version tags, GitHub release or R2 updater.

## Local verification

- Rust server all-targets Clippy with warnings denied: pass; Rust formatting: pass.
- Real isolated Redis tests: 13 pass. PostgreSQL fresh 115 migrations, upgrade 0042 → 115, checksum drift/no-op replay and SQL smoke: pass; DB background-job integration: 6 pass.
- OAuth lifecycle PostgreSQL scoped test: 2 pass; isolated Chromium Strict-cookie navigation and OAuth outcome UI tests passed. No real Google credentials used.
- TypeScript, architecture, token and API contracts validation: pass. Node 238 tests and production Web build passed.
- Full integrations library run completed (including the prior hung loopback translation fixture) with 20 tests passing; loopback fixture uses no system proxy and a bounded wait.
- Independent module reviews informed the fixes. Full Linux AMD64 Docker recovery/browser suite and actual Windows installer verification run in CI for this branch.

## Not complete / not verified

- Real Google Cloud authorization, Pub/Sub delivery, actual sending/receiving and Windows installation/real OAuth must still be accepted in staging.
- Same-mailbox real-time head synchronization during historical backfill still needs independent checkpoint work. Label-only history uses full authoritative GET, a deliberate correctness-over-quota tradeoff until a safe metadata-only path is tested. True manually scheduled full resync is not yet independently implemented.
- Provider draft API still performs bounded full-detail fetching, not a new metadata-first draft UI; existing UI lists local authoritative draft index. Fallback notification preview is bounded, not equivalent to a durable cursor-based stream.
- Large mailbox benchmark matrix, differential archive write amplification and granular content-version/cache projections are not complete. Do not treat performance estimates as measurements.
- Do not merge or deploy to production based solely on this checkpoint.
