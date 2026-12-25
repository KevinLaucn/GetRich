# Browser runtime regression (isolated)

Run from the repository root with installed dependencies (Node 24+, compatible Chromium):

```sh
node scripts/browser/frontend-runtime-regression.mjs
```

The script owns an OS-allocated loopback port, a new Chromium profile, and a temporary Vite production build directory. It neither runs nor uses the normal development server, production backend, existing browser profile, shared `dist`, real mailboxes, nor a real password vault. It enables the account API build against a synthetic HTTP session fixture with sample data. The external development Worker override is explicitly disabled. All requests outside the fixture origin are blocked by the browser network harness; no real integration tokens or data are needed. The fixture deliberately returns 404 for unrelated real-data API requests.

The test first checks that a Vault route is denied without an authoritative capability, then that a synthetic configured cross-origin Vault is displayed via the official Web fallback without creating a native SDK worker in the release build, and finally that removing the capability hides its entry. It does not verify the same-origin native integration, attempt login or decryption, or verify real Vaultwarden interoperability; those require separate isolated tests.

After two identical warm-up rounds of the five main routes and dialogs, the stress phase preserves one browser document across 100 actual rail clicks and 100 search-modal open/close pairs. It exercises the mail composer and reading thread, chat thread, new task and dashboard customisation interactions in each round. It waits for route-specific UI readiness, not simply URL changes. CDP performs GC between snapshots taken after identical batches of five rounds. Output includes:

- actual user-interface route readiness timings (p50, p95, max);
- active timeouts, intervals, workers constructed/terminated, DOM element counts;
- Chromium DOM counters, JS listeners and post-GC heap counters;
- Long Tasks API cumulative count/duration/maximum after warm-up, when supported (not Core Web Vitals);
- uncaught browser exceptions, asset failures, blocked URLs, fixture request counts;
- raw/gzip/Brotli sizes of index-named build chunks and Vite manifest static entry import closure (excluding dynamic route chunks), plus font assets.

The browser profile and temporary build directory are cleaned in a finally block. Do not use this test as proof of real Gmail/Vault connectivity or production Core Web Vitals. Timing and byte metrics depend on the host and browser; compare results with the same browser, fixtures, build flags, environment and sampling method. The deterministic assertions cover route/modal behaviour, release vault isolation, blocked side effects, exceptions and asset failures. Monotonic accumulation of at least one outstanding interval per repeated cycle fails the run; non-deterministic heap/DOM/listener trends remain visible for human investigation rather than imposing machine-dependent thresholds. Dedicated desktop WebView, real live-data cache, and browser-network/CPU profiling still require their own tests.

This is an opt-in release/engineering smoke test because the repeated UI interactions and isolated browser build cost more than unit tests. Consider scheduling it for release-candidate builds or on-demand CI; keep short correctness-focused browser tests in the normal CI gate.
