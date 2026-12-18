# Timba Wrapped 2026 · Private pilot

This is a standalone Node 24.12+ pilot, not a deployed bot. It needs one HTTPS origin, a Telegram bot, an explicit pilot allowlist and two read-only SQLite snapshots. Only the generic artwork is bundled. Use the existing Timba bot for the eventual release. A separate bot works for a private trial because Telegram user IDs carry across bots. Register the named Mini App on the bot used by the pilot.

See [deployment steps](DEPLOY.md) for the bot and the companion service.

## Build and verify

From wrapped/, run npm ci --ignore-scripts then npm test. To exercise the web client with synthetic signed users, install playwright-core in a development environment, set BROWSER_EXE to an installed Chromium-compatible executable and run node browser-smoke.mjs. Requests in this smoke test are intercepted locally. The tests do not prove that Telegram clients or the live bot are configured.

## Private deployment

Run one process on a restricted host, behind HTTPS. Never expose the databases or share key through a web directory. Proxy only to the loopback listener, disable request body, authorization and card URL logging and disable caching. Use an isolated test bot. Configure environment variables through the service manager.

- The Node service verifies Telegram Ed25519 signatures with the public production key and TELEGRAM_BOT_ID (the public numeric ID). Never give Wrapped a Telegram token, wallet keys, bot environment or full database access.
- Set WRAPPED_ORIGIN on the bot to the exact PUBLIC_ORIGIN without a trailing slash. Generate a fresh 32-byte random value as 64 lowercase hex characters using a secret manager. Supply it as WRAPPED_SHARE_KEY to the bot and as a restricted file referenced by WRAPPED_SHARE_KEY_FILE on the web host. Never reuse a bot credential. Keep port 3002 private and reachable from the service at 127.0.0.1 only. Never proxy /internal. The bot rechecks the signed launch, chooses the user and constructs card URLs under its configured origin. Only the bot calls savePreparedInlineMessage. Do not log signed payloads, headers or card URLs.
- PUBLIC_ORIGIN is the public HTTPS origin with no trailing slash or path. PORT defaults to 8787. PILOT_IDS is a comma-separated list of approved numeric user IDs. Groups cannot open private data on behalf of members.
- YEAR defaults to 2026. CUTOFF is an exclusive Unix second in UTC. Pass a fixed cutoff within the year, no later than the confirmed indexer watermark. A year ending at midnight uses the preceding calendar day's quote.
- BOT_DB requires a read-only bot games.sqlite snapshot with verified player_mappings. Prefer an exported table with only the pilot's public keys and Telegram IDs. ORACLE_DB requires a consistent SQLite snapshot with games, game_lifecycle, game_players and historical_backfill. Use SQLite backup tools, never copy a live WAL database alone. Verify the snapshot source and completeness. A user must have exactly one verified mapping. Unmapped, duplicate and ambiguous identities must be reconciled outside the app. Never mount wallet seeds.
- PRICE_FILE points to a JSON object with at (Unix seconds) and prices (mint to USD number). Run node quotes.mjs to save the public Timba prices once at the chosen cutoff. For a past date, supply a separately archived snapshot. Same UTC date is required. Preflight requires complete USD coverage. For a consistent valuation all users in a campaign must use the same snapshot.
- Set RECAP_FILE outside the checkout to a new protected path. Run node preflight.mjs --export with the two snapshots and price file. Only a fully eligible cohort is exported. Run npm start with RECAP_FILE and without database access. For a first test open the direct Mini App link with an eligible test account. The app authenticates at launch, selects the wallet server-side, loads its server-side recap and draws the stories on device. It does not call the public website for every game or run this workload on a Cloudflare Worker.

## Group announcement

Configure WRAPPED_GROUP_ID once with the intended negative Telegram group ID. In BotFather register the named Mini App wrapped pointing at PUBLIC_ORIGIN. Only existing bot admins (including BOT_ADMIN_TELEGRAM_IDS) can use /wrappedlaunch in a private chat. Review the photo, destination and ID, then confirm within five minutes. Cancel or let the preview expire to leave the group untouched.

The bot reserves the group and year in games.sqlite before sending one photo with a generic link. An uncertain delivery requires manual reconciliation before any retry. The bot never loops through recipients. The button opens the named Mini App directly in the group. Pin the post manually if desired.

## How to interpret results

Coinflip volume sums the player's entries, including recycled funds. Wins are payouts less the entry on winning games. Losses are entries on losing games. Net excludes giveaway receipts, hosting costs, network fees, tips and swaps. These USD values are estimates at the displayed snapshot price, not historical proceeds or fiat withdrawals. Thin markets may have limited liquidity. Prices are converted with integer arithmetic before rounding the combined total. Do not combine currencies with missing prices. There is no reliable legacy tip ledger. Never label wallet transfers as confirmed tips.

The Telegram share picker receives only a server-rendered JPEG summary with counts, an automatic title, the selected Telegram display name and optionally estimated entry volume. The PNG uses the same allowlist. Temporary media are bearer links valid for 15 minutes. The private HTML demo is not a share card. Replays and sessions are held in process memory. A restart wipes that state. Before operating across replicas use a shared atomic replay registry, rate limits, revocation checks and a bounded media store. For larger cohorts replace synchronous per-open SQLite reads with an indexed aggregation service and cache by wallet, cutoff and snapshot version.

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
