# Telegram boundary

Use the named Mini App link. The web listener verifies the Telegram Ed25519 signature, freshness and replay status. The parent independently verifies the signed identity before accessing game data. A client-supplied ID, wallet or name never selects an account.

Sharing uses the selected redacted card and a short-lived, random media path. The child signs the internal request body with a fresh key generated at process launch. The bot checks the signature, Telegram identity and relative media paths, then creates a prepared message. Telegram lets the user choose the recipient and confirm. No automatic private campaign is sent.

See [deployment](../DEPLOY.md) for rollout and checks.
