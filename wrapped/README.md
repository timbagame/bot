# Timba Wrapped 2026

See [deployment and launch](DEPLOY.md). Production uses the bot container and the authenticated Oracle API. Node 24.12+ runs the test suite and optional offline fixtures. From wrapped/ run npm ci --ignore-scripts and npm test. From the repository root run bun wrapped/smoke.mjs in a clean environment with port 8787 available. The image smoke test exercises the Linux renderer, SQLite and unsigned request rejection. The legacy snapshot tools are for offline validation only.

## Group announcement

Send /wrappedlaunch privately and use Choose group to select a group where the bot is a member. In BotFather register the named Mini App wrapped pointing at PUBLIC_ORIGIN. Only existing bot admins (including BOT_ADMIN_TELEGRAM_IDS) can use /wrappedlaunch in a private chat. Review the photo, destination and ID, then confirm within five minutes. Cancel or let the preview expire to leave the group untouched.

The bot reserves the group and year in games.sqlite before sending one photo with a generic link. An uncertain delivery requires manual reconciliation before any retry. The bot never loops through recipients. The button opens the named Mini App directly in the group. Pin the post manually if desired.

## How to interpret results

Coinflip volume sums the player's entries, including recycled funds. Wins are payouts less the entry on winning games. Losses are entries on losing games. Net excludes giveaway receipts, hosting costs, network fees, tips and swaps. These USD values are estimates at the displayed snapshot price, not historical proceeds or fiat withdrawals. Thin markets may have limited liquidity. Prices are converted with integer arithmetic before rounding the combined total. Do not combine currencies with missing prices. There is no reliable legacy tip ledger. Never label wallet transfers as confirmed tips.

The Telegram share picker receives only a server-rendered JPEG summary with counts, an automatic title, the selected Telegram display name and optionally estimated entry volume. The PNG uses the same set of public fields. Temporary media are bearer links valid for 15 minutes. The private HTML demo is not a share card. Replays and sessions are held in process memory. A restart wipes that state. Before operating across replicas use a shared atomic replay registry, rate limits, revocation checks and a bounded media store. For larger cohorts replace synchronous per-open SQLite reads with an indexed aggregation service and cache by wallet, cutoff and snapshot version.

## References

- https://core.telegram.org/bots/webapps#direct-link-mini-apps
- https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
- https://core.telegram.org/bots/api#savepreparedinlinemessage
- https://core.telegram.org/bots/api#inlinequeryresultphoto
- https://core.telegram.org/bots/features#deep-linking
- Timba artwork from timbagame/web. Archivo Black and Space Grotesk licenses included.

## Share identity and recorded tips

Public Telegram handles are preselected on the last card. Uncheck Show name for an anonymous image and caption. First names require opt-in. Volume is independent.
Optional wrapped_tips records are read only when the table exists. No inferred history.
