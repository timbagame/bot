# Bot service deployment

This guide covers only the Bot service. Cross-project production operations and chain administration are documented in the private Operations repository.

## Configuration

Copy `.env.example` to `.env` and set the production values. For the shared rootless Podman network, use `ORACLE_API_URL=http://oracle:3001`; the Oracle port is not published on the VPS host.

`SOLANA_NETWORK` accepts a JSON array or comma-separated RPC list and fails over in order.

Set `CONTRACT_VERSION=0.2.0` before the program upgrade. Change it to `0.3.0` only during the coordinated migration; both versions use the same program address.

Keep these files outside `.env` and set them to mode `600`:

- `operator-keypair.json` (the shared bot/oracle operator)
- `secrets/bot-mnemonic`
- `secrets/oracle-api-token`

The Oracle API token must match the Oracle repository copy.

## Rootless Podman Quadlet

If `~/timba/bot/games.sqlite` exists and `~/timba/bot/data/games.sqlite` does not, the host uses the old layout. Stop the bot cleanly and move its databases into `data/` before the steps below, or the bot starts with empty databases. When both exist, `data/` is the live one: never copy the old files over it.

The production checkout is expected at `~/timba/bot`. Install the Oracle service first, then:

```bash
mkdir -p ~/.config/containers/systemd
install -d -m 700 ~/timba/bot/data
cp deploy/quadlet/timba-bot.container ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user start timba-bot.service
systemctl --user enable --now podman-auto-update.timer
loginctl enable-linger "$USER"
```

The Quadlet uses `AutoUpdate=registry`. Inspect updates and logs with:

```bash
podman auto-update --dry-run
journalctl --user -u timba-bot.service -f
```

Do not use `sudo` for rootless Podman. If the checkout path changes, update the `%h/timba/bot` paths in the installed Quadlet.

## Service Checks

- Verify `/balance` and `/oracle` return mainnet data.
- Confirm the Bot can reach `http://oracle:3001` on the private Podman network.
- On v0.2.0, confirm the expected `GameToken` accounts exist. On v0.3.0, confirm the authenticated Oracle `/token-policies` endpoint returns the expected enabled mints and minimum amounts.
- Keep its Solana wallets funded.

For coordinated deployment order, privileged chain commands, upgrades, and incident procedures, use `operations/DEPLOYMENT.md` and the relevant Operations runbook.

Bot-specific database and wallet maintenance runs inside the container with `podman exec bot timba-bot <command>`, and `podman exec bot timba-bot --help` lists the commands. The image has no shell. Contract configuration does not belong to the Bot service.

## Going back to the TypeScript bot

Production runs the Rust bot (`ghcr.io/timbagame/bot:rust`) since 23 December 2026. The TypeScript bot (`:main`) works on the same database files until its code is removed:

1. Stop `timba-bot.service`.
2. Install the Quadlet from before the switch: `git show 1f64fa67:deploy/quadlet/timba-bot.container`. It has the image `:main` and the health check of that image.
3. Run `systemctl --user daemon-reload` and start the service. Keep the current database files. The backup from the switch is older than the payments after it.

## Databases

The bot keeps its databases in `~/timba/bot/data` (`BOT_DB_DIR=/app/data` in the container). Lightning deposits are separate, in `~/timba/bot/lightning/deposits.sqlite`. Always mount whole directories, never single files: SQLite keeps recent commits in a `-wal` file next to each database, and a file inside the container is deleted with it.

`games.sqlite`, `faucets.sqlite` and `deposits.sqlite` hold pending transactions, claim reservations and orders, which reconcile payments after an ambiguous response. Stop the service, then back up both directories, including any `-wal` files.
