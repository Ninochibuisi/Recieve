#!/bin/sh
# Chooses the process from the first argument. See deploy/Dockerfile.
set -eu
cd /app/services/recievr-api
role="${1:-api}"
[ "$#" -gt 0 ] && shift
case "$role" in
  api) exec node --import tsx src/main.ts ;;
  gateway) exec node --import tsx src/gateway-main.ts ;;
  cli) exec node --import tsx src/cli.ts "$@" ;;
  *) echo "unknown role: $role (api, gateway or cli)" >&2; exit 2 ;;
esac
