# syntax=docker/dockerfile:1
# Build from the repository root:
#   docker build -f apps/worker/Dockerfile -t backend-uptime-worker .

FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable

FROM base AS builder
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml .npmrc ./
COPY turbo.json ./
COPY packages ./packages
COPY apps/worker ./apps/worker
RUN pnpm install --frozen-lockfile
RUN pnpm exec turbo run build --filter=@backend-uptime/worker...

FROM base AS runner
ENV NODE_ENV=production
WORKDIR /repo
RUN addgroup -S app && adduser -S app -G app

# Trust the Amazon RDS certificate authorities: node-postgres treats
# sslmode=require as verify-full against Node's CA store, which lacks the RDS
# CAs. Same pinned bundle as apps/api/Dockerfile; keep the checksums in sync.
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
  --chmod=0444 \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem

COPY --from=builder --chown=app:app /repo ./
USER app
CMD ["node", "apps/worker/dist/index.js"]
