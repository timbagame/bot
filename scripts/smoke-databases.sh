#!/usr/bin/env bash
# Checks that the bot keeps its databases through a crash and stops the way the Quadlet needs. It
# runs the image with the Quadlet's own database mount and stop settings, and replaces a dead
# container the way Quadlet does: the old one is deleted.
# Usage: scripts/smoke-databases.sh <image>
set -euo pipefail

image=${1:?usage: scripts/smoke-databases.sh <image>}
quadlet=$(cd "$(dirname "$0")/.." && pwd)/deploy/quadlet/timba-bot.container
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
// The bot waits for payments in progress, which can take longer than Podman's default 10 seconds.
if (process.argv[2] === "slow-stop") process.once("SIGTERM", () => setTimeout(() => process.exit(0), 12_000));
console.log("PROBE ready");
// The interval keeps the databases referenced: Bun closes and checkpoints one it can collect.
setInterval(() => open.length, 1000);
TS

# setting <section> <key>: Quadlet ignores a key in the wrong section, so this does too.
setting() {
  awk -v section="[$1]" -v key="$2=" '
    /^\[/ { inside = $0 == section }
    inside && index($0, key) == 1 { print substr($0, length(key) + 1) }' "$quadlet"
}

mkdir -p "$work/timba/bot"
flags=()
while IFS=: read -r source target; do
  mkdir -p "$work$source"
  flags+=(--volume "$work$source:$target:Z")
done < <(setting Container Volume | sed -nE 's/^%h(.*\/data):(\/app[^:]*):Z$/\1:\2/p')
flags+=(--env "$(setting Container Environment | grep '^BOT_DB_DIR=')")
flags+=(--init="$(setting Container RunInit)" --stop-timeout "$(setting Container StopTimeout)")

# start [probe argument]: replaces the container and prints the rows each database had.
start() {
  podman run --detach --replace --rm --name "$name" --network none "${flags[@]}" \
    --env SOLANA_NETWORK=http://127.0.0.1:9 --volume "$work/probe.ts:/app/probe.ts:ro,Z" \
    --entrypoint bun "$image" /app/probe.ts "$@" >/dev/null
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

# stop_bot: stops the container the way the Quadlet does. Prints its exit code and the seconds.
stop_bot() {
  local began=$SECONDS code
  podman wait "$name" >"$work/code" &
  sleep 1
  podman rm --volumes --force --ignore "$name" >/dev/null
  wait $!
  code=$(<"$work/code")
  echo "$code $((SECONDS - began))"
}

failures=0
# check <what> <condition...>
check() {
  local what=$1
  shift
  if "$@"; then
    echo "ok: $what"
  else
    echo "FAIL: $what"
    failures=$((failures + 1))
  fi
}

# has_rows <rows> <probe output>: each of the 6 databases had that many rows.
has_rows() {
  local wrong
  wrong=$(awk -v want="$1" '$2 != want {print "    " $1 " has " $2 " row(s), want " want}' <<<"$2")
  [[ $(wc -l <<<"$2") -eq 6 && -z $wrong ]] || { echo "${wrong:-    want 6 databases, got: $2}"; return 1; }
}

start >/dev/null
podman kill --signal KILL "$name" >/dev/null
podman wait --condition removing "$name" >/dev/null 2>&1 || true
check "committed rows survive SIGKILL" has_rows 1 "$(start)"

read -r code seconds < <(stop_bot)
check "a stop that the bot does not handle yet ends at once (exit $code after ${seconds}s)" \
  test "$code" -eq 143 -a "$seconds" -lt 8

check "committed rows survive that stop" has_rows 2 "$(start slow-stop)"
read -r code seconds < <(stop_bot)
check "Podman lets a slow stop finish (exit $code after ${seconds}s)" test "$code" -eq 0
check "the Quadlet waits longer than Podman" test "$(setting Service TimeoutStopSec)" -gt "$(setting Container StopTimeout)"

if [[ $failures -ne 0 ]]; then
  echo "$failures database smoke check(s) failed"
  exit 1
fi
