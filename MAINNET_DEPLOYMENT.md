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

Bot-specific database and wallet maintenance runs inside the container with `podman exec bot bun scripts/service-admin.ts <command>`. The image has no shell, so package scripts such as `bun run service-admin` don't work there. Contract configuration does not belong to the Bot service.

## Databases

The bot keeps every database in `~/timba/bot/data` (`BOT_DB_DIR=/app/data` in the container). Mount the whole directory, never single files: SQLite keeps recent commits in a `-wal` file next to each database, and a file inside the container is deleted with it.

`games.sqlite` and `faucets.sqlite` hold pending transactions and claim reservations, which reconcile payments after an ambiguous RPC response. Back up the whole directory while the service is stopped, so the copy includes commits still in the `-wal` files.

Hosts that still have `~/timba/bot/games.sqlite` run this once. It saves a copy in `backups/`, stops the bot, moves the databases, installs the new Quadlet and starts the bot again:

```bash
scripts/move-databases.sh deploy/quadlet/timba-bot.container
```

Until then, the new Quadlet refuses to start instead of starting with empty databases.

To go back, stop the bot cleanly, move `data/*.sqlite` to `~/timba/bot`, and install the `timba-bot.container` that the script saved in `backups/`.
