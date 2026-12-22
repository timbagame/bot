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

- Updates of one user run one after another, for every button.
- An update that cannot be parsed is logged and skipped. In TypeScript it stops the polling.
- A stop confirms the last updates with Telegram. In TypeScript, a stop that cuts off this request makes Telegram send them again after the start, so a button can run twice.
- A stop waits up to 70 seconds for everything in `app.tasks`: the updates that still run, and payments in background jobs. The process ends with an error when something still runs after that. The TypeScript bot waits for neither: `stop()` of `@grammyjs/runner` ends with the polling, and then `src/bot.ts` exits, so a payment can stop halfway.

### Updates and answers

- After an outage, polling tries again within 60 seconds. In TypeScript, the wait grows up to an hour (`@grammyjs/runner`).
- A start that fails, a polling that Telegram refuses (401, 404, 409) and a background job that dies end the process with an error, so systemd starts it again. In TypeScript, the process stays up and does nothing.
- An unknown detail in an update no longer costs the whole update. Only the parts that the bot uses must have the right type.
- A menu names a topic only in a forum. `src/utils/menu-response.ts` also names one for replies in a normal group, which have a thread ID but no topic.
- An error after the press was already answered is a reply that only its user sees. In TypeScript, nobody sees it.
- Buttons of old versions stop their spinner without a text. In TypeScript, the spinner runs until Telegram gives up.
- Every button and command that fails tells its user. In TypeScript, some have no error handler and stay silent.
- "Cancel" under the private key warning works. In TypeScript, its button (`settings`) has no handler.
- Rate limits longer than 65,535 seconds are understood.

### People

- Anonymous group admins and channels have no wallet: the bot asks them to write from their own account.
- A mention inside a word, for example `(@ana)`, removes its own word from the arguments. `src/utils/user-mention.ts` removes another word.
- A GIF for a chat setting is used once. In TypeScript, a second handler refuses the same message as a document.

### Wrapped

- The Wrapped post for a group is sent once, also after a lost answer. In TypeScript, the retries of `@grammyjs/auto-retry` can send it twice (`src/bot/wrapped-launch.ts`).

## Operation

- `timba-bot` runs the bot, `timba-bot healthcheck` is the health probe, and `timba-bot --help` lists the commands that replace `scripts/`.
- The image has the user, the directory and the databases of the TypeScript image. Its Quadlet needs `HealthCmd=["timba-bot","healthcheck"]`.
- The Quadlet also needs `StopTimeout=80`. Podman otherwise kills a container 10 seconds after the stop signal, while the bot may still wait for a payment. The TypeScript bot has the same limit today.
- `scripts/check-rust-coverage.py` fails when a line of `crates/*/src` never ran. `scripts/rust-mutants.sh` changes the lines of a branch and lists what no test noticed.
