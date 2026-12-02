# Build context must be the repo root (pnpm workspace — needs lib/db, lib/api-client-react, etc.):
#   docker build -f artifacts/api-server/Dockerfile -t munim-api-server .
FROM node:24-slim AS base
RUN corepack enable && corepack prepare pnpm@11.21.0 --activate
WORKDIR /app

FROM base AS builder
# Native modules (bcrypt, etc.) may need to compile from source.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @workspace/api-server run build
RUN pnpm --filter @workspace/web run build

# Keep the exact same absolute paths as the builder stage — esbuild-plugin-pino
# bakes an absolute path to its worker-thread file (dist/thread-stream-worker.mjs)
# at build time, so relocating the output in the runtime stage breaks it.
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=builder /app /app
WORKDIR /app
EXPOSE 8080
CMD ["node", "--enable-source-maps", "artifacts/api-server/dist/index.mjs"]
