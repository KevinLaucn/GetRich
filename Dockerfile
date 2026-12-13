FROM node:22-bookworm@sha256:8a34c4ab3ea2c5cd194f07e317b2a8f09461d3c8b05c4e34c8ccd56d56024c4d
WORKDIR /app
COPY dist ./dist
COPY scripts/preview.mjs scripts/docker-network.mjs ./scripts/
COPY frontend/src/config/page-paths.js ./frontend/src/config/page-paths.js
COPY backend/src/core/credential-crypto.mjs ./backend/src/core/
COPY backend/src/integrations/nylas ./backend/src/integrations/nylas
COPY backend/src/modules/integrations/nylas-*.mjs ./backend/src/modules/integrations/
USER 1000:1000
CMD ["node", "scripts/preview.mjs"]
