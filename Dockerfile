# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS builder
RUN npm install -g pnpm@12.29.0
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .
ARG GITHUB_SHA=""
ENV GITHUB_SHA=${GITHUB_SHA}
RUN pnpm run build:node

FROM node:22-bookworm-slim AS prod-deps
RUN npm install -g pnpm@12.29.0
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    ENVIRONMENT=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    FRESHBOS_DATA_DIR=/data \
    DATABASE_URL=/data/freshbos.sqlite \
    FRESHBOS_FILES_DIR=/data/files

RUN mkdir -p /data && chown -R node:node /data

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node scripts/node-server.mjs ./scripts/node-server.mjs

USER node
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "scripts/node-server.mjs"]
