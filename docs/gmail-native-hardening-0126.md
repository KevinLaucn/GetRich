# Gmail Native fourth-round acceptance — 2026-12-24

> 历史专项审查记录：用于追溯当次基准和证据，不代表当前 MAIN 状态。现行运行说明和发布验收见 [Gmail 邮箱接入](gmail-mail.md) / [验收指南](gmail-migration-acceptance.md)。

Base branch: `migration/gmail-native`, commit `0aec805567b6bb9ba6941dc8dd4297443f29851d`. Scope: two supplied reviews plus independent call-chain review; no production/real mailbox operations.

## Functional issues and root-cause fixes

| Finding | Implemented behavior | Evidence |
| --- | --- | --- |
| A malformed message could halt a History page | Normalize PostgreSQL-incompatible NUL in human-readable text; do not rewrite opaque message/thread IDs. Isolate definite single-message input failures durably, retain DB/lease failures as blockers. Record the required History ID and do not resolve repair with an older fetch. | Mock Gmail + isolated real PG repair/invalid-label/NUL test. |
| New mail repair waited for entire backfill | Bounded repair runs on each successful slice, prefers live-notice work, carries forward notification intent; no duplicate historical notices. | Incoming scheduler, required-version/notice, bootstrap recovery tests. |
| Pre-submit identity change was treated as unknown send | Distinguish definite failure before submission vs read-only reconciliation after uncertain submission. 0126 checks live authorization and queued identity at the durable send boundary. | Reauth/closed store + actual PG fence tests, unchanged provider POST counts. |
| Database read failure resembled a missing mailbox | Explicitly distinguish missing identity from DB error; retry durable task, preserve immutable submission fence and payload. Status lookup errors return retryable failure instead of falsely reporting archive completion. | Mock Gmail + actual PG closed-pool case. |
| Draft preflight treated auth/missing as version conflict | Exact authorization 401 refresh once, distinct permission/missing/version errors, malformed response rejected; frozen MIME retained. | 401/403/404 cases with one refreshed POST and no hidden duplicate. |
| Frontend stopped active confirmation after 90 seconds | Transition to GET-only low-frequency confirmation, adopt existing watcher on reentry, manual lookup wakes the same watcher, retire on account/scope switch or confirmed terminal state. | Queue fake-clock tests + actual isolated Chrome 30s no-click confirmation, exactly one POST/two GETs. |
| To/Cc/Bcc duplicate visibility | Normalize To then Cc, deduplicate Bcc separately, reject hidden/public overlap visibly; never merge plus-addresses or unrelated aliases. | Rust and TS unit regression. |

## Performance and synchronization changes

- 0119: bounded backfill groups (3 full reads), immediate first committed result, 25-item history slices and digest-bound partial pages; durable absence cursor; finish scan requires complete live History and absence proof.
- 0120: semantic change result and durable cache outbox using existing committed mailbox clock. No-op writes do not invalidate. Status exposure fences pending Redis invalidation before returning captured revision. Redis failures recover via bounded pending work; ordinary cache hits gain no DB read.
- 0121: maximum 16 mailboxes per GET, one scoped set SQL status query, 20ms frontend microbatch preserving independent polling intervals and cancellation.
- 0122/0125: mailbox-specific durable wake for OAuth, resync and retry; scoped due query, lease/time CAS and 30s failure retry; account lock order compatible with FK key-share. A real two-connection regression showed both the resync and first message insert commit.
- 0123: healthy Watch bypasses global mutex; actual registration rechecks configuration/lease and retains necessary serialization; persisted same-intent retry delay including Retry-After.
- 0124: required History version is persisted on individual repair rows; lower/absent version cannot falsely resolve repair. Realtime repair is independent of full history completion.
- 0126: commit authorization fence before Gmail POST, verify current generation and immutable queued identity.
- Remote drafts: fresh list verifies immutable message ID, scoped summary cache only reuses exact valid version, incomplete summaries can independently retry while pagination continues. Google's [quota table](https://developers.google.com/workspace/gmail/api/guides/quotas) distinguishes metadata/minimal vs full draft reads (20 vs 60 quota units in the current table); billing/request counts are distinct.
- Older 0aec805 Docker CI failed the simulated HTTPS OAuth callback fixture (200 bridge before same-origin finish, old assertion expected 302). Updated both HTTPS and recovery fixtures to carry actual cookies, verify nonce/security headers and session binding, reject revoked/replayed/incorrect session and assert actual token exchange counts.

## Actual verification

- Repository-pinned Rust 1.100.1: `cargo build --locked --bin getrich-app --bin getrich-bootstrap`, format, all-server-crates/all-target Clippy passed; existing manifest unused-dependency warnings remain non-blocking.
- OpenAPI/SDK regeneration: 173 validators; 51 API contract checks, TypeScript, architecture and production frontend build passed; 251 Node tests passed.
- Fresh isolated PostgreSQL 16: all 126 migrations, 39 SQL smoke fixtures, 6 DB job regressions, checksum drift rejection, replay and upgrade from published 0042 passed.
- Actual disposable Redis and Rust unit tests: 13 infrastructure + 24 integrations + 41 server passed; 1 unrelated server test ignored.
- Simulated Gmail against actual PostgreSQL: 19/19 tests passed (7 send/router/action E2E; 6 incoming scheduler; 4 OAuth/identity/targeted wake; 1 sync guard; 1 Watch). The new 401 scenario originally hit the previously consumed fixture quota bucket and correctly deferred; reran using an isolated mock quota budget and retained the exact POST/fence assertions.
- Actual isolated Mac Chromium: send/undo/cache, zero-delay automatic background reconciliation, two-mailbox batch, thread preload, draft checkpoint/late proof, visible-read and focus regression passed.
- Production Compose configuration and version consistency passed.

## Explicit limits

No real Gmail credentials, real sends, production database or actual Windows installation used. Current round source and compiled Mac binaries are local; no new push or deployment. Previous branch Windows artifact passed, previous branch Docker image gate failed at HTTPS fixture as reported above; the updated full image gate must run on this new source. The latest image has not been built or deployed.

Large 10k/100k and multi-instance workload measurements, 24-hour soak and P95/P99 latency targets remain unverified. The safe historical first-screen path uses bounded full reads and progressive visibility, not an extra metadata-plus-full pass or guaranteed newest-first index. A provider request may overrun the 20-second between-item budget; lease heartbeat remains active. Exact archive counts still use grouped SQL; no new incrementally maintained count projection. Semantic cache invalidation still falls back to mailbox domains when exact affected keys are unknown; a multi-instance failure may leave a bounded stale interval. Remote Watch side effects across multiple live App processes remain a limitation: current deployment is a single resident app; do not assert multi-replica exactly-once registration. No arbitrary retry bypass or weakened checks were introduced to obtain green results.
