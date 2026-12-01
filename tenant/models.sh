#!/bin/sh
# Deploys the models of the examples that do not deploy their own (chat, project-management) into a running tenant.
# SYNTHIGY_ENDPOINT, SYNTHIGY_CLIENT_ID and SYNTHIGY_CLIENT_SECRET name a client with SUPERUSER, --trusted on the tenant (examples-deployer, secret in /data/home/examples/pack/.synthigy/.env there).
set -e
cd "$(dirname "$0")/.."
: "${SYNTHIGY_ENDPOINT:?}" "${SYNTHIGY_CLIENT_SECRET:?}"
export SYNTHIGY_CLIENT_ID=${SYNTHIGY_CLIENT_ID:-examples-deployer}
for a in $(printf '%s' "${EXAMPLES:-chat,project-management}" | tr ',' ' '); do
  case $a in
    chat) (cd chat/clj && bb setup.clj) ;;
    project-management) (cd project-management/go && GOWORK=off go run ./setup) ;;
  esac
done
