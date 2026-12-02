#!/bin/sh
# Builds a tenant image (a Synthigy engine that runs Apps of its own) with examples baked in, from released artifacts.
set -e
cd "$(dirname "$0")"
V=${SYNTHIGY_VERSION:-$(synthigy version | awk '{print $3}')}
[ -n "$ENGINE_JAR" ] || synthigy pull --bundle sqlite --version "$V" >/dev/null
cp "${PORTAL_BIN:-$(command -v synthigy)}" synthigy
cp "${ENGINE_JAR:-$HOME/.synthigy/modules/synthigy-sqlite-$V.jar}" engine.jar
# the examples' version: a new one is what makes running tenants redeploy them (start-examples.sh)
EV=${EXAMPLES_VERSION:-$(git -C .. describe --tags --always --dirty)}
rm -rf pack && mkdir -p pack/apps pack/img && echo "$EV" > pack/VERSION
for a in $(printf '%s' "${EXAMPLES:-movies-js,chat,project-management,music-py,landing}" | tr ',' ' '); do
  (cd .. && SYNTHIGY_NO_UPDATE_CHECK=1 synthigy app pack "$a" --version "$EV" >/dev/null)
  cp "../dist/$a-$EV.tar" "pack/img/$a.tar"
  sed -e 's#"rootDir": *"[^"]*"#"rootDir": "img"#' -e "s#\"image\": *\"[^\"]*\"#\"image\": \"$a.tar\"#" \
    -e '/"buildCommand"/d' "../apps/$a.app.json" > "pack/apps/$a.app.json"
done
[ -f seed.tar ] || tar -cf seed.tar -T /dev/null
podman build -t "${TAG:-synthigy-tenant:$V}" .
