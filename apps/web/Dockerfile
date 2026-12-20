# syntax=docker/dockerfile:1

# ---- Builder ----
FROM node:22-alpine AS builder
RUN corepack enable
WORKDIR /repo

# NEXT_PUBLIC_* must be present at build time — they are inlined into the bundle.
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
# Comma-separated hostnames the app itself serves (e.g. app.staging.uptimeflow.in).
# Any other hostname is treated as a customer's custom status-page domain by
# middleware.ts, so an empty value makes the app's own host return 404.
ARG NEXT_PUBLIC_APP_HOSTNAMES=
ENV NEXT_PUBLIC_APP_HOSTNAMES=${NEXT_PUBLIC_APP_HOSTNAMES}
# Public origin of the web app (e.g. https://uptimeflow.in): canonical and
# Open Graph URLs of status pages, robots.txt's host, and the dashboard's links
# to public status pages. Empty (the default) leaves those links relative and
# the canonical URL out, which is what an image built without it always did.
ARG NEXT_PUBLIC_APP_URL=
ENV NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL}
ENV NEXT_TELEMETRY_DISABLED=1

# Copy manifests first for cache-friendly installs.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml turbo.json ./
COPY packages/config/package.json packages/config/
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile

# Copy the sources needed to build the web app and its workspace deps.
COPY packages/config packages/config
COPY packages/shared packages/shared
COPY apps/web apps/web

RUN pnpm --filter @backend-uptime/shared build \
  && pnpm --filter @backend-uptime/web build

# ---- Runner ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs

# Next.js standalone output bundles only what the server needs.
COPY --from=builder --chown=nextjs:nodejs /repo/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=nextjs:nodejs /repo/apps/web/public ./apps/web/public

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/ || exit 1

CMD ["node", "apps/web/server.js"]
