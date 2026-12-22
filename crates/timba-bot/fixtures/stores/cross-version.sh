#!/usr/bin/env bash
# Lets the TypeScript and the Rust stores change the same files in turns, and compares every
# answer and the final rows with a run of only the TypeScript stores.
#
#   crates/timba-bot/fixtures/stores/cross-version.sh <empty directory> [traces per store]
#
# BUN and CARGO can name wrappers, for example scripts that run a container.
set -euo pipefail
directory=${1:?an empty directory}
count=${2:-20}
cd "$(git rev-parse --show-toplevel)"
generate=crates/timba-bot/fixtures/stores/generate.ts
test=store::testing::cross_version_turn

${BUN:-bun} "$generate" "$directory" "$count"
for file in "$directory"/*.json; do
  # Longer than every trace: the last turns only compare the rows.
  for turn in $(seq 0 9); do
    if ((turn % 2)); then
      TRACE_FILE=$(realpath "$file") TRACE_DIRECTORY=$(realpath "$directory")/files TRACE_TURN=$turn \
        ${CARGO:-cargo} test -q -p timba-bot --lib "$test" -- --ignored --exact >"$directory/log" 2>&1 ||
        { tail -n 30 "$directory/log" && exit 1; }
    else
      ${BUN:-bun} "$generate" play "$file" "$directory/files" "$turn"
    fi
  done
  echo "$(basename "$file" .json): both versions agree"
done
