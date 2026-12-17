# The public site (recievr.com) as a small static server that sends the security headers in
# apps/recievr-site/public/_headers. Use it on any host that doesn't read _headers files itself.
# Build from the repository root:  docker build -f deploy/site.Dockerfile -t recievr-site .
# Builds with the classic builder too (DOCKER_BUILDKIT=0). Behind a proxy with its own certificate,
# add --build-arg EXTRA_CA="$(cat ca.pem)"; it is used in the build stage only, which is never shipped.
# Listens on $PORT (default 8080), as a non-root user. TLS ends in front of it.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:stable-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY . .
ARG EXTRA_CA=""
RUN if [ -n "$EXTRA_CA" ]; then printf '%s\n' "$EXTRA_CA" > /tmp/extra_ca.pem; export NODE_EXTRA_CA_CERTS=/tmp/extra_ca.pem; fi; \
    ok=0; corepack enable \
      && pnpm install --frozen-lockfile --filter @recievr/site... --filter recievr \
      && pnpm --filter @recievr/site build \
      && cd apps/recievr-site && node --import tsx deploy/nginx-conf.ts dist/_headers > /tmp/site.conf.template \
      && rm dist/_headers \
      || ok=$?; \
    rm -f /tmp/extra_ca.pem; exit $ok

FROM ${NGINX_IMAGE}
ENV PORT=8080
COPY --from=build /tmp/site.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/recievr-site/dist /usr/share/nginx/html
EXPOSE 8080
