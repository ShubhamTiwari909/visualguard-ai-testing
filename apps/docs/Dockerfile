FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /workspace

RUN npm install --global pnpm@9.0.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/docs/package.json apps/docs/package.json
RUN pnpm --filter @visualguard/docs install --frozen-lockfile

COPY apps/docs/astro.config.mjs apps/docs/tsconfig.json apps/docs/
COPY apps/docs/public/ apps/docs/public/
COPY apps/docs/src/ apps/docs/src/
COPY action/action.yml action/

ARG DOCS_SITE_URL=""
RUN DOCS_BASE_PATH=/ DOCS_PRODUCTION=false DOCS_SITE_URL="$DOCS_SITE_URL" pnpm docs:build

FROM nginx:stable-alpine
ENV PORT=8080 NGINX_ENVSUBST_FILTER="^PORT$"
COPY apps/docs/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /workspace/apps/docs/dist/ /srv/docs/
EXPOSE 8080
