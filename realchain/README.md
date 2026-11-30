# Real-chain user-like check

Runs the real bot (`src/bot.ts`) against a real `solana-test-validator` (Agave v4.4.1) instead of the fake Solana RPC in `../harness`. Telegram, the oracle, Jupiter, prices and the other HTTPS hosts stay fake. Everything runs in one Podman container with `--network none`, so nothing reaches real Telegram or a public chain (`/out/isolation.txt` proves it per run).

## What runs in the container

1. The validator. RPC on `127.0.0.1:18899`, PubSub on `18900`.
2. `setup.ts` funds the wallets the bot derives for alice (1001), bob (1002) and carol (1003):
   a. SOL airdrops: 5, 2 and 1 SOL.
   b. One SPL mint (`RCS`, 6 decimals) and one Token-2022 mint (`RCT`, 9 decimals). Alice gets 1000 RCS and 500 RCT.
   c. Alice gets 0.25 WSOL in her WSOL account.
   d. It writes `/out/state.json` with every address.
   `@solana/spl-token` is not in the bot's `node_modules`, so the script uses `@solana-program/token`, `@solana-program/token-2022` and the bot's own `src/utils/token-kit.ts` helpers.
3. `fake.ts`: the fake Telegram, oracle, Jupiter and price servers (copied from `../harness/fake.ts`; Jupiter also knows RCS and RCT), plus an RPC proxy on `127.0.0.1:8899` (`fakerpc:8899` for the bot). The proxy forwards every call to the validator. A step can arm it for its next `sendTransaction`:
   a. `hold`: forward the transaction, then hold the reply until the bot gives up (Bun 1.4.5's fetch gives up after about 360 s; the bot sets no shorter send timeout). If `HOLD_MS` (default 400 s) passes first, the proxy answers HTTP 504, like a gateway.
   b. `drop`: never forward the transaction, and answer with its signature, like an RPC that accepted it and lost it.
   c. `drop-all`: `drop` for every `sendTransaction` of the step, so the bot's rebroadcasts of the same bytes are lost too.
   d. `pair`: hold the first `sendTransaction` (at most 15 s) until a second one arrives, then forward both. The race step uses it so that both wraps pass preflight before either lands, as two taps in the same slot do on mainnet. Without it the outcome depends on the slot timing, and a late retry of the loser can take the next step's arm.
4. The step runner (`steps.ts`) sends Telegram updates through the fake Telegram. After each step it writes one line to `/out/steps.jsonl`: the bot's texts (messages, edits, media captions and toasts), the `sendTransaction` calls and what the proxy did with each, the landed status of each distinct signature (a rebroadcast counts once), and the exact lamport and raw token balances of every wallet, read straight from the validator (not through the proxy). Wallets are alice, bob, carol, the outside address, and any system account a landed transaction wrote.
   A transaction step waits until the bot shows a final answer (✅, ❌ or ⚠️), or `finals` of them (the race step waits for both toasts), then until 2.5 s pass with no Telegram call from the bot and no held reply.

The outside withdraw address is a throwaway key (seed of 32 bytes of 11). The fake-chain harness's outside address is alice's own derived wallet, so it is not used here. Keys in this folder are deterministic throwaway test keys (the public Hardhat mnemonic and seeds of repeated bytes). They hold value only on the local validator.

## Run

1. Make the test certificates in `../harness/certs` (see `../harness/README.md`). They are not committed.
2. Download Agave v4.4.1 (`solana-release-x86_64-unknown-linux-gnu.tar.bz2` from the anza-xyz/agave releases) and extract it.
3. For each side, a checkout of the bot with its `node_modules`:
   ```sh
   AGAVE=/path/to/solana-release NODE_MODULES=/path/to/bot/node_modules realchain/run.sh /path/to/main-checkout main
   AGAVE=/path/to/solana-release NODE_MODULES=/path/to/bot/node_modules realchain/run.sh /path/to/head-checkout head
   ```
   Runs go to `$RUNS` (default `~/.cache/agent-cache/bot-realchain/runs/<name>`). One run takes about 15 minutes, most of it in the hold step.
4. Compare: `python3 realchain/compare.py <runs>/main <runs>/head` prints every difference after masking signatures, hashes and times. Add `--markdown` for a table.

## Limits

1. The container needs `--security-opt seccomp=unconfined`: Agave needs io_uring, which Podman's default seccomp profile blocks.
2. `run.sh` passes `--http-proxy=false`. Without it Podman copies the host's proxy variables into the container, and Bun sends the faked HTTPS hosts to a proxy that is not there.
3. The game program is not deployed, so game flows (and `estimatePriorityFee`, which only game transactions use) are not reached here.
