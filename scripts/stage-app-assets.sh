#!/bin/sh
# Copies what a port reads from outside its own directory into its build
# context, so `synthigy app pack` can put it in the image. Every port resolves
# these as ../.. of its directory (shared/, <domain>/tour.json, xsql/, brand/,
# and ../../../datasets/<domain> for the seed); a Docker build only sees the
# port's directory, hence the copy.
#
#   stage-app-assets.sh <port-dir> [stage-dir] [--datasets]
#
#   port-dir   the port, e.g. movies/js (the manifest's rootDir, usually ".")
#   stage-dir  where the copies go, relative to port-dir; default .appstage.
#              The Dockerfiles COPY .appstage/* to /; project-management/go
#              stages into assets/ instead, which assets.go embeds.
#   --datasets also copy datasets/<domain>/ (movies and project-management
#              seed from it)
#
# Leaves <stage-dir>/{shared, tour.json, xsql, brand, datasets/<domain>},
# each only when the source exists. The stage dir is emptied first, so a run
# never ships stale files. Runs with sh -c from the manifest (Git Bash on
# Windows).
set -eu

usage() { echo "usage: $0 <port-dir> [stage-dir] [--datasets]" >&2; exit 2; }

port="" stage="" datasets=""
for arg in "$@"; do
  case "$arg" in
    --datasets) datasets=1 ;;
    -*) usage ;;
    *) if [ -z "$port" ]; then port=$arg
       elif [ -z "$stage" ]; then stage=$arg
       else usage; fi ;;
  esac
done
[ -n "$port" ] || usage
stage=${stage:-.appstage}

root=$(cd "$(dirname "$0")/.." && pwd)
port=$(cd "$port" && pwd)
domain_dir=$(dirname "$port")
domain=$(basename "$domain_dir")

case "$port" in
  "$root"/*/*) ;;
  *) echo "$0: $port is not a port under $root (<domain>/<port>)" >&2; exit 1 ;;
esac

out="$port/$stage"
# Keep a committed placeholder (assets/.gitkeep) so go:embed still compiles.
if [ -d "$out" ]; then
  find "$out" -mindepth 1 -maxdepth 1 ! -name .gitkeep -exec rm -rf {} +
else
  mkdir -p "$out"
fi

cp -R "$root/shared" "$out/shared"
[ -f "$domain_dir/tour.json" ] && cp "$domain_dir/tour.json" "$out/tour.json"
[ -d "$domain_dir/xsql" ]      && cp -R "$domain_dir/xsql" "$out/xsql"
[ -d "$domain_dir/brand" ]     && cp -R "$domain_dir/brand" "$out/brand"
if [ -n "$datasets" ]; then
  [ -d "$root/datasets/$domain" ] || { echo "$0: no datasets/$domain" >&2; exit 1; }
  mkdir -p "$out/datasets"
  cp -R "$root/datasets/$domain" "$out/datasets/$domain"
fi

echo "staged $domain into ${out#"$root"/}:" $(ls -A "$out")
