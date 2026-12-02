#!/bin/sh
# Runs as the container's root: delegate a cgroup, load the egress filter, start the Apps user's Podman, then drop to the engine's user.
set -e
cd /sys/fs/cgroup
mkdir -p init apps/podman
for p in $(cat cgroup.procs); do echo "$p" > init/cgroup.procs 2>/dev/null || true; done
echo "+memory +pids +cpu" > cgroup.subtree_control
echo "+memory +pids +cpu" > apps/cgroup.subtree_control
chown -R synthigy-apps:synthigy-apps apps
cd /

mkdir -p /data
[ -e /data/.seeded ] || { [ -f /seed.tar ] && tar -xf /seed.tar -C /data --numeric-owner && touch /data/.seeded; }
chown 0:0 /data && chmod 0755 /data
mkdir -p /data/home /data/cache /data/podman /data/tmp /data/apps-volumes/wanted /tmp/apps /tmp/run-apps /tmp/cfg-apps
chmod 1777 /data/tmp
chown synthigy:synthigy /data/home /data/cache /data/apps-volumes/wanted
chown synthigy-apps:synthigy-apps /data/podman /tmp/run-apps /tmp/cfg-apps
chown synthigy-apps:synthigy-apps /tmp/apps && chmod 0750 /tmp/apps

export SYNTHIGY_IAM_ROOT_URL="${SYNTHIGY_IAM_ROOT_URL:-$SYNTHIGY_APP_URL}"
synthigy __apps-egress-refresh
# The outer proxy's connections arrive from the tenant's own address, and no inner App reaches a local
# address at all (the egress filter), so a peer on one of them is only ever the outer proxy.
SYNTHIGY_PROXY_TRUST="$(ip -o addr show scope global | awk '{split($4, a, "/"); printf "%s%s", sep, a[1]; sep=","}')"
export SYNTHIGY_PROXY_TRUST

(echo $(sh -c 'echo $PPID') > /sys/fs/cgroup/apps/podman/cgroup.procs
 while :; do
   rm -f /tmp/apps/podman.sock
   setpriv --reuid synthigy-apps --regid synthigy-apps --init-groups \
     env HOME=/home/synthigy-apps XDG_RUNTIME_DIR=/tmp/run-apps XDG_CONFIG_HOME=/tmp/cfg-apps TMPDIR=/data/tmp \
     podman system service --time 0 unix:///tmp/apps/podman.sock &
   for i in $(seq 100); do [ -S /tmp/apps/podman.sock ] && break; sleep 0.2; done
   chmod 0660 /tmp/apps/podman.sock
   wait $!
   sleep 1
 done) &
for i in $(seq 100); do [ "$(stat -c %a /tmp/apps/podman.sock 2>/dev/null)" = 660 ] && break; sleep 0.2; done

(while :; do synthigy __apps-volumes-apply >/dev/null 2>&1 || true; sleep 2; done) &

# The tenant's named superuser, from the App's variables: superuser.set, never initialize (a superuser already there makes initialize skip).
if [ -n "$TENANT_ADMIN_USER" ] && [ -n "$TENANT_ADMIN_PASSWORD" ]; then
  (for i in $(seq 300); do
     curl -sf -o /dev/null "http://127.0.0.1:${SYNTHIGY_SERVER_PORT}/health" && break; sleep 1
   done
   rpc="http://127.0.0.1:${SYNTHIGY_PORTAL_PORT:-7888}/rpc"
   esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
   # a password changed in the console outlives the next boot: only a name the tenant does not have is created
   if curl -sf -X POST "$rpc/superuser.list" -H 'Content-Type: application/json' -d '{}' \
        | grep -q "\"$(esc "$TENANT_ADMIN_USER")\""; then
     echo "start.sh: superuser $TENANT_ADMIN_USER exists, left as it is" >&2
   else
     curl -sf -X POST "$rpc/superuser.set" -H 'Content-Type: application/json' \
       -d "{\"username\":\"$(esc "$TENANT_ADMIN_USER")\",\"password\":\"$(esc "$TENANT_ADMIN_PASSWORD")\"}" >/dev/null \
       || echo "start.sh: the first superuser was not created" >&2
   fi) &
fi

# The example Apps the image was built with, once per tenant.
( setpriv --reuid synthigy --regid synthigy --init-groups env HOME=/data/home \
    sh /usr/local/bin/synthigy-examples 2>&1 || true ) &

# /data outlives the container, the process namespace does not: a pid file from the last run can name any process now.
rm -f /data/home/portal.pid /data/home/server.pid
exec setpriv --reuid synthigy --regid synthigy --init-groups synthigy up --join
