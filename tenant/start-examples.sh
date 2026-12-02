#!/bin/sh
# Deploys the example Apps baked into /opt/examples into this tenant. Runs as the engine's user.
set -e
[ -d /opt/examples/apps ] || exit 0
for i in $(seq 300); do curl -sf -o /dev/null "http://127.0.0.1:${SYNTHIGY_SERVER_PORT}/health" && break; sleep 1; done

# a client of its own: the pack's deployments belong to the image, not to a person's password
mkdir -p /data/home/examples
secret=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
synthigy iam add-client examples --id examples-deployer --type confidential --api Synthigy \
  --grant client_credentials --role SUPERUSER --trusted --secret "$secret" --local >/dev/null 2>&1 || true

# the image is read-only and the CLI wants a project, so the pack lives on the volume
# staged again when the image carries another version of the examples, so an upgraded image upgrades them
P=/data/home/examples/pack
V=$(cat /opt/examples/VERSION 2>/dev/null || echo 1.0.0)
if [ "$(cat "$P/apps/.staged" 2>/dev/null)" != "$V" ]; then
  rm -rf "$P" && mkdir -p "$P/.synthigy"
  cp -r /opt/examples/apps /opt/examples/img "$P/"
  echo "$V" > "$P/apps/.staged"
fi
printf 'SYNTHIGY_ENDPOINT=http://127.0.0.1:%s\nSYNTHIGY_CLIENT_ID=examples-deployer\nSYNTHIGY_CLIENT_SECRET=%s\n' \
  "${SYNTHIGY_SERVER_PORT}" "$secret" > "$P/.synthigy/.env"
chmod 600 "$P/.synthigy/.env"

# /tmp is a 64 MB tmpfs in an App: pack unpacks the archive there
export TMPDIR=/data/tmp
cd "$P"
# deploy every boot: the same version and image only re-activates the App, and a failed one gets another try
# the landing page answers on landing.<this tenant's host>; every example links back to it
landing=""
[ -n "$SYNTHIGY_APP_URL" ] && landing=$(printf '%s' "$SYNTHIGY_APP_URL" | sed 's#://#://landing.#; s#/*$#/#')
for m in apps/*.app.json; do
  name=$(basename "$m" .app.json)
  echo "examples: deploying $name"
  # the App's own client has to exist on this engine before the deploy can put it in the App
  cid=$(sed -n 's/.*"clientId": *"\([^"]*\)".*/\1/p' "$m")
  # an example deploys its own model and seeds its own rows at cold start, so it holds ROOT here:
  # the tenant owns this engine and everything an example fabricates is inside it. The landing
  # page reads nothing.
  role=SUPERUSER; [ "$name" = landing ] && role="App Program"
  [ -n "$cid" ] && synthigy --env "$P/.synthigy/.env" iam add-client "$name" --id "$cid" \
    --type confidential --api Synthigy --role "$role" --trusted >/dev/null 2>&1
  # a variable needs the client in its App: before the deploy it lands from the second boot on,
  # after it on the first (the App then has it at its next start)
  setvar() {
    [ -n "$landing" ] && [ -n "$cid" ] && [ "$name" != landing ] &&
      synthigy --env "$P/.synthigy/.env" app var set "$cid" "EXAMPLES_URL=$landing" >/dev/null 2>&1
  }
  setvar || true
  SYNTHIGY_NO_UPDATE_CHECK=1 synthigy --env "$P/.synthigy/.env" app deploy "$name" --version "$V" \
    || echo "examples: $name did not deploy" >&2
  setvar || true
done
