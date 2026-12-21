# SensorPush MCP: a single container. Fastify serves the MCP endpoint and runs the
# SensorPush sync loop; SQLite lives on a bind-mounted volume. Same shape as Calorie Tracker's.
#
# deploy.sh builds the server (an esbuild bundle that inlines the MCP SDK and
# zod) on the developer machine and ships dist/ in the build context. The VM is
# an e2-micro with 1 GB RAM shared by four apps, so it only runs `npm ci` for
# the two runtime dependencies (fastify, better-sqlite3) and never a bundler.

# ── deps: production node_modules (+ native better-sqlite3) ────────────────────
FROM node:22-bookworm-slim AS deps
WORKDIR /app
# --ignore-scripts: better-sqlite3 13 ships prebuilt binaries in the npm package,
# so nothing needs compiling (no Python or toolchain in the slim image). The
# node -e line fails the build, rather than the app's first start, if the
# native binary doesn't load. See MatCreator's Dockerfile for the full story.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && node -e "const D = require('better-sqlite3'); new D(':memory:').prepare('select 1').get()" \
  && npm cache clean --force

# ── runtime ───────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATABASE_PATH=/data/sensorpush.sqlite

COPY --from=deps /app/node_modules ./node_modules
# package.json carries "type": "module", which tells Node how to load dist/*.js.
COPY package.json ./
# Prebuilt by deploy.sh (`npm run build`) on the developer machine.
COPY dist ./dist

# Code stays root-owned (and the root filesystem is mounted read-only), so the
# app can't modify itself. The unprivileged `node` user (uid 1000) owns only
# /data; /opt/sensorpush/data on the VM is chowned to 1000 by deploy.sh.
#
# The nightly backup job (MatCreator repo, scripts/backup/) runs its
# better-sqlite3 snapshot inside this container; it resolves the module from
# /app, which this layout satisfies.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 3000

# The server handles SIGTERM (through tini, since compose sets `init: true`).
CMD ["node", "--enable-source-maps", "dist/index.js"]
