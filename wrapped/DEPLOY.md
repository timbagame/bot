# Timba Wrapped deployment

## Architecture

Wrapped runs as its own OCI container (`ghcr.io/timbagame/bot-wrapped:main`, Quadlet `deploy/quadlet/timba-wrapped.container`) on `timba.network`, isolated from the bot's wallet mnemonic, operator keypair, Telegram bot token and SQLite files.

- The Wrapped container receives `TELEGRAM_BOT_ID`, `WRAPPED_ORIGIN`, `ORACLE_API_URL`, `BOT_INTERNAL_URL`, `ORACLE_API_TOKEN_FILE` and `WRAPPED_SHARE_KEY_FILE`. It refuses to start if `TELEGRAM_TOKEN`, `MNEMONIC` or `MNEMONIC_FILE` is set.
- On `POST /api/open`, Wrapped verifies the Telegram Ed25519 `initData` signature and replay window, then calls `POST http://bot:3002/internal/wrapped/identity` signed with `WRAPPED_SHARE_KEY`. The bot independently re-verifies both the HMAC and Telegram `initData`, looks up the unique wallet mapping, confirmed tip counts and registered tokens from its live SQLite databases, and returns them.
- Wrapped verifies `historyComplete === true` on Oracle's `/indexer/api/player-profile`, paginates `/indexer/api/player-games` (up to 3 concurrent cold lookups, with inter-page pacing and 429 retry), computes the recap and USD estimate, and caches wallet recaps for 5 minutes.
- On `POST /api/share`, Wrapped renders and caches the redacted card once (bounded memory) and calls `POST http://bot:3002/internal/wrapped/share` so only the bot talks to Telegram's `savePreparedInlineMessage`.

## One-time host setup and routing

1. Generate the shared HMAC secret on the host:
   `openssl rand -hex 32 > ~/timba/bot/secrets/wrapped-share-key && chmod 600 ~/timba/bot/secrets/wrapped-share-key`
2. Enable the bot bridge by copying `deploy/quadlet/timba-bot.container.d/30-wrapped.conf.example` to `~/.config/containers/systemd/timba-bot.container.d/30-wrapped.conf`.
3. Create `~/timba/wrapped/.env` with `TELEGRAM_BOT_ID=<numeric bot id>` and install `deploy/quadlet/timba-wrapped.container` to `~/.config/containers/systemd/timba-wrapped.container`.
4. Reload and start: `systemctl --user daemon-reload && systemctl --user restart timba-bot && systemctl --user enable --now timba-wrapped`.
5. Route `https://wrapped.timba.cc/` exclusively to `http://wrapped:8787` on `timba.network`. Never proxy the bot internal port (`3002`) or Oracle (`3001`). Disable caching and sensitive request logging.
6. Verify `GET /health` returns `200`, `GET /` loads `app.mjs`, and an unsigned JSON `POST /api/open` with `Origin: https://wrapped.timba.cc` returns `401`.

## BotFather registration and launch

1. In BotFather select `/newapp`, `@playtimbabot`, `Timba Wrapped`, the supplied description and 640x360 photo, `/empty`, `https://wrapped.timba.cc/` and short name `wrapped`.
2. Open `https://t.me/playtimbabot/wrapped?startapp=wrapped_2026` from two real accounts and verify distinct totals, share and download. Confirm an unmapped account sees no personal data.
3. An authorized bot administrator sends `/wrappedlaunch` privately, taps **Choose group**, verifies the preview and confirms **Publish to group**. Test in a private group first. Pin manually.
