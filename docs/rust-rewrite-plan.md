# Rust rewrite plan

Status, 22 December 2026:

| Phase                                | State                                                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0. Prepare the TypeScript bot        | In production since 22 December 2026                                                                                                               |
| 1 to 4. Shared crate, port, features | Done in this repository. Production still runs the TypeScript bot. [rust-port.md](rust-port.md) lists the wanted differences.                      |
| 5. Cutover                           | The automatic checks of steps 1, 2 and 4 pass. There is no test bot (step 3), so step 7 is the first use with real Telegram. The approval is open. |
| 6. Wrapped service                   | After the 2026 campaign                                                                                                                            |
| 7. Remove the TypeScript             | After 14 days of Rust in production                                                                                                                |

The sections below are the plan as it was written on 21 December 2026.

## Goal

Replace the TypeScript bot with a Rust service that players cannot tell apart from the current one, then delete the TypeScript.

**Done when:**

- `timba-bot` (Rust) runs in production with the same wallets, databases, messages and buttons.
- Every recorded behavior transcript (phase 2) passes against the Rust image.
- `src/`, `tests/`, `package.json` and the Bun images are gone. Only the browser files in `wrapped/public` stay in JavaScript, because a browser runs them.

**Not in scope:** new features, new wallet custody modes, new contract behavior and database schema changes. Each of those can start after the cutover.

## Where we start

| Fact                                 | Value                                                                             | Source                              |
| ------------------------------------ | --------------------------------------------------------------------------------- | ----------------------------------- |
| Bot production code                  | 58,625 lines in 152 files                                                         | `git ls-files`                      |
| Bot tests                            | 167,282 lines in 516 files                                                        | `git ls-files`                      |
| Largest files                        | `game.ts` 8,680, `bot.ts` 6,577, `wallet.ts` 3,623                                | `wc -l`                             |
| Same job already done for the oracle | 14,054 lines ported in one PR, about 12 hours from first to last commit           | timbagame/oracle PR #138            |
| Rust code we can reuse               | `timba-protocol`, plus 3,641 lines of RPC, WebSocket, signing and runtime helpers | protocol and oracle repositories    |
| Mainnet contract                     | Last deployed 16 July 2026, the date of the `v0.2.0` tag. v0.3.0 is not live.     | Program data account, read over RPC |
| Wallet derivation in Rust            | 500 of 500 Solana and 500 of 500 EVM addresses match the TypeScript libraries     | Throwaway test, public test phrase  |

The bot is about four times the size of the oracle, and it signs with user keys. The oracle's single-PR approach does not scale to that, so this plan splits the work.

## Decisions

1. **Rust grows next to the TypeScript in one draft PR.** PRs are never stacked, and phases 1 to 5 depend on each other. CI tests both languages. The `:main` image stays TypeScript until the cutover.
2. **The Rust image gets its own tag, `ghcr.io/timbagame/bot:rust`.** Podman auto-update pulls `:main`. If a merge replaced that image, production would switch by itself, and the old health check (`bun -e ...`) would kill the container in a loop.
3. **`frankenstein` provides the Telegram types and methods.** Version 0.54 supports Bot API 10.5 and ephemeral messages, which the bot uses. `teloxide` has not released since July 2025 and has no ephemeral messages.
4. **One thread runs the async code** (`tokio`, `current_thread`). The TypeScript relies on nothing else running between two `await`s, for example the "is this creation already in flight?" checks. One thread keeps that true.
5. **No Solana SDK**, as in the oracle. The missing parts go into `timba-protocol`: versioned transactions with lookup tables, Token-2022 extensions and Metaplex names.
6. **Handlers get a signer, never a mnemonic or a keypair.** This matches `operations/changes/bot.md`, so custody changes can come later without another rewrite.
7. **Tests are not ported file by file.** At least 125 test files reach into private `__test_` hooks. Recorded transcripts and fixtures prove parity, and new Rust tests cover the new code.

## What must not change

- **Wallets:** BIP-39 seed with the Telegram ID as passphrase, first 32 bytes as the Ed25519 key. EVM uses `m/44'/60'/0'/0/0` with the same passphrase. ID `0` stays refused.
- **Databases:** all SQLite files, tables and values. Both versions must open the same files, so a rollback needs no migration.
- **Lightning journal:** AES-256-GCM payloads, with the key derived from the FixedFloat secret.
- **Buttons:** every callback format in `callback-data.ts` and the prefixes in the handlers. Old messages in chats keep their buttons.
- **Text:** messages, number formats, commands, aliases and menus.
- **Interfaces:** environment variables, secret file rules, `/health`, `/internal/completed` and `/internal/wrapped/*`.
- **Recovery:** the rules in [game creation recovery](game-creation-recovery.md). Each version must finish a creation that the other one started.

## Layout

```
crates/
├── timba-bot/          # binary: serve, healthcheck, admin commands
│   ├── telegram/       # client, retry, error guard, per-user ordering, sessions, menus
│   ├── store/          # one module per SQLite file
│   ├── wallet/         # signer, balances, transfers, history
│   ├── games/          # create, join, refund, expiry, recovery, messages
│   ├── swaps/          # Jupiter, fees, referral, prices
│   ├── services/       # faucet, buy alerts, finance, Lightning, positions
│   ├── evm/            # opt-in EVM games, on alloy
│   └── format/         # JavaScript-compatible numbers, dates and sorting
├── timba-wrapped/      # separate binary and image, no access to bot secrets
└── parity/             # fake services, scenarios and recorded transcripts
```

The files in `scripts/` that operators run become `timba-bot` subcommands. The oracle's coverage and mutation scripts replace the Stryker ones.

`crates/timba-runtime` starts from the oracle's `common` and `solana` modules and adds what the bot needs. It grows here, next to its first new user. Once the bot works, it moves to the protocol repository and the oracle switches to it, so both share one copy.

## Main risks

| Risk                                                                                                           | Control                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A wrong key locks users out                                                                                    | Fixtures for both chains. Before cutover, `verify-state` derives every wallet in `player_mappings` and compares addresses.                                       |
| A dropped Rust future stops halfway through a payment. JavaScript promises never do that.                      | Money flows run as their own tasks and always finish. A timeout only stops the waiting.                                                                          |
| Rust HTTP errors contain the full URL, including API keys. The current guard only knows JavaScript error text. | Only a typed user error can reach Telegram. URLs are redacted. The text guard stays as a second layer, with Rust patterns added.                                 |
| One update that fails to parse blocks polling forever                                                          | Read each update as raw JSON first, take its ID, then parse it alone. Log and skip failures.                                                                     |
| SQLite columns hold values of an unexpected type (JavaScript stores any number)                                | `verify-state` counts the real type of every column on copies of the production files. It found no unexpected type.                                              |
| Numbers look different (`toLocaleString`, `toFixed`, `localeCompare`)                                          | One `format` module, checked against fixtures generated by Bun                                                                                                   |
| Token amounts above 2^53 lose precision today                                                                  | Rust uses exact integers. Each visible difference is recorded as a deliberate change.                                                                            |
| Error handling matches web3.js message text                                                                    | Decide from structured RPC error codes. Record real failures as fixtures.                                                                                        |
| TypeScript fixes land during the port                                                                          | Freeze features in an area when its port starts. A fix to ported code changes both versions in one PR. Recent rate: 16 behavior changes to `src/` in nine weeks. |

## Phases

### Phase 0: Prepare the TypeScript bot

Ships to production before any Rust. **Done on 22 December 2026** (PR #483).

- **Keep recent writes through a crash.** All databases live in one mounted `data/` directory with `BOT_DB_DIR`, so SQLite's second file (`-wal`) survives a new container. Before, each file was mounted alone, and a test lost 50 of 50 committed rows after `SIGKILL`.
- **Keep `hold-marks.sqlite`.** The same directory holds the entry prices of held tokens, which were lost on every restart.
- **Stop cleanly.** A stop waits up to 70 seconds for updates that still run, and confirms the last updates with Telegram.

**Gate:** the kill test keeps every row (`scripts/smoke-databases.sh`), and production runs on the new mount.

### Phase 1: Shared crate

- `timba-runtime`: the oracle's helpers, versioned transactions with lookup tables, token instructions, Token-2022 extensions, Metaplex names and the missing RPC methods. Each encoder and decoder is checked against the TypeScript libraries byte for byte.

**Gate:** fixtures match, and random or truncated bytes never cause a panic.

### Phase 2: Record today's behavior

- Build fake Telegram, oracle, Solana RPC and WebSocket, Jupiter, price, trade and FixedFloat services. The containers reach them through `--add-host` and a test certificate authority, so the unchanged TypeScript image can be recorded.
- Script every command, button family, prompt, background job and internal endpoint, plus failures: lost responses, rate limits, restarts and duplicate updates.
- Run the scripts against the TypeScript image. Save the Telegram calls, transactions and final database rows as transcripts.
- Generate fixtures for wallets, callback data, formatting, error texts and the encrypted journal.

**Gate:** two TypeScript runs give the same transcripts. TypeScript line coverage under the scripts is measured, and each uncovered area has a fixture or a written reason.

### Phase 3: Foundation

- Port configuration, secrets, logging, the Telegram layer, sessions, all databases, formatting and errors.
- Add `serve`, `healthcheck` and `verify-state`, the Rust image and Rust CI.

**Gate:** Rust and TypeScript open each other's database files, and simple commands (`/help`, `/oracle`, `/settings`) pass their transcripts.

### Phase 4: Features

Wallet goes first, because the rest depends on it. Then games, swaps and services can run in parallel.

| Part     | Contents                                                                                                | TypeScript lines, about |
| -------- | ------------------------------------------------------------------------------------------------------- | ----------------------- |
| Wallet   | Balances, deposit, withdraw, tip, wrap, history, positions, key export                                  | 10,000                  |
| Games    | Create, join, refund, challenge, expiry, recovery, cards, lists, leaderboards                           | 14,300                  |
| Swaps    | Quotes, execution, sponsored fees, referral, token lookup, prices                                       | 7,000                   |
| Services | Faucet, buy alerts, finance, Lightning, chat defaults, Wrapped bridge, admin commands, fee sweeper, EVM | 8,300                   |

The 6,577 lines of `bot.ts` split across these parts.

**Gate for each part:** its transcripts pass, line and branch coverage are 100%, and no unexplained mutant survives. An independent review also covers money, recovery and concurrency.

### Phase 5: Cutover

1. Run the operations integration suite with the Rust image, on contract v0.2.0 and v0.3.0: `bun run test:integration --bot-image <image> --contract-version <version> --program <file>`.
2. Run crash tests in both directions: kill TypeScript in the middle of a creation and recover with Rust, then the reverse. Repeat for faucet, tip and Lightning.
3. No test bot, decided on 22 December 2026. The flows are tried by hand in step 7, right after the start and with the rollback ready.
4. On the server, run `verify-state` on copies of the production databases. Keys and data never leave the server.
5. Pause auto-update and stop the TypeScript bot. Telegram allows one poller per token, so there is no gradual rollout.
6. Back up `data/`, install the Rust Quadlet and start it.
7. Check `/balance`, `/oracle`, one small game, one tip, one withdrawal and one swap.

**Rollback:** stop Rust, reinstall the TypeScript Quadlet and start it on the same files. This stays possible until phase 7.

**Gate:** 14 days in production without a rollback or an unexplained payment difference.

### Phase 6: Wrapped service

- Port the web server, recap calculation and card images. The browser files stay.
- Start after the 2026 campaign ends, so live traffic is not disturbed.
- **Unknown:** which Rust library draws matching cards. The current one uses Skia, so test `skia-safe` first and compare the images.

**Gate:** the same accounts give the same totals, and card images match by pixel comparison and by eye.

### Phase 7: Remove the TypeScript

- Delete `src/`, `tests/`, the Bun files and the Stryker setup. Move `:main` to the Rust image.
- Update the README, the deployment guide, and the build and upgrade steps in the operations repository.

## Time

These are agent hours, not calendar days. The basis is the oracle port: about 53 minutes per 1,000 TypeScript lines, including tests and fixes. Phases 0 to 2 have no measured basis, so those are guesses.

| Phase              | Agent hours     | Runs on    | Waits for                          |
| ------------------ | --------------- | ---------- | ---------------------------------- |
| 0. Prepare         | 1               | mr         | Merge, then a production restart   |
| 1. Shared crates   | 3               | mr         | Protocol release, oracle merge     |
| 2. Record behavior | 6               | mr         | Phase 0                            |
| 3. Foundation      | 11              | mr         | Phases 1 and 2                     |
| 4. Features        | 41              | mr         | Phase 3                            |
| 5. Cutover         | 3, plus 14 days | mr, server | Server access and cutover approval |
| 6. Wrapped         | 2               | mr         | End of the campaign                |
| 7. Cleanup         | 1               | mr         | End of the 14 days                 |

Total: **about 70 agent hours**. With two or three agents in parallel, phases 0 to 4 take about 40 hours of elapsed time, plus the time PRs wait for a merge.

Mutation testing adds about 60 runner hours. The oracle has 2,942 mutants at about 18 seconds each, and the bot should have about four times as many. They run in parallel on GitHub Actions, not on mr.

## Open decision: contract v0.3.0

**Recommendation: upgrade mainnet to v0.3.0 before phase 4.** The upgrade tool exists in operations, and the integration suite already runs the TypeScript bot on v0.3.0. The Rust port could then skip the fee sweeper (763 lines) and the other v0.2.0 paths.

If the upgrade is not live when phase 4 starts, the port supports both versions. `timba-protocol` already does, so this does not block the work. Never do both cutovers in the same week: a failure would be hard to trace.
