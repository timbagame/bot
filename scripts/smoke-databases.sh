#!/usr/bin/env bash
# Checks that the Quadlet keeps every bot database through a crash: it runs the image with the
# Quadlet's own mounts, commits a row to each database, kills the container, and starts it again
# the way Quadlet does (the old container is deleted). Also checks scripts/move-databases.sh.
# Usage: scripts/smoke-databases.sh <image>
set -euo pipefail

image=${1:?usage: scripts/smoke-databases.sh <image>}
repo=$(cd "$(dirname "$0")/.." && pwd)
quadlet=$repo/deploy/quadlet/timba-bot.container
name=bot-databases-smoke-$$
work=$(mktemp -d)
trap 'podman rm --force --time 0 "$name" >/dev/null 2>&1 || true; podman unshare rm -rf "$work"' EXIT

cat >"$work/probe.ts" <<'TS'
import { ChatDatabase } from "/app/src/utils/chat-database.ts";
import { FaucetDatabase } from "/app/src/utils/faucet-database.ts";
import { GameDatabase } from "/app/src/utils/game-database.ts";
import { HoldMarksDatabase } from "/app/src/utils/hold-marks-database.ts";
import { TokenDatabase } from "/app/src/utils/token-database.ts";
import { TransactionHistory } from "/app/src/utils/transaction-history.ts";

const stores = { ChatDatabase, FaucetDatabase, GameDatabase, HoldMarksDatabase, TokenDatabase, TransactionHistory };
const open = Object.entries(stores).map(([name, store]) => [name, (store.getInstance() as any).db] as const);
for (const [name, db] of open) {
  db.run("CREATE TABLE IF NOT EXISTS crash_probe (n INTEGER)");
  console.log(`PROBE ${name} ${db.query("SELECT count(*) AS n FROM crash_probe").get().n}`);
  db.run("INSERT INTO crash_probe VALUES (1)");
}
console.log("PROBE ready");
process.once("SIGTERM", () => process.exit(0));
// The interval keeps the databases referenced: Bun closes and checkpoints one it can collect.
setInterval(() => open.length, 1000);
TS

# The Quadlet's database mounts and location, with %h pointing at a throwaway home.
new_mounts() {
  sed -nE 's/^Volume=%h(.*(\.sqlite|\/data)):(\/app[^:]*):Z$/\1:\3/p' "$quadlet" | while IFS=: read -r source target; do
    if [[ $source == *.sqlite ]]; then touch "$1$source"; else mkdir -p "$1$source"; fi
    printf '%s\n' --volume "$1$source:$target:Z"
  done
  sed -nE 's/^Environment=(BOT_DB_DIR=.*)$/--env\n\1/p' "$quadlet"
}

# The mounts the Quadlet had before it mounted one directory.
old_mounts() {
  local file
  for file in chat-settings games faucets tokens transaction-history; do
    touch "$1/timba/bot/$file.sqlite"
    printf '%s\n' --volume "$1/timba/bot/$file.sqlite:/app/$file.sqlite:Z"
  done
}

# start <home> <old|new>: replaces the container and prints the rows each database had.
start() {
  local -a mounts
  mapfile -t mounts < <("$2_mounts" "$1")
  podman run --detach --replace --rm --name "$name" --network none "${mounts[@]}" \
    --env SOLANA_NETWORK=http://127.0.0.1:9 --volume "$work/probe.ts:/app/probe.ts:ro,Z" \
    --entrypoint bun "$image" /app/probe.ts >/dev/null
  for _ in {1..50}; do
    if podman logs "$name" 2>&1 | grep -q 'PROBE ready'; then
      podman logs "$name" 2>&1 | sed -nE 's/.*PROBE ([A-Za-z]+) ([0-9]+)$/\1 \2/p'
      return
    fi
    sleep 0.2
  done
  podman logs "$name" >&2 || true
  echo "The probe did not start" >&2
  return 1
}

kill_container() {
  podman kill --signal KILL "$name" >/dev/null
  podman wait --condition removing "$name" >/dev/null 2>&1 || true
}

failures=0
# expect_rows <what> <rows> <probe output>
expect_rows() {
  local lost
  lost=$(awk -v want="$2" '$2 != want {print $1 " has " $2}' <<<"$3")
  if [[ $(wc -l <<<"$3") -ne 6 || -n $lost ]]; then
    printf 'FAIL: %s: want %s row(s) in each of 6 databases\n%s\n' "$1" "$2" "$lost"
    failures=$((failures + 1))
  else
    echo "ok: $1"
  fi
}

home=$work/crash
mkdir -p "$home/timba/bot"
start "$home" new >/dev/null
kill_container
expect_rows "committed rows survive SIGKILL" 1 "$(start "$home" new)"

# move <home> <stop command...>: runs scripts/move-databases.sh against a throwaway host whose
# systemctl stops the container with the given command. The test starts the bot again itself.
move() {
  local home=$1
  shift
  mkdir -p "$home/bin" "$home/units"
  [[ -e $home/units/timba-bot.container ]] || echo old >"$home/units/timba-bot.container"
  cat >"$home/bin/systemctl" <<SH
#!/bin/sh
echo "\$*" >>"$home/systemctl.log"
[ "\$2" != stop ] || $* >/dev/null
SH
  chmod +x "$home/bin/systemctl"
  PATH="$home/bin:$PATH" TIMBA_BOT_DIR=$home/timba/bot TIMBA_QUADLET_DIR=$home/units \
    TIMBA_BOT_CONTAINER=$name "$repo/scripts/move-databases.sh" "$quadlet" 2>&1
}

# expect <what> <command...>: the command must succeed.
expect() {
  local what=$1
  shift
  if "$@"; then
    echo "ok: $what"
  else
    echo "FAIL: $what"
    failures=$((failures + 1))
  fi
}

# refuses <what> <message> <home> <stop command...>
refuses() {
  local what=$1 message=$2 output
  shift 2
  if output=$(move "$@") || [[ $output != *"$message"* ]]; then
    printf 'FAIL: %s: want a refusal with "%s"\n%s\n' "$what" "$message" "$output"
    failures=$((failures + 1))
  else
    echo "ok: $what"
  fi
}

home=$work/move
mkdir -p "$home/timba/bot"
start "$home" old >/dev/null
echo stale >"$home/timba/bot/games.sqlite-wal"
refuses "a -wal file on the host stops the move" "is not empty" "$home" "podman stop $name"
expect "a refused move leaves the bot running" podman exec "$name" bun -e 0
rm "$home/timba/bot/games.sqlite-wal"
move "$home" "podman stop --time 10 $name"
expect "the move installs the Quadlet" cmp -s "$quadlet" "$home/units/timba-bot.container"
expect "the move starts the bot last" test "$(tail -1 "$home/systemctl.log")" = "--user start timba-bot.service"
expect "no database stays at the old path" test -z "$(find "$home/timba/bot" -maxdepth 1 -name '*.sqlite*')"
expect_rows "the move keeps every row, including hold marks" 1 "$(start "$home" new)"
refuses "a second move changes nothing" "already moved" "$home" "podman stop $name"

home=$work/killed
mkdir -p "$home/timba/bot"
start "$home" old >/dev/null
refuses "a killed bot stops the move" "do not match" "$home" "podman kill --signal KILL $name"
expect "a failed move does not start the bot" test "$(tail -1 "$home/systemctl.log")" = "--user stop timba-bot.service"
mv "$home"/timba/bot/backups/databases-*/*.sqlite "$home/timba/bot/data/"
expect_rows "the saved copy has every row" 1 "$(start "$home" new)"

if [[ $failures -ne 0 ]]; then
  echo "$failures database smoke check(s) failed"
  exit 1
fi
