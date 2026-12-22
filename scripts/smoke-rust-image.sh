#!/usr/bin/env bash
# Smoke-test a built image of the Rust bot: the program runs, the health probe and the operator
# commands work the way `podman exec` and the Quadlet call them, and the image has no shell.
# Usage: scripts/smoke-rust-image.sh <image>
set -euo pipefail

image=${1:?usage: scripts/smoke-rust-image.sh <image>}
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

# A small Telegram server, so that a whole bot starts, answers its probe and stops cleanly.
bot=timba-bot-smoke-$$
work=$(mktemp -d)
cleanup() {
  podman rm --force --time 1 "$bot" >/dev/null 2>&1 || true
  kill "${telegram:-}" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
cat > "$work/telegram.py" <<'PYTHON'
import http.server, json, sys, time

class Telegram(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        method = self.path.rsplit("/", 1)[-1]
        result = {"getMe": {"id": 99, "is_bot": True, "first_name": "T", "username": "t_bot"}, "getUpdates": []}
        if method == "getUpdates":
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
# A public test phrase, which holds nothing.
phrase="$(printf 'abandon %.0s' {1..11})about"
# The host network, because the server listens on the loopback address only.
podman run --detach --name "$bot" --network host --stop-timeout 80 \
  --env TELEGRAM_TOKEN=1:smoke --env TELEGRAM_API_ROOT="http://127.0.0.1:$(<"$work/port")" \
  --env BOT_INTERNAL_PORT="${SMOKE_PORT:-3902}" --env SOLANA_NETWORK=http://127.0.0.1:9 \
  --env HTTPS_PROXY=http://127.0.0.1:9 --env MNEMONIC="$phrase" "$image" >/dev/null
healthy=false
for _ in $(seq 100); do
  if podman exec "$bot" timba-bot healthcheck >/dev/null 2>&1; then healthy=true; break; fi
  sleep 0.2
done
podman stop "$bot" >/dev/null || true
status=$(podman wait "$bot" 2>/dev/null || echo gone)
if [[ $healthy == true && $status == 0 ]]; then
  echo "ok: a running bot is healthy and stops cleanly"
else
  echo "FAIL: running bot: healthy=$healthy, exit $status after a stop"
  podman logs "$bot" 2>&1 | tail -20 | sed 's/^/    /'
  failures=$((failures + 1))
fi

if [[ $failures -ne 0 ]]; then
  echo "$failures image smoke check(s) failed"
  exit 1
fi
