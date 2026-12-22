# Porting the bot to Rust

Rules for everyone who ports a part. The goals, risks and phases are in [rust-rewrite-plan.md](rust-rewrite-plan.md).

## What a port is

Same behavior for users, databases, buttons and services. Not the same code. Read the TypeScript module, its callers and its tests, then write the Rust you would write from scratch. Drop what only served the old shape: `__test_` hooks, singletons, dependency bags, defensive checks for impossible types.

- Keep every user-visible text, number format, command, button and callback format exactly.
- Keep every table, column, stored value and pragma. Both versions open the same files.
- Do not copy a bug. Fix it in Rust, and add it to **Deliberate differences** below with the file and the effect. When money can be lost in the running TypeScript bot, report it at once.
- When the TypeScript matches on an error message, decide from a typed error instead.

## Shape

- `App` holds the shared services. Handlers are `async fn(ctx: &Ctx, ...) -> anyhow::Result<...>`. No global state.
- A feature is a module with its own `State` struct in `App`. Other features call its functions, never its fields.
- `router.rs` decides who handles an update. The order equals the TypeScript registration order.
- One thread runs everything, so code between two `await` points is atomic. Re-check state after every `await`.
- **Payments never stop halfway.** Start them with `app.tasks.spawn`, and never put them inside `select!` or `timeout`: dropping a future stops it. A timeout may only stop the waiting. Reads may be dropped.
- Save a signature before sending the transaction. After an unclear answer, find out what happened before trying again.
- Amounts are integers (`u64`, `u128`) in base units. Use `f64` only for prices and for text that the TypeScript bot computes with `Number`.
- Only `UserError` text reaches users. Log other errors with `{error:#}` and show the generic message. Never log a URL, token, key or mnemonic.
- Keys: a function gets a signer for one user, never the mnemonic.

## Code

- No `unwrap`, `expect`, panicking index or `allow` outside tests. Untrusted input must not panic.
- No em dashes in new text, comments or docs. Comments explain why, not what.
- Small public surface, no unused code, no speculative options.
- New dependencies need a current version without advisories, and an entry in the root `Cargo.toml`.

## Tests

- Unit tests live next to the code and use the fakes in `testing.rs`. No sockets, so tests can pause the clock.
- Generate fixtures with Bun from the TypeScript code for anything where a byte matters. Commit the generator and the fixture.
- Aim for 100% line coverage of what you write, and make each test fail when its logic changes.
- Check before each push: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`.

## Deliberate differences

- Updates of one user run one after another for every button. In TypeScript, wallet and deposit buttons are registered before the ordering middleware and can overlap.
- An update that cannot be parsed is logged and skipped. In TypeScript it stops the polling.
- A stop confirms the last updates with Telegram. In TypeScript, a stop that cuts off this request makes Telegram send them again after the start, so a button can run twice.
- Everything that a stop must wait for runs in `app.tasks`: updates and payments in background jobs. The TypeScript bot waits for updates only.
- `store/`: a failed database upgrade stops the start and changes nothing. TypeScript logs it and continues with the old columns.
- `store/`: a row with an unexpected value gives an error with its table and column. Lists for people skip and log it, lists of payments return it, and a single lookup or a sum of reserved money fails.
- `store/`: amounts between 2^53 and 2^63 stay exact. TypeScript rounds them.
- `store/games`: the clean-up deletes only finished games older than 30 days, with their challenges and messages. TypeScript also deletes unfinished games, so the bot forgets a game that can still need a refund.
- `store/games`: saving a wallet without a name keeps the stored name. TypeScript erases it.
- `store/games`: the recent games of a player without a saved wallet include the games they joined.
- `store/games`: player statistics follow the rules of the leaderboard, and their sums cannot overflow.
- `store/lightning`: an order that the current API secret does not open is an error of that deposit only. In TypeScript one such order stops the checks and the messages of all deposits.
- `store/lightning`: a deposit that changes while its message is edited gets another edit. TypeScript marks the new state as shown.
- `store/evm`: an unreadable pending action blocks its wallet, not the other wallets.
- `amounts`: percentages are exact. TypeScript multiplies with `Number`, so 29% of 100 units gives 28.
- `amounts`: a payment can be larger than 2^53 base units. TypeScript refuses such an amount, and "max" can be off by the rounding of `Number`.
- `keyboards`: a keyboard has no empty rows. grammY sends an empty last row, which Telegram ignores.
- `setup`: suggested stakes have no more decimals than the token. In TypeScript the button of such a stake leads to an amount that the game refuses.
- `setup`: the button of a minimum below 0.000001 works. TypeScript writes that amount with an exponent, which no handler reads.
- `game_text`: token names of a running swap cannot add HTML.
- `tokens`: an address is never read as a ticker, and a ticker prefers known and verified tokens.
- `tokens`: when the default token of a chat is not readable, the command fails.
- `tokens`: without the decimals from the chain there is no token.
- `tokens`: a chat whose default token is SOL can start games without naming it. TypeScript refuses them.
- `tokens`: after an error, the list of verified tokens is read again within 10 minutes. TypeScript waits 6 hours when it has an older list.
- `prices`: a token without a price in the answer for a wallet is not asked for again one by one, and a failed request for many tokens is sent once more.
