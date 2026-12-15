# Frontend production build (TypeScript + Vite)
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY app/frontend/package.json ./app/frontend/
RUN npm ci --ignore-scripts --no-audit --no-fund && mkdir -p app/frontend/node_modules
COPY app/frontend/index.html app/frontend/vite.config.js app/frontend/tsconfig.json ./app/frontend/
COPY app/frontend/src ./app/frontend/src
COPY app/frontend/public ./app/frontend/public
COPY app/contracts/http ./app/contracts/http
COPY app/contracts/mail ./app/contracts/mail
COPY app/contracts/navigation ./app/contracts/navigation
COPY app/contracts/openapi.json ./app/contracts/openapi.json
RUN FACAI_ACCOUNT_API_BUILD=1 npm run build --workspace @getrich/frontend

# Rust workspace release build (zero Node runtime in production)
FROM rust:1-bookworm AS rust-builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY app/backend/crates ./app/backend/crates
RUN cargo build --release --workspace --bins

# Minimal production runtime: only Rust binaries, compiled frontend assets, and CA certs
FROM debian:bookworm-slim AS production
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=rust-builder /app/target/release/getrich-app /usr/local/bin/getrich-app
COPY --from=rust-builder /app/target/release/getrich-mail-webhook /usr/local/bin/getrich-mail-webhook
COPY --from=rust-builder /app/target/release/getrich-mail-worker /usr/local/bin/getrich-mail-worker
COPY --from=rust-builder /app/target/release/getrich-mail-pixel /usr/local/bin/getrich-mail-pixel
COPY --from=frontend-build /app/dist ./dist
USER 1000:1000
CMD ["/usr/local/bin/getrich-app"]
