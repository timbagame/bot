# Telegram boundary

Run `node --test telegram.check.mjs` on Node 24. Tests use local fixtures and mocked network responses. No bot credentials are needed.

## Opening your own recap

Use one [direct link](https://core.telegram.org/bots/webapps#direct-link-mini-apps) for everyone in a DM, group or channel. Configure the HTTPS deployment and short name in BotFather. A URL button can open the app from all three. The [web_app inline button](https://core.telegram.org/bots/api#inlinekeyboardbutton) only works in private bot chats. Direct launches provide no general permission to read or post to the source chat. Forwarding this link opens the recipient's own recap.

1. POST the raw Telegram.WebApp.initData string once to a same-origin HTTPS session endpoint. Never trust user IDs or wallet addresses from URLs, start parameters, initDataUnsafe or browser storage. Do not include raw signed data in logs, query strings or analytics.
2. Call [verifyInitData](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app). The function validates HMAC integrity and freshness. It is stateless. To prevent reuse, atomically claim the bot-scoped replayKey in a shared durable store before minting the session. For example, SET wrapped:<botId>:<replayKey> 1 NX EXAT <authDate+301>. Reject a duplicate without an already authenticated session and fail closed if storage is unavailable. The same signed data in another parameter order maps to the same key.
3. Resolve a current, unambiguous wallet using the verified decimal user ID in the bot backend. Never create a wallet or read a private key for this lookup. Reject ambiguous mappings. Use an opaque short-lived session, check the origin on state changes, and disable response caching of personalized endpoints. For clients without cookies, keep the session token only in memory. Never expose the bot token to the browser.

## Explicit sharing

Render a redacted card from server-side totals. A preview must show exactly what will be shared. Allow only the previewed name and optional entry volume. Exclude addresses, other amounts, Telegram IDs, game IDs, metadata and private links. Only on user request, publish the JPEG and thumbnail under a configured HTTPS origin using short-lived unpredictable paths (at least 128 random bits). Avoid logging those URLs. Only server code may construct the prepareShare arguments. Photo hosting and expiry are the caller's responsibility. Keep the files available while Telegram fetches them. Existing copies in recipients' chats cannot be recalled by expiring the source URL.

Use [savePreparedInlineMessage](https://core.telegram.org/bots/api#savepreparedinlinemessage) via prepareShare, bound to that session's user ID. The [photo result](https://core.telegram.org/bots/api#inlinequeryresultphoto) needs JPEG, maximum 5 MB. Preserve PNG for local downloads. Do not accept arbitrary uploads or fetch URLs supplied by the client. Redact Telegram API URLs in transport monitoring as they contain the bot token.

Return the prepared ID to that user alone. On [Telegram 8.0+](https://core.telegram.org/bots/webapps#initializing-mini-apps), call Telegram.WebApp.shareMessage(id, callback) so the user selects a chat and confirms. Treat cancellation as normal. Never automatically resend. If preparation expires, let the user retry. Group and channel posting rights still apply. Where unsupported, provide a local download. No bot broadcast is triggered by preparation.

## Before release

Test with a dedicated bot and one allowlisted user first, then two test identities in a private group. Check that a forwarded launch link resolves each viewer separately, a forwarded card has no private data, expired or replayed launches fail, cancellation produces no post and downloads work on Android, iOS and Desktop. Test duplicate taps, blocked DMs and a read-only channel. No live Telegram flow was tested here.
