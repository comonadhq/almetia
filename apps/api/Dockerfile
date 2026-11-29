ARG BUN_VERSION=1.4.4
FROM oven/bun:${BUN_VERSION} AS base
WORKDIR /app

FROM base AS pruner
COPY . .
RUN bunx turbo prune @almetia/api --docker

FROM base AS installer
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/bun.lock ./bun.lock
RUN bun install --frozen-lockfile

FROM base AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=installer /app/node_modules ./node_modules
COPY --from=pruner /app/out/full/ .

EXPOSE 3602
CMD ["bun", "run", "apps/api/src/serve.ts"]
