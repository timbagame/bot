#!/usr/bin/env bash
# Smoke-test a built image of the bot: the program runs, the health probe and the operator commands
# work the way `podman exec` and the Quadlet call them, and the image has no shell. With the
# database mount and the stop settings of the Quadlet, a bot keeps its rows through a crash.
# Usage: scripts/smoke-image.sh <image>
set -euo pipefail

image=${1:?usage: scripts/smoke-image.sh <image>}
failures=0

# expect <exit code> <output substring> <command...>
expect() {
  local want=$1 needle=$2 output status
  shift 2
  set +e
  output=$(podman run --rm --env SOLANA_NETWORK=http://127.0.0.1:9 "$image" "$@" 2>&1)
  status=$?
  set -e
  if [[ $status -ne $want || $output != *"$needle"* ]]; then
    echo "FAIL: $* -> exit $status (want $want, output containing '$needle')"
    printf '    %s\n' "$output"
    failures=$((failures + 1))
  else
    echo "ok: $*"
  fi
}

expect 0 "timba-bot" timba-bot --version
expect 1 "TELEGRAM_TOKEN is required" timba-bot serve
expect 2 "Usage: timba-bot resolve-pending-game-creation" timba-bot resolve-pending-game-creation
# No server is listening, so the probe must fail quickly instead of exec failing (127).
expect 1 "" timba-bot healthcheck
# Distroless: there is no shell to exec into.
expect 127 "" sh -c true

# check <what> <command...>
check() {
  local what=$1
  shift
  if "$@"; then
    echo "ok: $what"
  else
    echo "FAIL: $what"
    podman logs "$bot" 2>&1 | tail -20 | sed 's/^/    /' || true
    failures=$((failures + 1))
  fi
}

bot=timba-bot-smoke-$$
work=$(mktemp -d)
cleanup() {
  podman rm --force --time 1 "$bot" >/dev/null 2>&1 || true
  kill "${telegram:-}" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
# A small Telegram server, where one person writes one message.
cat > "$work/telegram.py" <<'PYTHON'
import http.server, json, sys, time

ANA = {"id": 42, "is_bot": False, "first_name": "Ana", "username": "ana"}
MESSAGE = {"message_id": 1, "date": int(time.time()), "chat": {"id": 42, "type": "private"}, "from": ANA, "text": "hi"}
waiting = [{"update_id": 1, "message": MESSAGE}]

class Telegram(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        request = self.rfile.read(int(self.headers.get("content-length", 0)))
        method = self.path.rsplit("/", 1)[-1]
        result = {"getMe": {"id": 99, "is_bot": True, "first_name": "T", "username": "t_bot"}}
        if method == "getUpdates":
            if json.loads(request or b"{}").get("offset", 0) > 1:
                waiting.clear()
            result[method] = list(waiting)
            time.sleep(0.2)
        body = json.dumps({"ok": True, "result": result.get(method, True)}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass  # The bot stops without waiting for this answer.

    def log_message(self, *_):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Telegram)
with open(sys.argv[1], "w") as port:
    port.write(str(server.server_port))
server.serve_forever()
PYTHON
python3 "$work/telegram.py" "$work/port" &
telegram=$!
for _ in $(seq 50); do [[ -s $work/port ]] && break; sleep 0.1; done

# setting <section> <key>: Quadlet ignores a key in the wrong section, so this does too.
setting() {
  awk -v section="[$1]" -v key="$2=" '
    /^\[/ { inside = $0 == section }
    inside && index($0, key) == 1 { print substr($0, length(key) + 1) }' \
    "$(dirname "$0")/../deploy/quadlet/timba-bot.container"
}
mkdir "$work/data"
volume=$(setting Container Volume | sed -nE 's/^%h.*\/data:(\/app[^:]*):Z$/\1/p')
# A public test phrase, which holds nothing.
phrase="$(printf 'abandon %.0s' {1..11})about"
# start: replaces the container, the way Quadlet does after a crash. It uses the host network,
# because the server listens on the loopback address only.
start() {
  podman run --detach --replace --name "$bot" --network host \
    --volume "$work/data:$volume:Z" --env "$(setting Container Environment | grep '^BOT_DB_DIR=')" \
    --init="$(setting Container RunInit)" --stop-timeout "$(setting Container StopTimeout)" \
    --env TELEGRAM_TOKEN=1:smoke --env TELEGRAM_API_ROOT="http://127.0.0.1:$(<"$work/port")" \
    --env BOT_INTERNAL_PORT="${SMOKE_PORT:-3902}" --env SOLANA_NETWORK=http://127.0.0.1:9 \
    --env HTTPS_PROXY=http://127.0.0.1:9 --env MNEMONIC="$phrase" "$image" >/dev/null
}
healthy() {
  for _ in $(seq 100); do
    if podman exec "$bot" timba-bot healthcheck >/dev/null 2>&1; then return; fi
    sleep 0.2
  done
  return 1
}
# The person who wrote is in the database.
knows_ana() {
  for _ in $(seq 50); do
    if [[ $(python3 - "$work/data/games.sqlite" 2>/dev/null <<'PYTHON'
import sqlite3, sys
database = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
print(*database.execute("SELECT normalized_username FROM username_mappings").fetchone())
PYTHON
    ) == ana ]]; then return; fi
    sleep 0.2
  done
  return 1
}
# No database is in the container, where the next start would lose it.
only_in_the_mount() {
  local changed
  changed=$(podman diff "$bot") || return
  [[ -s $work/data/transaction-history.sqlite ]] && ! grep -F .sqlite <<< "$changed"
}
# stops <exit codes> <seconds>: a stop ends with one of these codes, in less than that time.
stops() {
  local began=$SECONDS code
  podman stop "$bot" >/dev/null 2>&1
  code=$(podman wait "$bot")
  [[ $code =~ ^($1)$ && $((SECONDS - began)) -lt $2 ]] || { echo "    exit $code after $((SECONDS - began))s"; return 1; }
}

start
check "a bot with the settings of the Quadlet is healthy" healthy
check "it saves who wrote" knows_ana
check "every database is in the mounted folder" only_in_the_mount
podman kill --signal KILL "$bot" >/dev/null
podman wait "$bot" >/dev/null
start
check "it starts again after a crash" healthy
check "the rows survive the crash" knows_ana
check "it stops cleanly" stops 0 8
start
# 143 when the bot does not handle the signal yet, so that it comes from the init process.
check "a stop during the start ends at once" stops "0|143" 8

if [[ $failures -ne 0 ]]; then
  echo "$failures image smoke check(s) failed"
  exit 1
fi
