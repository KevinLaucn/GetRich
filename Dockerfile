FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS production
WORKDIR /app
COPY dist ./dist
COPY scripts/preview.mjs scripts/docker-network.mjs ./scripts/
COPY frontend/src/config/page-paths.js ./frontend/src/config/page-paths.js
COPY backend/src/core/credential-crypto.mjs ./backend/src/core/
COPY backend/src/integrations/nylas ./backend/src/integrations/nylas
COPY backend/src/modules/integrations/nylas-*.mjs ./backend/src/modules/integrations/
USER 1000:1000
CMD ["node", "scripts/preview.mjs"]
