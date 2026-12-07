# syntax=docker/dockerfile:1.7
# Build context = repo root. Builds standalone static SPA for `apps/web` served by nginx.
#   docker build -f docker/web.Dockerfile -t web:local .     (uv run poe docker:build:web)
# Separate-origin deploy: pass --build-arg VITE_API_BASE_URL=https://api.example.com
# Same-origin proxy deploy: run with -e API_UPSTREAM=http://api:3000

FROM node:24-slim AS build
ARG VITE_API_BASE_URL=""
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    VITE_API_BASE_URL=$VITE_API_BASE_URL
WORKDIR /repo

RUN corepack enable && corepack prepare pnpm@11.5.2 --activate

COPY apps/web/package.json apps/web/pnpm-lock.yaml apps/web/pnpm-workspace.yaml apps/web/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm --dir apps/web install --frozen-lockfile

COPY apps/web apps/web
RUN pnpm --dir apps/web build

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY --chmod=755 docker/web-entrypoint.sh /docker-entrypoint.d/15-web-config.sh
ENV PORT=8080 \
    API_UPSTREAM=""
EXPOSE 8080
