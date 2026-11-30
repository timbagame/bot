# Bot user-like check harness (temporary branch)

Fake Telegram, Solana RPC, Jupiter, price and FixedFloat servers, plus a scripted set of Telegram updates (`harness/script.ts`) from three users. It runs the real `src/bot.ts` against the fakes and records every outbound call. `diff_runs.py` compares two runs step by step (for example `main` against a PR head).

This branch is temporary and is deleted after the #451 follow-up PRs merge. It is not part of the bot.

## Setup

1. Make a test CA and a leaf certificate for the faked HTTPS hosts (no keys are stored here):
   ```sh
   cd harness/certs
   openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 30 -subj "/CN=bot-user-check test CA"
   openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj "/CN=fake"
   openssl x509 -req -in leaf.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out leaf.crt -days 30 -extfile ext.cnf
   ```
2. `harness/run.sh <side> <run-name>` runs one side in a sealed Podman container (`--network none`). `<side>` is a folder next to `harness/` with a bot checkout and its `node_modules`. Edit `ROOT` in `run.sh` for your machine. `inside.sh` adds the faked hosts to `/etc/hosts` and starts the fakes and the bot.
3. `SCRIPT_PART=wallet` runs only the wallet part (about 3 minutes); the full script takes about 12 to 15 minutes.
4. Compare: `python3 harness/diff_runs.py runs/<left> runs/<right>`, and `python3 harness/rpc_totals.py runs/<left>/out runs/<right>/out`.
