# Timba Wrapped 2026 · Private pilot

This is a standalone Node 24.12+ pilot, not a deployed bot. It needs one HTTPS origin, a Telegram bot, an explicit pilot allowlist and two read-only SQLite snapshots. Only the generic artwork is bundled. Use the existing Timba bot for the eventual release. A separate bot works for a private trial because Telegram user IDs carry across bots. Pilot users need to have opened the test bot.

See [deployment steps](DEPLOY.md) for the bot and the companion service.

## Build and verify

From wrapped/, run npm ci --ignore-scripts then npm test. To exercise the web client with synthetic signed users, install playwright-core in a development environment, set BROWSER_EXE to an installed Chromium-compatible executable and run node browser-smoke.mjs. Requests in this smoke test are intercepted locally. The tests do not prove that Telegram clients or the live bot are configured.

## Private deployment

Run one process on a restricted host, behind HTTPS. Never expose the databases or token through a web directory. Proxy only to the loopback listener, disable request body, authorization and card URL logging and disable caching. Use an isolated test bot. Configure environment variables through the service manager.

- BOT_USERNAME defaults to timba_game_bot. BOT_TOKEN_FILE is an absolute path to a restricted file, supplied by the operator. The service verifies the bot with getMe. Never send the token through chat.
- PUBLIC_ORIGIN is the public HTTPS origin with no trailing slash or path. PORT defaults to 8787. PILOT_IDS is a comma-separated list of approved numeric user IDs. Groups cannot open private data on behalf of members.
- YEAR defaults to 2026. CUTOFF is an exclusive Unix second in UTC. Pass a fixed cutoff within the year, no later than the confirmed indexer watermark. A year ending at midnight uses the preceding calendar day's quote.
- BOT_DB requires a read-only bot games.sqlite snapshot with verified player_mappings. Prefer an exported table with only the pilot's public keys and Telegram IDs. ORACLE_DB requires a consistent SQLite snapshot with games, game_lifecycle, game_players and historical_backfill. Use SQLite backup tools, never copy a live WAL database alone. Verify the snapshot source and completeness. A user must have exactly one verified mapping. Unmapped, duplicate and ambiguous identities must be reconciled outside the app. Never mount wallet seeds.
- PRICE_FILE points to a JSON object with at (Unix seconds) and prices (mint to USD number). Run node quotes.mjs to save the public Timba prices once at the chosen cutoff. For a past date, supply a separately archived snapshot. Same UTC date is required. Preflight requires complete USD coverage. For a consistent valuation all users in a campaign must use the same snapshot.
- Set RECAP_FILE outside the checkout to a new protected path. Run node preflight.mjs --export with the two snapshots and price file. Only a fully eligible cohort is exported. Run npm start with RECAP_FILE and without database access. For a first test open the private web_app button with an eligible test account. The app authenticates at launch, selects the wallet server-side, loads its server-side recap and draws the stories on device. It does not call the public website for every game or run this workload on a Cloudflare Worker.

## Distribution

The default group button uses ?start=wrapped_2026. The private /start handler is included in src/bot.ts. Set WRAPPED_ORIGIN and WRAPPED_PILOT_IDS on the bot to match PUBLIC_ORIGIN and PILOT_IDS on the web service. The private button uses web_app. Leave APP_SHORT_NAME unset. If a named Mini App is later configured in BotFather, set APP_SHORT_NAME to open directly instead. Test Telegram mobile and desktop before widening access.

Use TARGET_FILE pointing at one private JSON object, with all fields independently verified by an operator. Example using synthetic data:

    {"chatId":"42","kind":"private","startedBot":true,"canSend":true,"consented":true,"hasRecap":true,"optedOut":false}

For a group, supergroup or channel, use its negative chat ID and its matching kind, adminApproved=true, canSend=true and optedOut=false. Add only explicitly approved destinations to APPROVED_CHAT_IDS. Confirm actual bot posting rights. Do not infer DM permission from a wallet mapping. Set LEDGER_FILE to a persistent writable SQLite file outside the web root.

Set START_HANDLER_READY=yes only after testing the private /start handler when sending to a group without a short name. Run node invite.mjs for a preview. Use node invite.mjs --send for one object. Arrays require the separate launch command below. The ledger reserves chat/year before sending, suppresses duplicates and uncertain retries, and observes retry_after. Check eligibility again before every send. Resolve uncertain deliveries manually. A campaign-wide rollout still requires an authoritative opt-out and consent list, a monitored queue and volume testing.

## Operator-triggered launch

After verifying the private launch and share button on two devices, set TARGET_FILE to a restricted JSON array of the same verified destinations. Include one approved group or channel and the eligible private recipients. Supply RECAP_FILE, CUTOFF, PILOT_IDS, APPROVED_CHAT_IDS and the same campaign settings and persistent LEDGER_FILE across restarts. With the default private fallback set START_HANDLER_READY=yes after testing. Maintain the opt-out list in this file by atomic replacement during the run. Neither group membership nor the snapshot implies consent.

1. Run `node invite.mjs` for a local preview of the captions, buttons and eligible counts before ledger checks. Check the destination file separately.
2. At the chosen launch time run `node invite.mjs --launch` on the server. This posts the announcement first, then eligible private messages at most once per second. Pin the group message manually. No automatic launch on deployment.
3. A stopped process can resume with the same command, file and ledger. Already sent invitations are skipped. Telegram throttling triggers bounded delays. On uncertain delivery, reconcile with Telegram before updating the ledger. Never delete the ledger to retry. A blocked or uncertain announcement stops the private phase. The operator supplies the approved list, there is no automatic subscriber discovery.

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

## 2026 invitation

The sender attaches src/bot/wrapped-2026.png and a single inline keyboard using sendPhoto for 2026. Pin the resulting group post manually. Keep the same persistent ledger across restarts. The poster is year-specific. Other years use text. Name and volume have separate controls. Names come from signed Telegram data. Verify in a second private account before rollout.

## Astro rollout checklist

1. Use consistent read-only bot and Oracle snapshots, including complete game history. Keep the same cutoff and USD price snapshot for every account. Set BOT_DB, ORACLE_DB, YEAR, CUTOFF, PRICE_FILE and PILOT_IDS as above. Run node preflight.mjs locally without the bot token. It prints counts only. Exit 1 flags accounts for review. Exit 2 indicates a configuration or database error.
2. Check two distinct testers against known results and one account outside the allowlist. Confirm name and USD opt-ins separately. Check that sharing a card never grants access to the original session. USD values use snapshot prices. Exclude unverified tips.
3. Use a stable HTTPS origin. Register a direct link on the correct bot or deploy and test the private start handler. Preview with node invite.mjs. Send only to approved testers until both launch paths work on mobile.
4. Test the generic group button with both users in a closed test group. Recheck the destination and persistent ledger before the public post. Pin one post manually. Stop sends and unpin on failure. Keep the ledger to prevent resends.

## Share identity and recorded tips

Public Telegram handles are preselected on the last card. Uncheck Show name for an anonymous image and caption. First names require opt-in. Volume is independent.
Optional wrapped_tips records are read only when the table exists. No inferred history.
