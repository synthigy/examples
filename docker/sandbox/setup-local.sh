#!/usr/bin/env bash
# The local control engine for the sandbox, from nothing: its own instance in
# control/ (port 7895), an admin, the Sandbox dataset, two roles, a provider
# and the two OAuth clients. Writes their secrets to .env here (gitignored).
#
#   ./setup-local.sh
set -euo pipefail
cd "$(dirname "$0")"
ENDPOINT=http://localhost:7895

curl -sf -o /dev/null --max-time 2 "$ENDPOINT/oauth/jwks" || ( cd control && synthigy up --bundle sqlite >/dev/null )
until curl -sf -o /dev/null --max-time 2 "$ENDPOINT/oauth/jwks"; do sleep 2; done
echo "control engine on $ENDPOINT"

secret() { node -e "console.log(require('crypto').randomBytes(18).toString('hex'))"; }
client() { # <name> <id> <secret> <role>
  ( cd control && synthigy iam add-client "$1" --id "$2" --type confidential --secret "$3" \
      --grant client_credentials --role "$4" --api Synthigy --local >/dev/null )
  echo "client $2 ($4)"
}

( cd control && synthigy exec -- java "@.synthigy/launch.args" clojure.main -m synthigy.ops \
    superuser add admin admin >/dev/null 2>&1 ) && echo "admin / admin"

# A SUPERUSER client for the setup (see the note at the end).
[ -f .setup.env ] || echo "SETUP_SECRET=$(secret)" > .setup.env
client "Sandbox setup (temporary)" sandbox-setup "$(sed -n 's/SETUP_SECRET=//p' .setup.env)" SUPERUSER
SYNTHIGY_ENDPOINT=$ENDPOINT node setup-local.mjs

AGENT_SECRET=$(secret); TEST_SECRET=$(secret)
client "Sandbox agent (local-1)" sandbox-agent-local "$AGENT_SECRET" "Sandbox Agent"
client "Sandbox test backend"    sandbox-test-backend "$TEST_SECRET" "Sandbox Client"
cat > .env <<EOF
# written by setup-local.sh
SYNTHIGY_ENDPOINT=http://host.docker.internal:7895
AGENT_CLIENT_ID=sandbox-agent-local
AGENT_CLIENT_SECRET=$AGENT_SECRET
TEST_CLIENT_ID=sandbox-test-backend
TEST_CLIENT_SECRET=$TEST_SECRET
EOF

# sandbox-setup stays: the rows it created point at its service user, so
# remove-client is refused. Local only; on a server the setup runs as admin.
echo "done: docker compose up -d --build, then node test-client.mjs"
