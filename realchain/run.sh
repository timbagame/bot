#!/bin/sh
# Usage: realchain/run.sh <checkout> <run-name>
# <checkout> is a bot checkout. Its node_modules folder may be empty: NODE_MODULES
# (default: <checkout>/node_modules) is mounted over it.
# One sealed container (--network none) per run, with a fresh chain and data folder.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
CHECKOUT=$(cd "$1" && pwd)
NAME=$2
RUNS=${RUNS:-$HOME/.cache/agent-cache/bot-realchain/runs}
AGAVE=${AGAVE:?set AGAVE to an extracted Agave v4.4.1 solana-release folder}
NODE_MODULES=${NODE_MODULES:-$CHECKOUT/node_modules}
OUT=$RUNS/$NAME
rm -rf "$OUT"
mkdir -p "$OUT/out" "$OUT/data" "$CHECKOUT/node_modules"
# seccomp=unconfined: Agave needs io_uring, which the default profile blocks.
# --http-proxy=false: do not copy the host's proxy variables into the container,
# or Bun sends the faked HTTPS hosts to a proxy that does not exist there.
nice -n 10 podman run --rm --name "bot-realchain-$NAME" \
  --network none --security-opt seccomp=unconfined --http-proxy=false \
  --memory 4g --memory-swap 4g --cpus 3 --timeout ${CONTAINER_TIMEOUT:-2400} \
  -v "$CHECKOUT:/app:ro" \
  -v "$NODE_MODULES:/app/node_modules:ro" \
  -v "$HERE:/h:ro" \
  -v "$AGAVE:/agave:ro" \
  -v "$OUT/out:/out" \
  -v "$OUT/data:/data" \
  -e RUN_LIMIT_S="${RUN_LIMIT_S:-1800}" -e QUIET_MS="${QUIET_MS:-2500}" -e HOLD_MS="${HOLD_MS:-400000}" \
  docker.io/oven/bun:1.4.5 sh /h/realchain/inside.sh
