#!/bin/sh
# Builds the tenant image with the examples already deployed: runs a tenant, deploys each example's model, snapshots /data into seed.tar, rebuilds the image on it.
set -e
cd "$(dirname "$0")"
EXAMPLES=${EXAMPLES:-movies-js,chat,project-management,music-py,landing}
export EXAMPLES
BASE=${BASE_TAG:-synthigy-tenant:base} PORT=${SEED_PORT:-18082} NAME=tenant-seed VOL=tenant-seed-data
MAP="--uidmap 0:1:196608 --gidmap 0:1:196608"
rm -f seed.tar && TAG=$BASE ./build.sh
podman rm -f $NAME >/dev/null 2>&1 || true; podman volume rm -f $VOL >/dev/null 2>&1 || true
podman run -d --name $NAME $MAP --user 0 --cap-drop all \
  --cap-add CHOWN,DAC_OVERRIDE,FOWNER,FSETID,KILL,NET_BIND_SERVICE,SETFCAP,SETGID,SETPCAP,SETUID,SYS_CHROOT,NET_ADMIN \
  --security-opt label=disable --security-opt unmask='/proc/*' --device /dev/fuse --device /dev/net/tun --systemd always \
  --pids-limit 1024 -p 127.0.0.1:$PORT:8080 -v $VOL:/data -e SYNTHIGY_APP_URL=http://localhost:$PORT \
  -e TENANT_ADMIN_USER="${TENANT_ADMIN_USER:-admin}" -e TENANT_ADMIN_PASSWORD="${TENANT_ADMIN_PASSWORD:?the tenant's first superuser password}" "$BASE" >/dev/null
for i in $(seq 120); do curl -sf -o /dev/null http://127.0.0.1:$PORT/health && break; sleep 2; done
for i in $(seq 120); do podman exec $NAME test -s /data/home/examples/pack/.synthigy/.env && break; sleep 2; done
SYNTHIGY_ENDPOINT=http://127.0.0.1:$PORT SYNTHIGY_CLIENT_ID=examples-deployer
SYNTHIGY_CLIENT_SECRET=$(podman exec $NAME sed -n 's/^SYNTHIGY_CLIENT_SECRET=//p' /data/home/examples/pack/.synthigy/.env)
export SYNTHIGY_ENDPOINT SYNTHIGY_CLIENT_ID SYNTHIGY_CLIENT_SECRET
./models.sh
podman exec $NAME sh -c 'while grep -l "[s]ynthigy-examples" /proc/[0-9]*/cmdline 2>/dev/null | grep -q .; do sleep 2; done'
podman exec $NAME sh -c 'setpriv --reuid synthigy --regid synthigy --init-groups env HOME=/data/home sh /usr/local/bin/synthigy-examples'
podman kill --signal TERM $NAME >/dev/null
for i in $(seq 60); do [ "$(podman inspect $NAME --format '{{.State.Status}}')" = running ] || break; sleep 1; done
podman run --rm $MAP --entrypoint tar -v $VOL:/data "$BASE" --numeric-owner -C /data -cf - . > seed.tar
podman rm $NAME >/dev/null; podman volume rm $VOL >/dev/null
./build.sh
