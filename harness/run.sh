#!/bin/sh
# Usage: run.sh <base|head> <run-name>
# One sealed container (--network none) per run; fresh data folder each time.
set -eu
ROOT=/mnt/data/agent-cache/bot-user-check
SIDE=$1
NAME=$2
OUT=$ROOT/runs/$NAME
rm -rf "$OUT"
mkdir -p "$OUT/out" "$OUT/data"
nice -n 10 podman run --rm --name "bot-user-check-$NAME" \
  --network none --memory 2g --memory-swap 2g --cpus 2 --timeout ${CONTAINER_TIMEOUT:-1200} \
  -v "$ROOT/$SIDE:/app:ro,Z" \
  -v "$ROOT/harness:/harness:ro,z" \
  -v "$OUT/out:/out:Z" \
  -v "$OUT/data:/data:Z" \
  -e RUN_LIMIT_S="${RUN_LIMIT_S:-900}" -e QUIET_MS="${QUIET_MS:-2500}" -e SCRIPT_PART="${SCRIPT_PART:-}" \
  docker.io/oven/bun:1.4.5 sh /harness/inside.sh
