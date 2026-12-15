FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --workspaces=false --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runtime
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY scripts/preview.mjs scripts/docker-network.mjs scripts/mail-open-pixel.mjs scripts/nylas-webhook.mjs scripts/nylas-mail-worker.mjs ./scripts/
COPY backend/src/core/background-jobs.mjs ./backend/src/core/
COPY backend/src/core/credential-crypto.mjs backend/src/core/http-contract.mjs backend/src/core/workspace-postgres.mjs ./backend/src/core/
COPY contracts/http ./contracts/http
COPY contracts/mail ./contracts/mail
COPY contracts/navigation ./contracts/navigation
COPY backend/src/integrations/nylas ./backend/src/integrations/nylas
COPY backend/src/modules/integrations/nylas-*.mjs ./backend/src/modules/integrations/
COPY backend/src/modules/integrations/mail-open-pixel.mjs ./backend/src/modules/integrations/
USER 1000:1000
CMD ["node", "scripts/preview.mjs"]

# Local-only frontend HMR. Source is mounted separately, never baked into production.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS dev-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
RUN npm ci --ignore-scripts --no-audit --no-fund && mkdir -p frontend/node_modules

FROM runtime AS development
COPY backend/src/modules/account ./backend/src/modules/account
COPY backend/src/modules/notifications ./backend/src/modules/notifications
COPY backend/src/integrations/zernio ./backend/src/integrations/zernio
COPY backend/src/integrations/frankfurter ./backend/src/integrations/frankfurter
COPY backend/src/modules/integrations/zernio-status.mjs backend/src/modules/integrations/frankfurter.mjs ./backend/src/modules/integrations/
COPY --from=dev-deps /app/node_modules ./node_modules
COPY --from=dev-deps /app/frontend/node_modules ./frontend/node_modules
COPY frontend/vite.config.js frontend/package.json ./frontend/
ENV FACAI_PREVIEW_MODE=development
CMD ["node", "--watch", "scripts/preview.mjs"]

# Browser assets are platform-neutral; run the frontend compiler on the builder's native CPU.
# The runtime installation above still runs for each target platform.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
RUN npm ci --ignore-scripts --no-audit --no-fund && mkdir -p frontend/node_modules
COPY frontend/index.html frontend/vite.config.js ./frontend/
COPY frontend/src ./frontend/src
COPY frontend/public ./frontend/public
COPY contracts/http ./contracts/http
COPY contracts/mail ./contracts/mail
COPY contracts/navigation ./contracts/navigation
RUN FACAI_ACCOUNT_API_BUILD=1 npm run build --workspace @getrich/frontend

# Default target for normal deployments. Build tools and source stay out of the runtime.
FROM runtime AS production
COPY backend/src/modules/account/local-account.mjs backend/src/modules/account/mail-preferences.mjs ./backend/src/modules/account/
COPY --from=frontend-build /app/dist ./dist
