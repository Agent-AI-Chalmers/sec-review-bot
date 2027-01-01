FROM ghcr.io/pnpm/pnpm:12-alpine AS pnpm

FROM node:26-alpine AS builder

COPY --from=pnpm /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"

WORKDIR /repo

# Cache dependency installation independently of probe source changes.
COPY --from=workspace package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY package.json smoke-tests/package.json
RUN CI=true pnpm --filter @sec-review-bot/smoke-tests... install --frozen-lockfile
RUN pnpm --filter @sec-review-bot/smoke-tests deploy --prod /prod

WORKDIR /repo/smoke-tests

COPY tsconfig.json *.ts ./
RUN pnpm run build

FROM node:26-alpine AS probe

WORKDIR /repo/smoke-tests
COPY --from=builder /prod ./
COPY --from=builder /repo/smoke-tests/dist ./dist

ENTRYPOINT ["node"]
