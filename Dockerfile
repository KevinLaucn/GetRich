FROM node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624 AS production
WORKDIR /app
COPY dist ./dist
COPY scripts/preview.mjs scripts/docker-network.mjs ./scripts/
COPY frontend/src/config/page-paths.js ./frontend/src/config/page-paths.js
COPY backend/src/core/credential-crypto.mjs ./backend/src/core/
COPY backend/src/integrations/nylas ./backend/src/integrations/nylas
COPY backend/src/modules/integrations/nylas-*.mjs ./backend/src/modules/integrations/
USER 1000:1000
CMD ["node", "scripts/preview.mjs"]
