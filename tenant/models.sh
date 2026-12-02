#!/bin/sh
# Deploys the models of the examples that do not deploy their own (chat, project-management, music-py) into a running tenant.
# SYNTHIGY_ENDPOINT, SYNTHIGY_CLIENT_ID and SYNTHIGY_CLIENT_SECRET name a client with SUPERUSER, --trusted on the tenant (examples-deployer, secret in /data/home/examples/pack/.synthigy/.env there).
set -e
cd "$(dirname "$0")/.."
: "${SYNTHIGY_ENDPOINT:?}" "${SYNTHIGY_CLIENT_SECRET:?}"
export SYNTHIGY_CLIENT_ID=${SYNTHIGY_CLIENT_ID:-examples-deployer}
for a in $(printf '%s' "${EXAMPLES:-chat,project-management,music-py}" | tr ',' ' '); do
  case $a in
    chat) (cd chat/clj && bb setup.clj) ;;
    project-management) (cd project-management/go && GOWORK=off go run ./setup) ;;
    music-py) (cd music/py \
      && { [ -x .venv/bin/python ] || { python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt; }; } \
      && .venv/bin/python -c 'import os, synthigy; e = os.environ
print(synthigy.connect(e["SYNTHIGY_ENDPOINT"], client_id=e["SYNTHIGY_CLIENT_ID"], client_secret=e["SYNTHIGY_CLIENT_SECRET"])
      .deploy(open("../../datasets/music/Music Demo@0.1.3.json").read()))' \
      && .venv/bin/python seed.py) ;;
  esac
done
