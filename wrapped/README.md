# Timba Wrapped 2026

See [deployment and launch](DEPLOY.md). Wrapped runs in its own distroless Bun container (`wrapped/Containerfile`) on `timba.network`, talking to the bot's HMAC-authenticated internal bridge (`http://bot:3002`) and the authenticated Oracle indexer (`http://oracle:3001`).

## Local tests

From `wrapped/`:

```bash
bun install --frozen-lockfile --ignore-scripts
bun test
bun run lint
bun run format:check
bun audit
```

From the repository root:

```bash
bun wrapped/smoke.mjs
```

## Group announcement

Send `/wrappedlaunch` privately and use **Choose group** to select a group where the bot is a member. Only existing bot admins (`BOT_ADMIN_TELEGRAM_IDS`) can use `/wrappedlaunch` in private chat. Review the photo, destination and ID, then confirm within five minutes. The bot reserves `(chat_id, year)` in `games.sqlite` before sending one photo with the direct Mini App link.

## How to interpret results

Coinflip volume sums the player's entries, including recycled funds. Wins are payouts less the entry on winning games. Losses are entries on losing games. Unjoined games are skipped. Net excludes giveaway receipts, hosting costs, network fees, tips and swaps. USD values are estimates at current Oracle prices, converted with integer arithmetic before rounding the combined total. Missing prices disable USD estimates.

Shared cards include only counts, an automatic title, the optional Telegram display name and optionally estimated entry volume. Rendered card images are cached in bounded memory with a 15-minute TTL.

## References

- https://core.telegram.org/bots/webapps#direct-link-mini-apps
- https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
- https://core.telegram.org/bots/api#savepreparedinlinemessage
- https://core.telegram.org/bots/api#inlinequeryresultphoto
- Timba artwork from timbagame/web. Archivo Black and Space Grotesk licenses included.
