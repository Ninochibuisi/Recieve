# One image for every Recievr process. Which one runs is the command:
#   api (default)   the API, checkout endpoints, owner dashboard and merchant dashboard listeners
#   gateway         sends test keys and test checkouts to the sandbox, everything else to live
#   cli ...         the owner tools (recievr doctor, migrate, backup, revenue report, ...)
# Build from the repository root:  docker build -f deploy/Dockerfile -t recievr .
# Builds with the classic builder too (DOCKER_BUILDKIT=0), so hosts without BuildKit can use it: no RUN --mount.
# Behind a proxy with its own certificate, add: --build-arg EXTRA_CA="$(cat ca.pem)". It is used in the build
# stage only, deleted in the same step, and the build stage is never shipped, so it is not in the image.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG POSTGRES_IMAGE=postgres:16-bookworm

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY . .
ARG EXTRA_CA=""
# The lockfile decides every version; install scripts stay off except the two the repository allows.
RUN if [ -n "$EXTRA_CA" ]; then printf '%s\n' "$EXTRA_CA" > /tmp/extra_ca.pem; export NODE_EXTRA_CA_CERTS=/tmp/extra_ca.pem; fi; \
    ok=0; corepack enable && pnpm install --frozen-lockfile && pnpm build || ok=$?; \
    rm -f /tmp/extra_ca.pem; exit $ok

# The runtime is the official Postgres 16 image, for pg_dump and pg_restore that match the server exactly
# (backups), with Node copied in. No package manager runs here, so nothing is fetched at this stage.
FROM ${POSTGRES_IMAGE}
COPY --from=build /usr/local/bin/node /usr/local/bin/node
RUN useradd --system --create-home --uid 10001 recievr
WORKDIR /app
ENV NODE_ENV=production \
    RECIEVR_PG_BIN=/usr/lib/postgresql/16/bin
COPY --from=build --chown=recievr:recievr /app /app
USER recievr
EXPOSE 8787 8788 8789 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
CMD ["api"]
