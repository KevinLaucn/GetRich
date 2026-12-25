# GetRich client — license, dependency source and reproducible build

## Scope

GetRich-owned Web and desktop client software is licensed under GPL-3.0-only; see the [scope notice](../../LICENSE.md) and [GNU GPL v3 text](GPL-3.0.txt). Original third-party materials retain their individual licenses. The separate server is not relicensed by this notice. No rights in Bitwarden or Vaultwarden trademarks or other third-party marks are granted.

## Precisely pinned Bitwarden dependency

The application uses the open-source `@bitwarden/sdk-internal` npm package, not the commercial SDK.

| Field | Value |
|---|---|
| npm version | `0.2.0-main.1277` |
| Package license | GPL-3.0 |
| Source revision | [42c83915711d555a032d577a8f6b05f1efafde8a](https://github.com/bitwarden/sdk-internal/tree/42c83915711d555a032d577a8f6b05f1efafde8a) |
| Registry tarball | [exact version](https://registry.npmjs.org/@bitwarden/sdk-internal/-/sdk-internal-0.2.0-main.1277.tgz) |
| npm integrity | `sha512-KAhDHZyagcL2aNVraaesBj5KDKl+4Jqu+AJ4clkw3blCxoKhyZ3bcTkFvhOMKjrxemJFEp1xc+o1/ehHNBrfjQ==` |
| Shipped Wasm SHA-256 | `5d1bac9dcecdbf8f8995f34e4a10a87b94a0895923b4f457f427497d03435794` |

The upstream [open-source npm package manifest](https://github.com/bitwarden/sdk-internal/blob/42c83915711d555a032d577a8f6b05f1efafde8a/crates/bitwarden-wasm-internal/npm/package.json) and [build workflow](https://github.com/bitwarden/sdk-internal/blob/42c83915711d555a032d577a8f6b05f1efafde8a/.github/workflows/build-wasm-internal.yml) distinguish the GPL artifact from a separate commercial build. The repository as a whole has [dual-license and commercial-only directory boundaries](https://github.com/bitwarden/sdk-internal/blob/42c83915711d555a032d577a8f6b05f1efafde8a/LICENSE); do not treat all upstream files as GPL or redistribute commercial-only files merely because they are visible. GetRich uses the unmodified upstream package. Its own worker and integration adapter are in `app/frontend/src/features/vault/worker/`, covered by the client GPL grant. Preserve both the original upstream license and source attribution.

The upstream Password Manager SDK is internal and unstable; its interface is not the stable public Secrets Manager SDK. Update only after pinning the replacement version, upstream revision and artifact integrity and testing Vaultwarden interoperability.

## Corresponding source availability

For each released client (Web, desktop NSIS installer/updater, or Web assets packaged in a Docker image), publish or prominently link to the **exact GetRich source commit used for that object-code build**, not a moving branch. The release commit’s complete archive must include the frontend, Windows/Tauri host, shared desktop crates, implementation and interface source necessary to modify the client, worker adapter, lockfiles, build definitions, and the scripts needed to generate, install and run that client. This file, the GPL license, applicable third-party notices and exact source identity must be available alongside the distributed client. A GitHub Release tag must be checked against the actual build commit; an automatic tag created at a different ref is not an acceptable source identity.

Repository: [GetRich source](https://github.com/KevinLaucn/GetRich). For a release commit replace `<BUILD_SHA>` with the verified full source commit:

- Source tree: `https://github.com/KevinLaucn/GetRich/tree/<BUILD_SHA>`
- Archive: `https://github.com/KevinLaucn/GetRich/archive/<BUILD_SHA>.tar.gz`
- Bitwarden corresponding source: the exact upstream revision linked above, including its build instructions and applicable source dependencies.

These links are a **release template**, not a claim that an unreleased candidate has already been published. Make the completed release-specific source notice accessible on every distribution channel (including R2 updates), at no additional charge; retain that corresponding source for as long as the associated object code is offered. If third-party source is no longer available from its original location, arrange equivalent access to the necessary source under its applicable license before continuing distribution. Do not redistribute commercial-only upstream files. A release must not claim complete source availability if a required source component is missing, restricted or does not correspond to the binary.

## Build from the exact source checkout

Use the repository's fixed Node/npm and pinned Rust toolchain, rather than installing unpinned dependencies. Start from a fresh, clean checkout of the exact release commit (`<BUILD_SHA>`), and run these commands from the repository root. When building a modified source tree, do not identify it as the original release.

```sh
export GETRICH_SOURCE_COMMIT="$(git rev-parse HEAD)"
npm ci
FACAI_ACCOUNT_API_BUILD=1 GETRICH_PRODUCTION_BUILD=1 npm run build --workspace @getrich/frontend
CI=1 node scripts/release/prepare-client-notices.mjs dist --commit "$GETRICH_SOURCE_COMMIT"
node scripts/release/check-native-vault-bundle.mjs dist
```

Vite clears `dist` on each build, so generate the license and exact corresponding-source notices **after** Vite and before the bundle guard. The source commit must be exported **before** Vite so the in-app source link also identifies that exact commit.

On Windows, install the standard Tauri/NSIS build prerequisites and the pinned Rust toolchain, then run the checked-in desktop build. The existing CI provides an unsigned verification path. From the repository root in PowerShell 7, for the same clean release checkout:

```powershell
$env:GETRICH_SOURCE_COMMIT = (git rev-parse HEAD).Trim()
$env:CI = '1'
npm ci
$config = Join-Path $env:TEMP "getrich-unsigned-bundle.json"
'{"bundle":{"createUpdaterArtifacts":false}}' | Set-Content -LiteralPath $config -Encoding utf8
Push-Location app/desktop/windows/src-tauri
try {
    npm exec -- tauri build --bundles nsis --config $config
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed" }
} finally {
    Pop-Location
}
node scripts/release/check-native-vault-bundle.mjs dist
```

The Tauri pre-build command prepares the installer and runs the desktop Vite build, which generates the npm and Windows-target Rust license notices before packaging.

This allows building a locally installable client without the official release signing keys or private server configuration. Those credentials must not be included in the corresponding source. Configure your own update/signing infrastructure if publishing modified packages.

To build the upstream SDK itself, consult its [pinned source README](https://github.com/bitwarden/sdk-internal/blob/42c83915711d555a032d577a8f6b05f1efafde8a/README.md), [toolchain/build workflow](https://github.com/bitwarden/sdk-internal/blob/42c83915711d555a032d577a8f6b05f1efafde8a/.github/workflows/build-wasm-internal.yml) and [Wasm build script](https://github.com/bitwarden/sdk-internal/blob/42c83915711d555a032d577a8f6b05f1efafde8a/crates/bitwarden-wasm-internal/build.sh). The official open-source release follows the `build.sh -r -p` path, without commercial `-b` or debug/crypto-tracing features. The dependency version and integrity are locked in GetRich; the release bundle guard checks its actual Wasm bytes rather than trusting metadata alone.

## Other license notices and release checks

- Keep [Bricklane MIT](BRICKLANE-LICENSE.txt), [ReUI free component MIT](REUI-MIT-LICENSE.txt), [third-party notices](BRICKLANE-THIRD-PARTY.md), [Inter OFL](INTER-OFL-LICENSE.txt) and all applicable source/dependency notices. Paid or restricted component material is not relicensed by the client grant.
- The two Vaultwarden identification SVGs in GetRich are byte-identical to the [1.38.0 source resources](https://github.com/dani-garcia/vaultwarden/tree/1.38.0/resources). Retain the [upstream AGPL text](VAULTWARDEN-AGPL-3.0.txt) for these assets. This identification use is not an affiliation or trademark grant, and the separate Vaultwarden server retains its own license.
- HarmonyOS Sans is an optional device-installed font only; its unmodified proprietary font binaries are not included in the GPL client artifact. The original notice remains in the repository for historical attribution. Independently licensed artwork, fonts and marks are not given a GPL license by being distributed next to the client.
- Generate a version-specific inventory of actually distributed npm and Rust dependency licenses and retain the applicable copyright and license notices (for example the selected MIT/Apache/BSD/Zlib/Unicode terms and MPL-2.0 obligations). Source-only notices for a prior build do not replace this artifact-specific review.

The public release gate should verify the pinned SDK bytes, build/source commit identity, access to the completed source links, actual notice files in the distributable artifact, and the absence of unapproved private SDK paths, secrets and restricted font binaries. Do not publish a release until all those conditions are satisfied.
