---
name: verify-timba-bot
description: Verify Timba bot commands, payments, games, restart recovery and image startup against local fixtures with parity and Podman.
---

# Verify Timba bot

Start at the root of a clean checkout on x86-64 Linux with [Rust](../../../rust-toolchain.toml), `cc`, rootless Podman and pasta. Leave `.env` and secrets unloaded. [Parity](../../../crates/parity/README.md) supplies fake wallets, Telegram, oracle, chains and clock.

Check `podman ps -a --filter label=timba-parity` first. Use a separate environment if it lists other work. Parity removes abandoned containers with that label at startup.

## Build and play a scenario

Replace the two tip scenarios with the names for the changed behavior. Give each check a fresh work directory because parity replaces previous outputs.

```sh
set -eu
revision=$(git rev-parse HEAD)
cargo build --locked -p parity --target-dir target/agent
work=$(mktemp -d "$PWD/target/agent/parity.XXXXXXXX")
image="localhost/timba-bot:verify-${work##*.}"
printf '%s\n' "$revision" "$image" "$work"
podman build --format oci --file Containerfile --build-arg VCS_REF="$revision" --tag "$image" .
target/agent/debug/parity check --image "$image" --jobs 1 --work "$work" start-balance-tip tip-blocked
```

Parity waits up to 120 seconds for the bot to poll fake Telegram. Verify `getUpdates` in the `start` step of each new `$work/transcripts/<name>.json`. Require exit 0, one `ok` per name and the exact comparison count. The example ends with `2 scenarios compared: 0 differences (0 about money)`. A scenario can print `ok` before comparison fails.

## Choose the evidence

| Behavior            | Scenario names                                | What to check in the new transcripts                                                                                                                                                                |
| ------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wallet and tips     | `start-balance-tip` `tip-blocked`             | Ana sends 0.5 SOL once. Beto sees 2.5 SOL and `wallet_payments` has one row. In `tip-blocked`, Dino receives 1 USDC despite blocking the bot. The group's 403 in step 2 prevents the next transfer. |
| Withdrawals         | `withdraw-token` `withdraw-command`           | Confirm sends 25 USDC once. A request for 1.23456789 USDC sends nothing.                                                                                                                            |
| Duplicate updates   | `updates` `updates-again`                     | Two deliveries of one tip and two presses of Confirm each send once. Replaying the unacknowledged withdrawal after restart sends nothing more.                                                      |
| RPC failover        | `trouble-node`                                | Steps 4, 6 and 8 record one, zero and one transaction as one node fails, both fail and both recover.                                                                                                |
| Faucet claims       | `faucet` `faucet-restart`                     | Beto's second claim sends nothing. Two simultaneous claims on the last share pay once.                                                                                                              |
| Group defaults      | `settings-buttons` `settings-prompts`         | Dino sees `Only admins can change chat defaults`. Ana's settings produce a four-player coinflip with a 600-second timeout.                                                                          |
| Solana games        | `game-coinflip` `game-coinflip-v3`            | Join announces a coinflip winner on both contract versions. The 0.3.0 giveaway also announces a winner.                                                                                             |
| Expiry and recovery | `game-refund` `game-refund-v3` `game-restart` | Refunds restore Ana to 50 USDC on both versions. In `game-restart`, creation and join land once each in steps 4 and 10. Restarts in steps 5 and 11 add no transactions.                             |
| EVM                 | `evm-coinflip` `evm-restart`                  | The completed game shows `Prize: 3.8 GOLD`. A pending withdrawal blocks another until its receipt arrives.                                                                                          |
| Swaps               | `swap-restart`                                | The recovered card says `Swap Completed`. The old button reports expiry and sends no transaction.                                                                                                   |
| Lightning           | `lightning` `lightning-trouble`               | Ana's balance reaches 2.198 SOL. A failed quote offers Retry and an expired invoice warns against payment.                                                                                          |
| Internal HTTP       | `internal`                                    | GET `/health` returns 200 with status `ok`. POST to the same path returns 404.                                                                                                                      |

The `transactions` assertion counts RPC, Jupiter and EVM submissions. Check oracle settlements separately. Use the [scenario index](../../../crates/parity/COVERAGE.md) for other flows. For shared behavior, omit the names and match the total to the [scenarios](../../../crates/parity/scenarios) and [references](../../../crates/parity/transcripts) (currently 66 pairs).

For image or startup changes, also run [`scripts/smoke-image.sh "$image"`](../../../scripts/smoke-image.sh) on a disposable host with Python 3 and a free port (`SMOKE_PORT` defaults to 3902). It uses host networking for its local Telegram stub. Require exit 0 and all 12 `ok:` lines, including health, rows surviving a crash and clean shutdown.

## Diagnose and finish

Exit 1 means a failed scenario, missing transcript or difference. Even a missing transcript can print zero differences. Exit 2 indicates an input or runner error. Inspect the first differing step, `[MONEY]` markers and final database rows. Look in `$work/<name>/` for `bot.log`, `events.jsonl` and `state/`. Reserve [reference updates](../../../crates/parity/README.md#update-the-reference) for intentional behavior changes.

Report the revision, image, command, named results, comparison count and any gaps. These fixtures cannot establish live delivery or settlement. Keep the [workspace checks](../../../README.md#development) for changed code. Check the container list again after the run. Retain failure evidence privately and clean up only this run's temporary files and image tag.
