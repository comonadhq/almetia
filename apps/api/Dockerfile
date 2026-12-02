ARG BUN_VERSION=1.4.4
FROM oven/bun:${BUN_VERSION} AS base
WORKDIR /app

FROM base AS pruner
COPY . .
RUN bunx turbo@2.11.10 prune @almetia/api --docker

FROM base AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/bun.lock ./bun.lock
RUN bun install --frozen-lockfile --ignore-scripts
COPY --from=pruner /app/out/full/ .

EXPOSE 3602
CMD ["bun", "run", "apps/api/src/serve.ts"]
