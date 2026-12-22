#!/usr/bin/env bash
# Moves the bot databases into data/ and installs the Quadlet that mounts that directory.
# Older Quadlets mounted each database file alone, so recent commits lived in the container.
# Run it once on the host. It changes nothing when a check before the stop fails.
# Usage: scripts/move-databases.sh <new timba-bot.container>
set -euo pipefail

quadlet=$(realpath "${1:?usage: scripts/move-databases.sh <new timba-bot.container>}")
bot=${TIMBA_BOT_DIR:-$HOME/timba/bot}
unit=${TIMBA_QUADLET_DIR:-$HOME/.config/containers/systemd}/timba-bot.container
container=${TIMBA_BOT_CONTAINER:-bot}
mounted=(chat-settings games faucets tokens transaction-history)

die() {
  echo "move-databases: $*" >&2
  exit 1
}

cd "$bot"
grep -q '^Environment=BOT_DB_DIR=/app/data$' "$quadlet" || die "$quadlet does not mount data/"
[[ -f $unit ]] || die "$unit is not installed"
[[ -e games.sqlite ]] || die "no games.sqlite in $bot: the databases already moved"
for name in "${mounted[@]}" hold-marks; do
  [[ ! -e data/$name.sqlite ]] || die "$name.sqlite exists in both $bot and $bot/data: resolve by hand"
  # A -wal file on the host is not the container's. Replaying it would corrupt the database.
  [[ ! -s $name.sqlite-wal ]] || die "$name.sqlite-wal on the host is not empty: resolve by hand"
done
[[ $(podman inspect "$container" --format '{{.State.Running}}') == true ]] || die "the $container container is not running"
image=$(podman inspect "$container" --format '{{.Image}}')

# Copy each database with its commits that are still only in the container.
backup=$bot/backups/databases-$(date -u +%Y%m%dT%H%M%SZ)
install -d -m 700 backups "$backup" data
podman exec "$container" bun -e '
  const { Database } = require("bun:sqlite");
  const { existsSync, mkdirSync } = require("node:fs");
  mkdirSync("/tmp/move-databases");
  for (const name of process.argv.slice(1)) {
    const file = "/app/" + name + ".sqlite";
    if (!existsSync(file)) continue;
    const db = new Database(file);
    db.run("PRAGMA busy_timeout = 5000");
    db.run("VACUUM INTO ?", ["/tmp/move-databases/" + name + ".sqlite"]);
    db.close();
  }' "${mounted[@]}" hold-marks
podman cp "$container":/tmp/move-databases/. "$backup/"
cp "$unit" "$backup/"
for name in "${mounted[@]}"; do
  [[ -s $backup/$name.sqlite ]] || die "no copy of $name.sqlite was made"
done
echo "Saved a copy in $backup"

systemctl --user stop timba-bot.service
# A clean stop moves every commit into the main files. After a kill, use the copies instead.
# hold-marks.sqlite was never mounted, so only its copy is left.
[[ ! -e $backup/hold-marks.sqlite ]] || cp "$backup/hold-marks.sqlite" data/
for name in "${mounted[@]}"; do
  [[ ! -e $name.sqlite ]] || mv "$name.sqlite" data/
  rm -f "$name.sqlite-wal" "$name.sqlite-shm"
done

# Every table must have at least the rows of the copy.
podman run --rm --network none --volume "$bot/data:/data:Z" --volume "$backup:/backup:Z" \
  --entrypoint bun "$image" -e '
  const { Database } = require("bun:sqlite");
  const { readdirSync } = require("node:fs");
  let bad = 0;
  for (const file of readdirSync("/backup").filter((name) => name.endsWith(".sqlite"))) {
    const saved = new Database("/backup/" + file);
    const moved = new Database("/data/" + file);
    const check = moved.query("PRAGMA integrity_check").get().integrity_check;
    if (check !== "ok") { bad++; console.error(file + ": " + check); }
    for (const { name } of saved.query("SELECT name FROM sqlite_master WHERE type = \u0027table\u0027").all()) {
      const count = (db) => db.query("SELECT count(*) AS n FROM \"" + name + "\"").get().n;
      const [before, after] = [count(saved), count(moved)];
      if (after < before) { bad++; console.error(file + " " + name + ": " + before + " rows before, " + after + " after"); }
    }
    saved.close();
    moved.close();
  }
  process.exit(bad ? 1 : 0);' || die "the moved databases do not match $backup. The bot is stopped: compare them by hand"

cp "$quadlet" "$unit"
systemctl --user daemon-reload
systemctl --user start timba-bot.service
echo "Moved the databases to $bot/data and started the bot"
