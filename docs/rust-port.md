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

### Wallets and payments

The code is in `crates/timba-bot/src/wallet` and replaces `src/utils/wallet.ts` and its helpers.

- **An unclear send is never reported as "not sent".** After a timeout of one RPC and a refusal of the next one, `src/utils/wallet.ts` reports a failure, although the first RPC may have forwarded the payment. A user who tries again pays twice. The Rust wallet looks for the payment first, and otherwise says that the outcome is unknown.
- **Two equal payments are two payments.** TypeScript keeps a blockhash for 10 seconds. The same payment twice in that time is the same transaction, so the network runs it once and the bot reports it twice. The Rust wallet takes a new blockhash for the second one.
- A failure counts only when it is confirmed. TypeScript also believes a failure that one node only processed, which can belong to a fork.
- A failed status read never ends a confirmation. In TypeScript, it can replace "unknown outcome" with a common error.
- Other RPC providers are asked for the status of every payment, from the eighth second on. TypeScript does it for some payments.
- A payment that every RPC refused for its rate limit is reported as not sent.
- Token decimals come from the mint or are an error. `getTokenMetadata` guesses 6 when the mint cannot be read, and keeps the guess.
- Only a mint is read as a mint. `unpackMint` also reads a token account, with wrong numbers.
- A token account counts only when a token program owns it and it still belongs to the wallet. In TypeScript, one that only received SOL counts as existing, and then the transfer fails.
- Tokens that only reserve room for a transfer hook can be sent (PUMP, xStocks). TypeScript blocks them, although no hook runs.
- "Not enough tokens" and "Not enough SOL for fees" name the right shortage. TypeScript mixes them up for a failure of a token program and for a fee payer without an account.
- A payment that failed on the chain shows "❌ Transaction failed" instead of "Something went wrong", and a failed read no longer shows "Swaps temporarily unavailable".
- A partial unwrap creates its account again with the instruction that also accepts an existing account.
- An unwrap that a sponsor pays can be signed again once its transaction provably expired.
- The fee reserves for wrapping, small payments and games come from one estimate, which is kept for a short time.
- The tokens of a wallet come from one scan for each token program. TypeScript joins a list of known tokens, a discovery and a census.
- A name that could not be looked up is looked up again the next time. TypeScript keeps the failure.
- The key file of the oracle operator must be readable only by its owner, like the other keys. TypeScript accepts any permissions.
- A proof that a game creation never landed ends after 256 blocks. In TypeScript, one that ends exactly there starts again forever.
- Transactions of version 1 are read. Nodes refuse them to a client that asks for version 0, as all of `src` does, and most swaps on mainnet use version 1 now.
