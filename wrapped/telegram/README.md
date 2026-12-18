# Telegram boundary

Use the named Mini App link. The Wrapped container verifies the Telegram Ed25519 signature, freshness and replay status, and never receives `TELEGRAM_TOKEN`, `MNEMONIC` or wallet keypairs.

Both `/internal/wrapped/identity` and `/internal/wrapped/share` on the bot require an HMAC-SHA256 signature from `WRAPPED_SHARE_KEY_FILE` and independently re-verify the Telegram Ed25519 `initData`. A client-supplied ID, wallet or name never selects an account.

Sharing uses the selected redacted card and a short-lived, random media path cached in memory. Telegram lets the user choose the recipient and confirm. No automatic private campaign is sent.

See [deployment](../DEPLOY.md) for rollout and checks.
