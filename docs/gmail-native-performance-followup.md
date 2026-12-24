# Gmail Native performance and CI follow-up — 2026-12-24

> 历史专项审查记录：用于追溯当次基准和证据，不代表当前 MAIN 状态。现行运行说明和发布验收见 [Gmail 邮箱接入](gmail-mail.md) / [验收指南](gmail-migration-acceptance.md)。

Base: review commit 1e0541b. This branch remains a test build only.

## Verified findings and changes

- Server CI run 51610410278 failed in pinned Rust Clippy (needless boolean) and browser setup (undefined CDP port). Use the exact repository Rust pin, not Homebrew Cargo, and resolve browser executable + actual DevTools readiness through the shared isolation helper. Ten browser scripts migrated without removing assertions. Local real Chromium passed all four core and five full Gmail/browser gates plus simulated Web Push. The extra CRM smoke has the same unrelated assertion failure on the base.
- 0116 restores differential archive writes and separates provider observations from committed content. Fresh restricted-role PG16 tests verify repeated observations/reordered labels do not advance the revision or rewrite child rows; body, attachment, label and deletion changes do. The same 100 synthetic replays (15 KB HTML/text, four attachments/labels) took about 1040 ms before and 42 ms after; this is an isolated DB workload, not production end-to-end throughput.
- 0117 gives bootstrap live History its own durable checkpoint/page token, preserves immutable scan baseline and processed cursor, yields after a 25-message historical page, resumes live History before the next page and maintains the mailbox lease by time. Live overlapping events dedupe by durable message identity. Manual resync requests are durable/non-destructive, coalescing when a scan exists; manual retry wakes the existing checkpoint/repair scheduler rather than holding an HTTP request for provider work or overriding cooldown.
- 0118 applies a complete authoritative provider label snapshot plus history/request-start guard on an existing complete message under restricted sync-role lease/account lock. Missing fields try metadata-only after minimal, then safe full fetch; mutable drafts, disputed state and missing bodies require full fetch. Physical child rows remain unchanged on label-only updates; older snapshots and deleted rows cannot overwrite newer live state. Six Gmail SQL smoke tests plus semantic cache replay passed in isolated PG16.
- Sync status returns decimal semantic dataRevision from the scoped desktop clock, not the last poll timestamp. Web compares exact integers, refreshes only selected active reader on content changes, and marks inactive queries stale. Independent mailbox timers isolate slow/syncing accounts. Focused real QueryClient tests confirm no-op and unrelated threads cause no request.
- OAuth exchange no longer holds the global lifecycle lock; config revision and intent are checked on commit. Weak per-account refresh locks reclaim idle entries; unlink waits for per-account refresh before global lock. Actual remote Watch registration keeps necessary serialization (local CAS does not undo a remote late registration).
- Remote draft list uses metadata and returns summaries; full detail provides authoritative body/version and send claim state. Existing local draft UI remains local-first. MIME headers fold at safe whitespace/RFC2047 boundaries, long non-ASCII attachment names use RFC2231. No truncation of References.

## Limits / next acceptance

No real Google account, production data, real email send, or Windows physical installation was used. Actual remote Watch registration order is deliberately not relaxed. Extreme long incremental history and rare final absence reconciliation can still occupy a mailbox longer than a normal 25-record slice; time-driven lease heartbeats preserve ownership. Fallback preview is bounded, not a new durable event-feed API. Large multi-mailbox workloads and end-to-end throughput still need measured benchmarks. Independent polling reduces cross-mailbox fast-poll amplification without a new batch API. Production deployment remains out of scope.

## Local verification

Fresh isolated PostgreSQL 16: all 118 migrations applied; 13/13 integration E2E cases passed (send/reconciliation, real HTTP router, incremental sync, label snapshots, live bootstrap, OAuth lifecycle and stale observations).
The 23 Gmail integration unit tests, 241 frontend tests, 24 focused sync tests, production Web build, TypeScript, OpenAPI contract check, repository-pinned Rust Clippy and the browser checks listed above passed. The new CI run must independently verify the upgrade and platform builds.
