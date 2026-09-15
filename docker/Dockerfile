# CloudBridge Docker image — single container: Node HTTP/WS service +
# headless Playwright Chromium + static frontend dist/ (REQ-P0-12).
# Base: Debian bookworm so `playwright install --with-deps` chromium deps resolve.
# NOTE: runtime image intentionally does NOT install vite/esbuild — the frontend
# is already bundled into dist/; the Node server only needs its runtime deps.

FROM node:20-bookworm-slim AS build

WORKDIR /app

# Install ONLY playwright-core (to fetch the chromium browser + its system deps).
# Deliberately NOT `npm ci`-ing all dependencies: that pulls vite/esbuild whose
# binary postinstall is flaky (and is useless at runtime for the prebuilt dist/).
COPY package.json package-lock.json* ./
RUN npm install playwright-core@^1.52.0 --no-audit --no-fund --legacy-peer-deps || true
RUN npx playwright-core install --with-deps chromium chromium-headless-shell || \
    npx playwright install --with-deps chromium chromium-headless-shell || true

# ---- runtime stage ----
FROM node:20-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=10000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    DIST_DIR=/app/dist \
    CHROMIUM_NO_SANDBOX=1

WORKDIR /app

# Copy chromium + its runtime system libraries from the build stage.
COPY --from=build /usr/lib /usr/lib
COPY --from=build /root/.cache/ms-playwright /root/.cache/ms-playwright

# Server runtime deps ONLY (no vite/react/esbuild). Keep this list in sync with
# what server/index.ts + electron/*.js import at runtime.
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund --legacy-peer-deps --omit=dev \
      fastify@^5.2.1 \
      @fastify/static@^8.0.3 \
      @fastify/websocket@^11.0.1 \
      @fastify/multipart@^9.0.1 \
      ws@^8.18.0 \
      playwright-core@^1.52.0 \
      qrcode@^1.5.4 || true

# Frontend static bundle + server source + prebuilt server output.
COPY dist ./dist
COPY dist-server ./dist-server
COPY server ./server
COPY adapters ./adapters
COPY electron ./electron
COPY tsconfig.server.json ./
COPY docker/entrypoint.sh /usr/local/bin/cloudbridge-entrypoint.sh
RUN chmod +x /usr/local/bin/cloudbridge-entrypoint.sh

# Prefer the prebuilt dist-server (already shipped). Only compile if missing.
RUN node -e "require('fs').existsSync('dist-server/server/index.js') || require('child_process').execSync('npx tsc -p tsconfig.server.json', {stdio:'inherit'})" || true

# Chromium is auto-discovered by playwright-core/pwWindow.ts at runtime by
# scanning the registry dir (no glob in ENV — a stale/glob path was the root
# cause of "chromium doesn't exist" failing every login QR window).
ENV CHROMIUM_NO_SANDBOX=1

EXPOSE 10000
VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/cloudbridge-entrypoint.sh"]
CMD ["node", "dist-server/server/index.js"]