# GODS PERPS AI V1.5.1 — Bun-Compatible Reproducible Multi-Stage Cloud Run Dockerfile
FROM oven/bun:1.4-alpine AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM oven/bun:1.4-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV ACTIVE_NETWORK=PAPER
ENV MAINNET_EXECUTION_LOCK=true
ENV WORKER_ROLE=ALL

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/src ./src
COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json
COPY --from=builder /app/migrations ./migrations
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/*.md ./

RUN addgroup -S gods && adduser -S gods -G gods && mkdir -p /app/data && chown -R gods:gods /app
USER gods

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/health || exit 1

CMD ["bun", "server.ts"]
