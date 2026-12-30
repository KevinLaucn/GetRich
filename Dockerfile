# Frontend production build (TypeScript + Vite)
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node-build
FROM node-build AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY app/frontend/package.json ./app/frontend/
RUN npm ci --ignore-scripts --no-audit --no-fund && mkdir -p app/frontend/node_modules
COPY app/frontend/index.html app/frontend/vite.config.js app/frontend/tsconfig.json ./app/frontend/
COPY app/frontend/privacy.html app/frontend/terms.html app/frontend/data-deletion.html ./app/frontend/
COPY app/frontend/src ./app/frontend/src
COPY app/frontend/public ./app/frontend/public
COPY app/contracts/http ./app/contracts/http
COPY app/contracts/mail ./app/contracts/mail
COPY app/contracts/navigation ./app/contracts/navigation
COPY app/contracts/openapi.json ./app/contracts/openapi.json
ARG GETRICH_SOURCE_COMMIT
RUN FACAI_ACCOUNT_API_BUILD=1 GETRICH_PRODUCTION_BUILD=1 npm run build --workspace @getrich/frontend
COPY scripts/build/compress-web-assets.mjs ./scripts/build/
COPY scripts/release/check-native-vault-bundle.mjs ./scripts/release/
COPY scripts/release/prepare-client-notices.mjs ./scripts/release/
COPY LICENSE.md ./
COPY docs/brands.md ./docs/
COPY docs/notices ./docs/notices
COPY app/frontend/LICENSE app/frontend/NOTICE.md ./app/frontend/
COPY app/desktop/LICENSE app/desktop/NOTICE.md ./app/desktop/
RUN if [ -n "$GETRICH_SOURCE_COMMIT" ]; then CI=1 node scripts/release/prepare-client-notices.mjs dist --commit "$GETRICH_SOURCE_COMMIT"; else node scripts/release/prepare-client-notices.mjs dist; fi \
  && node scripts/release/check-native-vault-bundle.mjs dist && node scripts/build/compress-web-assets.mjs dist

# Only the dependency graph crosses this stage boundary. Source edits and
# desktop version bumps leave the compiled third-party layer reusable.
FROM node-build AS rust-plan
RUN --mount=type=bind,target=/src node /src/scripts/build/rust-dependencies.mjs --plan /recipe

# Rust workspace release build (zero Node runtime in production)
FROM rust:1.100.1-bookworm@sha256:06c6f058ead65e977c85a8efe6896e543d0785db44c185831733b58ec74084cd AS rust-builder
WORKDIR /app
# Optional cap for resource-constrained local smoke builds; CI keeps Cargo defaults.
ARG CARGO_BUILD_JOBS
COPY --from=rust-plan /recipe /recipe
RUN cargo build --manifest-path /recipe/Cargo.toml --target-dir /app/target --locked --release --bin getrich-app --bin getrich-bootstrap \
  && cargo clean --manifest-path /recipe/Cargo.toml --target-dir /app/target --locked --release --workspace

# Keep server crate notices with the binaries. Hayro also embeds separately
# licensed PDFium fonts, Adobe CMaps and ICC profiles below the crate roots.
RUN cd "$CARGO_HOME/registry/src" \
  && mkdir /app/server-licenses \
  && find . -mindepth 3 -maxdepth 3 -type f \( -iname 'license*' -o -iname 'notice*' -o -iname 'copying*' \) \
       -exec cp --parents -t /app/server-licenses {} + \
  && cp --parents -t /app/server-licenses */hayro-*/assets/README.md \
       */hayro-font-*/assets/LICENSE_FOXIT */hayro-cmap-*/assets/LICENSE.txt \
       */hayro-interpret-*/assets/CGATS_LICENSE.txt */hayro-jpeg2000-*/assets/LICENSE.txt

COPY Cargo.toml Cargo.lock ./
COPY app/backend/crates ./app/backend/crates
COPY app/backend/migrations ./app/backend/migrations
COPY app/desktop ./app/desktop
# Explicitly opt in only when building the isolated local development image.
ARG GETRICH_LOCAL_VAULTWARDEN_TEST=0
RUN case "$GETRICH_LOCAL_VAULTWARDEN_TEST" in \
      0) cargo build --locked --release --bin getrich-app --bin getrich-bootstrap ;; \
      1) cargo build --locked --release --bin getrich-app --bin getrich-bootstrap --features getrich-server/local-vaultwarden-test ;; \
      *) exit 2 ;; \
    esac

# Fetch the pinned native Codex CLI binary for the target platform without shipping Node.js in production
FROM --platform=$TARGETPLATFORM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS codex-fetch
RUN npm install -g @openai/codex@0.179.0 \
  && CODEX_BIN="$(find /usr/local/lib/node_modules/@openai/codex -type f -name codex | head -n 1)" \
  && test -n "$CODEX_BIN" \
  && install -Dm755 "$CODEX_BIN" /tmp/codex-bin/codex

# Minimal production runtime: Rust binaries, compiled frontend assets, CA certs, and native Codex CLI (zero Node.js)
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS production
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o 1000 -g 1000 /var/lib/getrich/codex
WORKDIR /app
COPY --from=rust-builder /app/target/release/getrich-app /usr/local/bin/getrich-app
COPY --from=rust-builder /app/target/release/getrich-bootstrap /usr/local/bin/getrich-bootstrap
COPY --from=rust-builder /app/server-licenses /usr/share/doc/getrich-server/licenses
COPY --from=codex-fetch /tmp/codex-bin/codex /usr/local/bin/codex
RUN /usr/local/bin/codex --version
COPY --from=frontend-build /app/dist ./dist
USER 1000:1000
CMD ["/usr/local/bin/getrich-app"]
