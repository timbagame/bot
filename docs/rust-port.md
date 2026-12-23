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
- **Payments never stop halfway.** Start them with `app.tasks.spawn`, or with `app.tasks.run` when the update waits for the result, and never put them inside `select!` or `timeout`: dropping a future stops it. A timeout may only stop the waiting. Reads may be dropped.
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

- Unit tests live next to the code and use the fakes in `testing.rs`. No sockets, so tests can pause the clock. Only listeners on a websocket use a local one.
- Generate fixtures with Bun from the TypeScript code for anything where a byte matters. Commit the generator and the fixture.
- Aim for 100% line coverage of what you write, and make each test fail when its logic changes.
- Check before each push: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`.

## Deliberate differences

- Updates of one user run one after another, for every button. Messages in the name of a group or channel have an order of their own for each group or channel. Nobody waits for the updates of others: the work on one game has its own order.
- At most 20 updates of one user wait. The bot drops the updates after that, without an answer.
- The bot starts without an answer of Telegram: payments, swaps and games go on at once, and the polling asks who the bot is.
- An update that cannot be parsed is logged and skipped. In TypeScript it stops the polling.
- A stop waits up to 70 seconds for everything in `app.tasks`: the updates that still run, and payments in background jobs. Updates that wait in line end at once, and background jobs start with no other item. The process ends with an error when something still runs after that. The TypeScript bot waits for updates only, and ends without an error.

### Updates and answers

- When Telegram does not answer, a call ends within 50 seconds. Payment notices, swap results, claims and messages of games are sent later. The answer to a command is not: the user repeats the command.
- A rate limit of Telegram holds up the updates of one user for at most a minute, all waits of an update together. After that, the update goes on without the messages that Telegram refuses. Payment notices, swap results, claims and messages of games are sent later.
- A command, a press or an answer to a question that waited in line for more than 5 minutes does nothing. The same is true for what still waits when a stop starts. Its user reads that the bot skipped it, and should look at the last messages and the balance before the next try, because an earlier press on the same button can have done the work. The text comes only after Telegram knows that the bot has this update. Without that confirmation the bot says nothing and does nothing, because the update comes again after the next start. When the payment of a press or a command exists already, the bot adds no text. The move of a group is never too late.
- The 5 minutes are longer than the slowest work before an update. A swap takes up to 185 seconds when Jupiter answers in the last moment, the nodes are slow and the network never confirms. Telegram can hold up its messages for one minute more. A test measures this and compares it with the limit.
- Once a stop starts, the bot repeats no request to Telegram. What is stored goes on after the next start.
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

- Anonymous group admins and channels have no wallet: the bot asks them to write from their own account. The accounts that Telegram uses for them and for the posts of linked channels are nobody in particular, so they get no tip, no challenge and no wallet.
- A mention inside a word, for example `(@ana)`, removes its own word from the arguments. `src/utils/user-mention.ts` removes another word.
- A GIF for a chat setting is used once. In TypeScript, a second handler refuses the same message as a document.

### Wrapped

- The Wrapped post for a group is sent once, also after a lost answer. In TypeScript, the retries of `@grammyjs/auto-retry` can send it twice (`src/bot/wrapped-launch.ts`).

### Stores, texts and tokens

- `store/`: a failed database upgrade stops the start and changes nothing. TypeScript logs it and continues with the old columns.
- `store/`: a row with an unexpected value gives an error with its table and column. Lists for people skip and log it, lists of payments return it, and a single lookup or a sum of reserved money fails.
- `store/`: amounts between 2^53 and 2^63 stay exact. TypeScript rounds them.
- `store/games`: the clean-up deletes only finished games older than 30 days, with their challenges and messages.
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
- `prices`: a token without a price in the answer for a wallet is not asked for again one by one, and a failed request for many tokens is sent once more, but not after status 429.
- Wallet menus show a price of the last 10 seconds again without a request. When Jupiter does not answer, they show the last price of at most 10 minutes. No decision about money uses these prices.

### Services

- `/settings`: a default token that several tokens could mean is refused with that reason.
- `/settings`: the smallest buy for alerts is a decimal number with up to 9 places. TypeScript also reads other notations of `Number`.
- `faucets.sqlite` has two more tables: `faucet_commands` for the command that created a faucet, and `faucet_transactions` for the signed payments of claims. A commit there survives a power cut.
- `/faucet`: a command creates one faucet, also when its update comes twice. A faucet without a message ends after 6 minutes, because its command can come again for one minute and then wait in line for 5.
- `/faucet`: when a group becomes a supergroup, its open faucets get a new message there within a minute.
- `/faucet`: a payment without a result is sent again as the same transaction while it can land. Its claim is free again once the transaction provably expired.
- `/faucet`: after a day the bot only looks for such a payment and never sends it again. While the faucet is open, a missing transaction proves nothing, because nodes delete their history, so the claim stays reserved.
- `/faucet`: when the wallet of the person who collects cannot take the payment, only that claim ends. The faucet stays open.
- `/faucet`: a payment without a result stays reserved after the end of its faucet.
- Lightning deposits: a payment is complete when its finalized transaction raised the balance of the wallet by the amount of the order. A deposit that waits only for this does not need an answer of FixedFloat.
- Lightning deposits: dollars become sats with whole numbers, always rounded up.
- Lightning deposits: an update that Telegram refuses to show in the card is not tried again.
- Buy alerts: an alert is sent at most once to a chat, and not at all when Telegram delays it by more than 2 minutes.
- Buy alerts: a pool that DexScreener lists without its address is ignored.
- Buy alerts: a buyer is new only when none of their token accounts had the token.
- `/finance`: once the old history is complete, the bot looks for new fees every hour and before each report. A report says that the history is complete only when this worked within 10 seconds.
- `/finance`: a transaction that no node returns is read again later, and stops the history until then.
- `/finance`: a list shows the 10 most valuable tokens and says how many more there are. A token without known decimals shows its base units and has no value.
- `/finance`: the capital in the contract is the rent of its accounts, without the stakes of players in wrapped SOL.
- `/finance`: one request gets all prices of a report.
- `/status`: an RPC that does not answer shows a reason in the words of the bot, such as `answered 503`, and never the text of the node.
- `/status`: the callback answer queue and the heap are gone, because the Rust bot has neither.

### Messages of games

The code is in `crates/timba-bot/src/handlers/games`.

- Each chat gets the message of a new game, its last state and its result once, also after a rate limit or a restart. `game_message_deliveries.status` is `finished` once a chat has the result.
- A chat that could not get the last state of a game gets it later: the bot tries every 15 seconds for up to a day, also after a restart. It edits the message, and sends one only to a chat that has none. Each time, a chat gets one message, so that Telegram does not limit it. A chat that Telegram limits gets nothing before its time is over, and no other chat waits for it. The table `late_game_messages` of `games.sqlite` has these chats.
- A new game does not wait for Telegram, not even for a rate limit of its chat: players can join it and get their stakes back. The chat where somebody made it gets its message when Telegram works again, without a time limit, and also when the game is over by then.
- After each start, the bot draws the messages of all open games once more, because a process that ended at once may not have shown the last state.
- An open game changes at most every 5 seconds in each chat, and a busy chat does not hold back the others.
- A message lists as many players as Telegram accepts: 1024 characters below media, 4096 without media. Tags do not count.
- A name has up to 64 characters. A name that the last check before Telegram would take for a technical error is a link to the wallet.
- The bot asks Telegram for a name only when it does not know one, once in 15 minutes and for up to 5 seconds.
- A chat that refuses media gets the game as text.
- In chats that ask for join notices, a player without a name is a link to the wallet.
- When a group becomes a supergroup, its open games get one new message there with their next change or the next join from a list, because a supergroup numbers its messages anew. An answer of Telegram with the new ID counts like the update about it, so a message that was on its way at that moment also comes to the supergroup. Settings and messages that the supergroup already has stay then.
- When the bot stops after it sent a message and before it knows the number of it, it sends the message again.
- An edit that would change nothing is not sent, except once after a start. After the time of a game, its message stays until the end is known.

### New games

- One message creates one game. The message ID of the command is the key, also for the menu that the command opens.
- The bot remembers the token of a setup menu for 15 minutes after the last press. A menu that it no longer remembers creates no game and says that the setup expired, unless its game is already on its way.
- A setup menu takes presses and typed answers only from the person who opened it. The answer of another person gets a reply of its own, and the question stays open.
- When a menu cannot create its game, it comes back with all choices and with the reason. While Telegram does not take the menu, the bot tries again every 15 seconds, and a press on the old buttons does nothing.
- When the bot stops before a creation is saved, the message "Creating game…" says after the next start that the creation was interrupted. The table `creating_messages` of `games.sqlite` has these messages.
- When Telegram does not take the reason why a command made no game, the message "Creating game…" stays until it can say that the creation failed or was interrupted.
- Typed amounts are plain numbers such as `1.5`, `$10` and `10 USD`. Anything else is a mistake that the menu explains.
- A menu shows all digits of the stake.
- A game with SOL can use the SOL and the wrapped SOL of the wallet, so the menus count both. A balance that nobody can read stops no menu, because the creation checks it again.

### Joining and lists of games

- **The message of a game has every digit of the stake**, for example `1,299.99`, because it is what **Join** takes. It is short only when that hides nothing: `1k`, `1.5k`. This is so on both chains. The prize pool and the lists stay short.
- Two presses of one person on **Join** join once. A press within 7 seconds after the join does not replace the first answer.
- A player who joins from a list gets the message of the game in this chat first. A private game shows itself only in its own chat.
- **Refresh** and **Join** on a finished game redraw the message in this chat and tell nobody again who won.
- A game that nobody can read keeps its message, and the button says so.
- A private chat gets the exact reason why there is no new game. A group gets the kind of the problem, because the exact reason can tell what is in a wallet.
- A page of a list that no longer exists shows the last page. `/public SOL` also finds games with wrapped SOL.
- `/games` counts the players of other apps too. It leaves out a finished game without a result, and the amount of a token that it does not know.
- `/leaderboard` remembers for 30 minutes who is a member, but only after a clear answer of Telegram.
- A person without a known name is `Player` with the Telegram ID, and a wallet of another app is `Wallet` with its short address.

### Wallets and payments

The code is in `crates/timba-bot/src/wallet` and replaces `src/utils/wallet.ts` and its helpers.

- **A send is reported as failed only when no RPC can have forwarded it.** The wallet looks for the payment first, and otherwise says that the outcome is unknown.
- **Two equal payments are two transactions.** The second one takes a new blockhash.
- A failure counts only when it is confirmed. TypeScript also believes a failure that one node only processed, which can belong to a fork.
- A failed status read never ends a confirmation. In TypeScript, it can replace "unknown outcome" with a common error.
- Other RPC providers are asked for the status of every payment, from the eighth second on. TypeScript does it for some payments.
- A payment that every RPC refused for its rate limit is reported as not sent.
- An RPC has 3 seconds to take a transaction. Then the next RPC gets the same bytes, and the result counts as unclear, because the silent one can have sent them. A healthy RPC answers in less than a second (0.6 seconds for a simulation, in December 2026). A blockhash is good for 150 blocks, which mainnet makes in about 33 seconds.
- Token decimals come from the mint or are an error. `getTokenMetadata` guesses 6 when the mint cannot be read, and keeps the guess.
- Only a mint is read as a mint. `unpackMint` also reads a token account, with wrong numbers.
- A token account counts only when a token program owns it and it still belongs to the wallet. In TypeScript, one that only received SOL counts as existing, and then the transfer fails.
- Tokens that only reserve room for a transfer hook can be sent (PUMP, xStocks). TypeScript blocks them, although no hook runs.
- "Not enough tokens" and "Not enough SOL for fees" name the right shortage. TypeScript mixes them up for a failure of a token program and for a fee payer without an account.
- A payment that failed on the chain shows "❌ Transaction failed" instead of "Something went wrong", and a failed read no longer shows "Swaps temporarily unavailable".
- A partial unwrap creates its account again with the instruction that also accepts an existing account. The user pays the rent that the network asks for now out of the closed account, and keeps the rest. A sponsor pays only the network fee, and gets exactly that back.
- An unwrap that a sponsor pays can be signed again once its transaction provably expired.
- The fee reserves for wrapping, small payments and games come from one estimate, which is kept for a short time.
- The tokens of a wallet come from one scan for each token program. TypeScript joins a list of known tokens, a discovery and a census.
- A token without a name shows as its short mint (`cGfH…izuN`) in the wallet and in the token menus. TypeScript shows the first characters of the mint.
- A name that could not be looked up is looked up again the next time. TypeScript keeps the failure.
- The key file of the oracle operator must be readable only by its owner, like the other keys. TypeScript accepts any permissions.
- A proof that a game creation never landed ends after 256 blocks. In TypeScript, one that ends exactly there starts again forever.
- Transactions of version 1 are read. Nodes refuse them to a client that asks for version 0, as all of `src` does, and most swaps on mainnet use version 1 now.

### Wallet menus, tips and withdrawals

The code is in `crates/timba-bot/src/handlers/wallet`.

- A command or a confirm button pays once, also when its update comes again after a restart. `transaction-history.sqlite` has one more table for this, `wallet_payments`, with the claim and the progress of each payment. Other programs can ignore it. Finished rows are deleted after 7 days.
- After a restart, the bot finishes every payment that it claimed: it confirms what was sent, says "Not sent" when nothing was signed, and shows the result in the message that waits.
- When Telegram gives no answer to the message that announces a payment, nothing is paid, and a menu says "Not sent". When the user opened another menu there since, this comes in a new message.
- A payment without a result says that it is still confirming and links to its transaction. The message shows the result once the chain has one, for up to a day. After that, a transaction that no node knows proves nothing, because nodes delete their history: the message says that the result is unknown and asks the user to check before another payment. While no node answers, the bot looks again.
- The user reads only a result that is stored. When the database does not take it, the bot looks at the payment again later and tells the result then.
- An amount is a part of what a payment can use: the tokens in the associated account, unless their issuer froze them. The send menu also shows the whole balance.
- SOL for a new wallet must be at least the minimum balance of the network. The answer to a smaller amount names it.
- Two equal commands are two payments, each with its own transaction.
- A second press on a confirm button changes nothing. The message already shows the payment.
- `/tip` and `/withdraw` review the token before they pay. A token that the wallet cannot send is refused with the reason, and a warning (transfer fee, permanent delegate) is part of the result. The send menu gives the same reasons.
- `/withdraw max` reads the balance at that moment.
- An amount that does not fit is refused with its reason in the answer to the button.
- "MAX" for a wrap keeps the network fees, the rent of a new token account and the minimum balance that the network requires.
- Only the user who opened a wrap or an unwrap can confirm it.
- The message that starts a forum topic is not a message that `/tip` or a prompt answers.
- Positions: the cost moves with a token-to-token swap also when the decimals of a token are no longer known.
- The private key is only sent to the private chat of its owner. The bot first sends a message without the key, stores its place in the table `key_messages` of `transaction-history.sqlite`, and then edits the key into it. So it can delete every message with a key, also after a lost answer or a crash. It repeats the deletion while Telegram has a problem. A stop waits until the key was there for its minute and tries once, and the next start deletes what is left. When Telegram refuses it, for example because the user blocked the bot, each start tries it again for 30 days.

### Games

The code is in `crates/timba-bot/src/games`. It never writes to Telegram: menus get a `GameEvent` and draw it.

- **While the result of a join, a refund or a close is not known, the bot signs no second one.** The player reads that the join is still confirming.
- **The database knows what the chats have seen.** Players and results from the time of a stop or a lost connection reach the chat with the next look at the game. The database has a result before the chats see it, so no chat and no limit of open games waits for the chats of a finished game.
- `/internal/completed` takes the address of a game and a transaction. The result comes from the chain.
- When the network refuses a creation, its row and its request stay until the creator read the reason. Then the same menu can ask for the game again. After a stop in between, or when nobody could tell the reason, the chat reads that the creation failed.
- While the result of a wrap for a stake in SOL is not known, the wallet starts no second one.
- `games.sqlite` keeps every commit after a power cut (`synchronous = FULL`).
- Refunds wait about a minute after a start, until every payment from before it is on the chain or expired.
- The creator of a game can approve the refunds of players who joined with another app.
- A game that could not be settled is tried again after a pause, which grows from one minute to one hour.
- An outage of Telegram ends no recovery. The limit of one hour in `docs/game-creation-recovery.md` is only for a confirmed creation whose game the bot cannot read or save. The chat hears about a failed creation without a time limit. When the message "Creating game…" is gone, a new message says it, but not for failures that are more than two days old.
- No refund and no recovery waits for a chat. The ends of games reach their chats in tasks of their own.
- No refund, no close and no swap for their fees starts after the bot got a stop.
- The daily clean-up first settles games that are on the chain and not open in the database. `close-orphaned-games` does the same and prints how many games it closed. It needs a stopped bot, because only one process at a time can swap tokens for the fees of a refund.
- Recovery shows a new game as soon as it is on the chain, also when it already waits for the oracle. A game that ended before its chat saw it is shown with its end.
- The decision of an operator about a creation stays in the database as a record.
- A new game saves the name of its creator, like a join does for a player.
- The answer that a challenge is for others comes at once, without a read of the chain.
- The bot follows the RPC that it uses now: after a change it listens there, and looks at all open games again.

### Games on the EVM chain

The code is in `crates/timba-bot/src/handlers/evm`. It runs only with `EVM_BOT_CONFIG_FILE`. Both versions read and finish the actions of each other.

- **A new transaction never gets the nonce of an earlier one.** When a node is behind the last transaction of a wallet, the action waits. The database keeps the last nonce, so this is also true after a restart.
- **A wallet does not wait for ever.** When all nodes say for ten minutes that the nonce is used, and none has a receipt, the action ends and the bot never signs it again. A new game that is on the chain counts as created. Otherwise the user reads that the result is unknown, with the hash of the transaction and the game, and what to check before the next try. An approval pays nothing, so without its receipt the action just fails. In the database this is the phase `failed`.
- The receipt of any node counts. The node that has it also counts its confirmations.
- A transaction pays at most twice the base fee and the priority fee, so that it still gets into a block when the base fee doubles. The network returns the rest. A chain without a base fee has a reserve of a fifth, as in TypeScript.
- The buttons of a game work as long as the game does, however old its message is. The button of a withdrawal works for five minutes.
- Transactions and messages have a job each, so a pause of Telegram does not hold up a transaction.
- An action has two minutes for each transaction that it signs. For a withdrawal they start with its confirmation.
- `/withdraw` without a token uses the network of the chat.
- `/withdraw` refuses an address whose upper and lower case do not match its checksum.
- A command that arrives twice makes one proposal. The second time, the proposal gets its buttons again.
- `/invite` takes the ID of a game in upper or lower case. The bot saves an invitation only with the end that it asked for.
- The network and the token of a group move with it when it becomes a supergroup.
- The answer to a command points to it, also after the user chose the chain of its token.
- A command stays on the chain where it ran first. A later answer to the question for its token does not change that.
- An edit that Telegram refuses for good is not tried again. The answer to a confirmed withdrawal does not depend on the edit of its buttons.
- A menu that could not be drawn after a typed answer keeps the answer.
- The bot looks at a game with an unknown token again after 30 seconds. It asks for the tokens only when it has a message to show.

### Swaps and the fee sweeper

The code is in `crates/timba-bot/src/handlers/swaps`. It replaces the swap part of `src/bot.ts`, `src/utils/swap-manager.ts`, `jupiter.ts`, `swap/` and `src/services/fee-sweeper.ts`.

- **A swap keeps the mints of both tokens from the pick to the end.** Its buttons carry the ID of the pick or of the quote, and only the user who opened the menu can use them.
- **A quote is confirmed once**, also when the press comes twice. `swaps.sqlite` is a new database with the swaps that are not finished. A row holds the signed transaction before it is sent.
- After a restart, and then every minute, the bot looks up each open swap. It writes the result in the message that waits and in the history.
- An open swap that is older than a day is only looked up. A transaction that no node knows then proves nothing, so the message says that the result is unknown, and the bot stops looking. While no node answers, it looks again.
- A signed swap that Jupiter does not send is sent by the bot. The chain decides whether a swap worked, not the answer of Jupiter.
- When the result is not known yet, the message says so and links to the transaction. It offers no new try until the chain has the result.
- Before the bot signs a transaction of Jupiter, it checks the fee payer, the signers, the network fee and the blockhash. A simulation must show that the wallet that swaps loses at most what the quote named, and gets at least the least amount. When it pays for the network itself, it may also lose the network cost of the quote and 5,000 lamports more.
- A quote does not name every new account that a swap opens for others, such as the fee account of a pool. A user who pays for the network also pays these deposits, when the simulation shows the accounts. All costs together stay within `JUPITER_MIN_SOL_BALANCE_LAMPORTS`. SOL that was at the address of such an account before counts as paid.
- **The instructions of a swap limit it too**, because the chain can change after the simulation. The bot knows each instruction that a swap needs, and refuses all others:
  - the settings of the compute budget;
  - SOL of the user for its own wrapped SOL, up to the amount of the swap;
  - the loan of the operator and its repayment, when the operator pays for the network;
  - `SyncNative`, and the end of a token account whose SOL goes to the user;
  - new token accounts of the user, and new ones of others within the deposits above;
  - one swap through Jupiter or OKX, whose own limit is at least the least amount of the quote. It must name the token accounts of the user, and sell at most the amount.
- When the bot does not sign a transaction because of what it does, it asks once more for a swap through Jupiter's own program. The price that the user confirmed counts there too.
- The operator signs only for Jupiter's own program. So do the swaps that no user confirms.
- The wallets use only the associated token accounts of the user. A swap may not name the program of the games or the referral program of Jupiter. Other accounts that give power to a wallet, such as a stake or a mint, stay as they are.
- When the operator pays for the network, the bot always asks for the instructions of the swap and puts the transaction together. The operator lends the user 0.005 SOL, the user swaps and pays for all new accounts, and then the user repays the loan and the network fee. This is one transaction, so all of it happens or nothing.
- **In a transaction that the bot puts together, the accounts for tokens on the way cost nothing.** When the swap opens such an account for the user and leaves it empty, the same transaction closes it and the rent goes back. An account that the user had before stays open.
- The bot offers a price only when the whole transaction fits: at most 1,232 bytes and 64 accounts. For a route that is too large, it asks once more for one with at most 54 accounts and 960 bytes. If that is too large too, there is no route.
- **The instructions alone limit what the operator pays there.** The bot signs only with one loan to the user before the swap, of at most 0.005 SOL, and one repayment after it, of exactly the loan and the network fee. No other instruction may name the operator. So the operator can only pay the network fee of a transaction that fails, and that fee is at most `JUPITER_MIN_SOL_BALANCE_LAMPORTS`.
- For such a swap, the user pays the usual fee of 1% and the exact cost of the network and of new accounts. The amounts of the quote are without this cost. A swap that needs more than the loan for new accounts is refused.
- After three such swaps of a user that failed on the chain within a day, the operator pays for the next one when the first failure is a day old. A swap also counts while it is on its way. The bot keeps this in memory.
- The last valid block of Jupiter counts up to 300 blocks after the newest one.
- Three swaps have no user who confirms the price: the ones of the fee sweeper, of `sweep-to-sol`, and for the SOL of a game. They must give at least 90% of the value of the tokens by the last prices, after the network fee and all deposits. The SOL for a game must also be there after these costs. Tokens without a price are not swapped.
- When only the costs keep the swap for a game below these 90%, the bot swaps more of the spare tokens: for about 15 times the costs. The 90% count for that swap too. A wallet that pays for the network itself learns only from the simulation what an exchange opens for itself. There the bot does not try a larger amount.
- A confirm gets a new order. It runs only when the new order gives at least the least amount that the user saw.
- Orders name `excludeRouters=jupiterz,dflow`. Without `jupiterz`, the network fee always comes from a wallet of the bot and the signature is known before the swap is sent. The instructions of `dflow` do not say which token their limit is about. Orders for the operator and orders that no user confirms also exclude `okx`.
- The own swaps of the operator name `excludeDexes=Manifest`, because the payer also pays when a market of this exchange needs more space.
- With less than 0.01 SOL, the operator still pays for the network of its own swaps. Jupiter would pay and sign last, so the bot asks for the instructions of the swap and puts the transaction together.
- The same rule for the SOL that must stay in the wallet applies to swaps of every size. `JUPITER_GASLESS_MIN_TRADE_USD` has no effect.
- A missing token account is part of the swap. There is no transaction for it before the swap.
- A quote can be confirmed for 2 minutes. Later, the message says that it expired and has a button back to the amounts. The buttons of a pick work for 15 minutes.
- A quote shows its price impact when it costs 1% or more.
- An amount that leaves too little SOL for the fees is refused with that reason.
- After a swap that fails, the message has the reason, and the answer to the button is empty.
- The end of a swap whose result was not known, or that did not start, comes in a new message when someone used the menu since.
- Another menu closes the question for an amount or a token.
- SOL for the fees of a game comes from one swap. While its result is not known, the wallet starts no second one. When its row cannot be read, the signature and the time of the row decide: after a day the transaction can no longer arrive.
- The fee sweeper asks for a new price of SOL in each run and compares it with the last one that the bot had. Without a new price, or after a change above `FEE_SWEEP_SOL_PRICE_MAX_DRIFT_RATIO`, it swaps nothing. `FEE_SWEEP_SOL_PRICE_MAX_AGE_MS` has no effect. `sweep-to-sol` follows the same rule.
- Swap fees are claimed for up to 3 tokens in one transaction, without a lookup table. A transaction that fails does not stop the others.

## Operation

- `timba-bot` runs the bot, `timba-bot healthcheck` is the health probe, and `timba-bot --help` lists the commands that replace `scripts/`.
- The image has the user, the directory and the databases of the TypeScript image. Its Quadlet needs `HealthCmd=["timba-bot","healthcheck"]`.
- `scripts/check-rust-coverage.py` fails when a line of `crates/*/src` never ran. `scripts/rust-mutants.sh` changes the lines of a branch and lists what no test noticed.
