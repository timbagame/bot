# Bot service deployment

This guide covers only the Bot service. Cross-project production operations and chain administration are documented in the private Operations repository.

## Configuration

Copy `.env.example` to `.env` and set the production values. For the shared rootless Podman network, use `ORACLE_API_URL=http://oracle:3001`; the Oracle port is not published on the VPS host.

`SOLANA_NETWORK` is a comma-separated list of RPC endpoints, and the bot fails over in order. A JSON array also works, without quotes around it.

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
# The images are private. The default place of a login is deleted at a reboot.
podman login ghcr.io --authfile ~/.config/containers/auth.json
mkdir -p ~/.config/containers/systemd
install -d -m 700 ~/timba/bot/data
cp deploy/quadlet/timba-bot.container ~/.config/containers/systemd/
podman pull ghcr.io/timbagame/bot:main
podman image inspect ghcr.io/timbagame/bot:main --format '{{index .Labels "org.opencontainers.image.revision"}}'
systemctl --user daemon-reload
systemctl --user start timba-bot.service
systemctl --user enable --now podman-auto-update.timer
loginctl enable-linger "$USER"
```

A start uses the image that is already on the host, also an old one. So pull first, and check that the printed revision is the commit that you want. The same steps change an installed Quadlet to another tag, with `restart` in place of `start`.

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

## Going back to an earlier image

The registry keeps the image of every build. The [package page](https://github.com/orgs/timbagame/packages/container/package/bot) lists their digests and dates for members. To go back, write a digest in the installed Quadlet, pull it, check its revision and restart the service. Keep the current database files: a backup is older than the payments after it.

```bash
# Image=ghcr.io/timbagame/bot@sha256:<digest>
podman pull ghcr.io/timbagame/bot@sha256:<digest>
podman image inspect ghcr.io/timbagame/bot@sha256:<digest> --format '{{index .Labels "org.opencontainers.image.revision"}}'
systemctl --user daemon-reload
systemctl --user restart timba-bot.service
```

The first images of the tag `main`, up to December 2026, are the earlier TypeScript bot. They do not fit this Quadlet, because they have no `timba-bot healthcheck`.

A digest gets no updates. Change it back to `ghcr.io/timbagame/bot:main` once the problem is fixed, and pull that first.

## Databases

The bot keeps its databases in `~/timba/bot/data` (`BOT_DB_DIR=/app/data` in the container). Lightning deposits are separate, in `~/timba/bot/lightning/deposits.sqlite`. Always mount whole directories, never single files: SQLite keeps recent commits in a `-wal` file next to each database, and a file inside the container is deleted with it.

`games.sqlite`, `faucets.sqlite` and `deposits.sqlite` hold pending transactions, claim reservations and orders, which reconcile payments after an ambiguous response. Stop the service, then back up both directories, including any `-wal` files.
