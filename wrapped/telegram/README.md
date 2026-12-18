# Telegram boundary

Run `node --test telegram.check.mjs` on Node 24. Tests use local fixtures and mocked network responses. No bot credentials are needed.

## Opening your own recap

Use https://t.me/BOT_USERNAME/wrapped?startapp=wrapped_2026 for both group posts and shares. Register wrapped in BotFather first.

1. POST the raw Telegram.WebApp.initData string once to a same-origin HTTPS session endpoint. Never trust user IDs or wallet addresses from URLs, start parameters, initDataUnsafe or browser storage. Do not include raw signed data in logs, query strings or analytics.
2. The Node service verifies Telegram Ed25519 signatures with the public production key and TELEGRAM_BOT_ID (the public numeric ID). Never give Wrapped a Telegram token, wallet keys, bot environment or full database access. See [Telegram third-party validation](https://core.telegram.org/bots/webapps#validating-data-for-third-party-use). Replay detection uses the signature bytes, independent of the unsigned hash or field order. The pilot cache is in memory and resets on restart.
3. Resolve a current, unambiguous wallet using the verified decimal user ID in the bot backend. Never create a wallet or read a private key for this lookup. Reject ambiguous mappings. Use an opaque short-lived session, check the origin on state changes, and disable response caching of personalized endpoints. For clients without cookies, keep the session token only in memory. Never expose the bot token to the browser.

## Explicit sharing

Set WRAPPED_ORIGIN on the bot to the exact PUBLIC_ORIGIN without a trailing slash. Generate a fresh 32-byte random value as 64 lowercase hex characters using a secret manager. Supply it as WRAPPED_SHARE_KEY to the bot and as a restricted file referenced by WRAPPED_SHARE_KEY_FILE on the web host. Never reuse a bot credential. Keep port 3002 private and reachable from the service at 127.0.0.1 only. Never proxy /internal. The bot rechecks the signed launch, chooses the user and constructs card URLs under its configured origin. Only the bot calls savePreparedInlineMessage. Do not log signed payloads, headers or card URLs.

Render a redacted card from server-side totals. A preview must show exactly what will be shared. Allow only the previewed name and optional entry volume. Exclude addresses, other amounts, Telegram IDs, game IDs, metadata and private links. Only on user request, publish the JPEG and thumbnail under a configured HTTPS origin using short-lived unpredictable paths (at least 128 random bits). Avoid logging those URLs. Only server code may construct the prepareShare arguments. Photo hosting and expiry are the caller's responsibility. Keep the files available while Telegram fetches them. Existing copies in recipients' chats cannot be recalled by expiring the source URL.

Use [savePreparedInlineMessage](https://core.telegram.org/bots/api#savepreparedinlinemessage) in the bot, bound to that session's user ID. The [photo result](https://core.telegram.org/bots/api#inlinequeryresultphoto) needs JPEG, maximum 5 MB. Preserve PNG for local downloads. Do not accept arbitrary uploads or fetch URLs supplied by the client. Redact Telegram API URLs in transport monitoring as they contain the bot token.

Return the prepared ID to that user alone. On [Telegram 8.0+](https://core.telegram.org/bots/webapps#initializing-mini-apps), call Telegram.WebApp.shareMessage(id, callback) so the user selects a chat and confirms. Treat cancellation as normal. Never automatically resend. If preparation expires, let the user retry. Group and channel posting rights still apply. Where unsupported, provide a local download. No bot broadcast is triggered by preparation.

## Before release

Test with a dedicated bot and one registered player first, then two test identities in a private group. Check that a forwarded launch link resolves each viewer separately, a forwarded card has no private data, expired or replayed launches fail, cancellation produces no post and downloads work on Android, iOS and Desktop. Test duplicate taps, blocked DMs and a read-only channel. No live Telegram flow was tested here.
