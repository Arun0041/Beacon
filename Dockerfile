# Beacon portal — multi-stage, non-root, healthchecked.
# Build:  docker build -t beacon-portal .
# Run:    docker run -p 8787:8787 --env-file server/.env beacon-portal
# Dev note: the client ships as static files built into this image; the API
# and the SPA share one process (server/src/index.ts).

# ---------- stage 1: build ----------
FROM node:20-alpine AS build
WORKDIR /app

# install all workspaces (root lockfile drives reproducibility)
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/crypto/package.json packages/crypto/
COPY packages/simulator/package.json packages/simulator/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --no-audit --no-fund

COPY packages/ packages/
COPY server/ server/
COPY client/ client/

# build the SPA (vite) — static output is served by the portal process
RUN npm run build -w client

# ---------- stage 2: runtime ----------
FROM node:20-alpine
WORKDIR /app

ENV NODE_ENV=production
# unprivileged runtime user
RUN addgroup -S beacon && adduser -S beacon -G beacon

# production dependencies only (root lockfile)
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/crypto/package.json packages/crypto/
COPY server/package.json server/
RUN npm ci --omit=dev --no-audit --no-fund -w server -w @beacon/shared -w @beacon/crypto && \
    npm cache clean --force

# workspace package SOURCES are imported directly by tsx (main: ./src/index.ts)
COPY packages/shared/src/ packages/shared/src/
COPY packages/crypto/src/ packages/crypto/src/
COPY server/ server/
# migrations ship with the image (applied at boot by src/migrate.ts)
COPY server/migrations/ server/migrations/
COPY --from=build /app/client/dist client/dist

USER beacon

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# server/src/index.ts serves the API + the built SPA
CMD ["./node_modules/.bin/tsx", "server/src/index.ts"]
