#!/bin/sh
# Stage the files a demo BFF serves from OUTSIDE its own directory —
# examples/shared/ plus the domain's tour.json, xsql/*.xsql and brand/ — into
# <port>/<stage>/, so an app image can carry them. Inside the image the BFFs
# resolve those paths as ../.. of the app dir (WORKDIR /app), i.e. the
# filesystem root, so the Dockerfile COPYs the staged tree there; the ko-built
# Go port go:embeds it instead. Wired up by the buildCommand in apps/*.app.json.
#
# Usage: stage-app-assets.sh <port-dir> [stage-dir] [--datasets]
# Run from anywhere; <port-dir> is usually "." (the manifest's rootDir).
# --datasets also stages datasets/<domain>/ (ports whose server reads the seed
# dataset at boot: movies/js, project-management/go), skipping the derived
# multi-million-row MovieLens variants.
set -eu

port=$(CDPATH= cd -- "$1" && pwd)
stage_name=${2:-.appstage}
with_datasets=${3:-}
examples=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
domain=$(dirname -- "$port")
domain_name=$(basename -- "$domain")
stage="$port/$stage_name"

rm -rf "$stage/shared" "$stage/tour.json" "$stage/xsql" "$stage/brand" "$stage/datasets"
mkdir -p "$stage/xsql"
cp -r "$examples/shared" "$stage/shared"
cp "$domain/tour.json" "$stage/tour.json"
# .xsql only: the domain's xsql/ also holds pulled schema/IR snapshots that
# must not leave the machine they were pulled on.
cp "$domain"/xsql/*.xsql "$stage/xsql/"
if [ -d "$domain/brand" ]; then
  cp -r "$domain/brand" "$stage/brand"
fi
if [ "$with_datasets" = "--datasets" ]; then
  mkdir -p "$stage/datasets"
  tar -C "$examples/datasets" \
      --exclude='movies-25m' --exclude='movies-32m' --exclude='movies-10m' --exclude='movies-1m' \
      -cf - "$domain_name" | tar -C "$stage/datasets" -xf -
fi
