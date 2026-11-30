## Scope

Catch the open StrykerJS mutants in the "evm" group of Issue #451. The ledger rows on checkpoint `5d5fd87` were:

| File | Open | Not measured | Source changed |
|---|---:|---:|---:|
| `src/evm/bot.ts` | 311 | 304 | 7 |
| `src/handlers/lightning.ts` | 196 | 185 | 11 |
| `src/handlers/faucet.ts` | 140 | 139 | 1 |

This PR changes these three source files, plus tests and test helpers. To fix the faucet alert bug, it also changes 1 line in `src/bot.ts` (the faucet wiring) and adds an option to `safeAnswerCallbackQuery` in `src/utils/context-helpers.ts`. PR #460 and PR #462 also edit `src/bot.ts`, so a merge conflict on that one line is possible.

This PR does not change `scripts/stryker-ignorers.mjs`, `stryker.conf.mjs`, `package.json`, `bun.lock` or `.npmrc`. Each change is a test that kills a mutant, a rewrite that keeps behavior, a listed bug fix with a test that fails on `main`, or a named exclusion with an exact reason.

Part of #451

## Changes

### Faucet

1. `refactor(faucet)`: remove checks that no input can change.
   a. `parseRequestedUsd` takes the split words, which contain no spaces, so it does not trim again.
   b. The bot-initiation check is a 403, and the error-code check already covers it.
   c. The reconcile run is still the stored run when it settles, so the second lookup is removed.
   d. The processing refusal answers before the message table is read.
   e. The callback match always has its group, so the fallback is removed.
2. `test(faucet)`: add `tests/faucet.mutants.test.ts`. It tests requests, amounts, refusals, reconciliation, callbacks and error causes through the public handler.
3. `fix(faucet)`: show faucet refusals as alerts (see **Bugs fixed**). `safeAnswerCallbackQuery` takes a new `showAlert` option, and the faucet wiring in `src/bot.ts` passes it. Answers without the option send the same payload as before. Tests: `tests/bot-faucet.flows.test.ts` (through the bot) and `tests/context-helpers.test.ts` (both answer paths of the helper).

### Lightning

4. `refactor(lightning)`: the client, store and service exist together or not at all, so one nullable backend object replaces three separate checks. The private-chat check returns the owner. The test harness moves to `tests/helpers/lightning-harness.ts`, and `tests/lightning-handler.test.ts` uses it.
5. `refactor(lightning)`: add one named exclusion on the deposit polling skip check, because deposit rows are never deleted (see **Disable audit**).
6. `test(lightning)`: add `tests/lightning.mutants.test.ts`. It tests the deposit menus, invoices, polling, message edits and refusals.

### EVM bot

7. `refactor(evm)`: read command words with one `words` helper (`text.match(/\S+/g) ?? []`). Share the Solana and metadata lookups in `findSolana` and `findMetadata`. Take only text updates in the routing middleware (`bot.on("message:text")`).
8. `refactor(evm)`: move the EVM bot test harness to `tests/helpers/evm-bot.ts`, without `as any`. `src/evm/bot.test.ts` imports it. Two existing assertions (`src/evm/bot.test.ts:236` and `:781`) now use `toStrictEqual`, because `toEqual` ignores trailing `undefined` entries.
9. `fix(evm)`: show "none" when a deployment has no default token (see **Bugs fixed**).
10. `test(evm)`: add `tests/evm-bot.mutants.test.ts` with about 67 tests that send Telegram updates through the bot:
   a. registration identity, a config address mismatch and the oracle token file mode
   b. token choice: labels, anchors, another chat, inline messages, replays, no Solana dispatcher, extra spaces and the defaults
   c. routing with no Solana resolver and while metadata is down, base58 cases and ETH withdrawals
   d. replays of `/balance` and `/invite`, and the network and token settings
   e. withdrawals: exact buttons, replays, amounts `.5`, `1.` and `1e3`, anchors, another chat, cancel then confirm, and another user's pending action
   f. the wallet keyboard and balances
   g. game commands: defaults by game type, the minimum cap, public games, invite spacing and a one-player giveaway
   h. game setup: game type, id, kind, edit text, the Public toggle, and no repeat after a crash
   i. game buttons: an unknown action, a giveaway close and a private refund
   j. the refresh loop: silent done actions, a mixed-case token, an unknown token, the open, closed and winner statuses, the warning boundary, and `unref` and `clearInterval`
11. `refactor(evm)`: keep each exclusion off killable mutants.
   a. The `ewithdraw` handler and the `evm` callback use destructuring defaults (`amountText = ""`, `operation = ""`) and no longer have checks that exist only for the types.
   b. The `"Invalid action"` throw is on its own line, so its exclusion covers only the message.
   c. Remove the exclusion on `gameType === 0 ? 2 : 1`, and add the test "a giveaway can be for one player, and a coinflip cannot".
   d. Remove the ConditionalExpression exclusions where the other variant can be killed. A Stryker rerun confirms that every killable variant on an excluded line is killed.
12. `fix(evm)`: refuse a withdrawal while the wallet is busy (see **Bugs fixed**).
13. `test(evm)`: clean up the EVM harness after a failed registration (from the agent review, see **Review**). `createEvmHarness` restores the `setInterval` spy in a `finally` and deletes its temporary folder when registration fails. The config writer is shared as `writeEvmConfig`. The two refused-registration tests now check that `setInterval` is restored and the folder is gone.
14. `fix(evm)`: close the database when the EVM bot fails to start (see **Bugs fixed**).

## Bugs fixed

Each fix has a test that fails on `main` and passes on this branch.

1. **The token menu showed "undefined" as the default token.** With an empty token list, the menu said "Default token on Anvil: undefined". It now says "none" (`...?.symbol ?? metadata.tokens[0]?.symbol ?? "none"`). Test: "a deployment without tokens shows none as the default token" in `src/evm/bot.test.ts`. On `main` it receives "undefined".
2. **A withdrawal from a busy wallet sent a proposal without buttons.** While the user had a pending action (for example an unconfirmed game), `/withdraw` sent "Withdraw 1 ETH on Anvil to ...?" and then "Use /withdraw ADDRESS AMOUNT TOKEN in private chat." `EvmBotStore.add` refuses a new action for a busy wallet, so the buttons were never added. `/withdraw` now checks the wallet before it sends the proposal, and it replies "Your Anvil wallet still has a transaction awaiting confirmation." This is the reply the game commands already give. Another user's pending action does not block a withdrawal. The "Wallet busy" check on the confirm button stays. Test: "a busy wallet cannot propose a withdrawal" in `src/evm/bot.test.ts`. On `main` it receives the usage reply.
3. **Faucet refusals showed as a short toast and not as an alert.** `src/bot.ts` wired the faucet with `answerCallback: (ctx, text) => safeAnswerCallbackQuery(ctx, text)`, which dropped the alert flag. The faucet passes `true` for a stale claim button and for refused claims and cancels (`src/handlers/faucet.ts:448`, `:472`, `:582`), but users saw a toast that closes by itself. `safeAnswerCallbackQuery` now takes `{ showAlert }`, and the wiring passes it. Other answers, such as "Faucet cancelled.", stay toasts. Test: "faucet refusals show an alert, and other answers a short notice" in `tests/bot-faucet.flows.test.ts`. On `main` the answer has no `show_alert`.

4. **A failed EVM bot start left its database open.** `registerEvmBot` opened the store and then read the wallet mnemonic and the oracle token file. When either read failed, the error left the SQLite handle open. `registerEvmBot` now closes the store and rethrows the same error. In production this error stops startup, so the effect was limited to callers that catch it, such as tests. Test: "a failed registration closes its database" in `tests/evm-bot.mutants.test.ts`. It checks that the WAL file is gone after the refusal. On `main` the WAL file stays.

## Changed-code mutants

The CI mutant job on `a688599` says "258 of 259 changes caught by a test." It lists one survivor: `src/evm/bot.ts:580:11-580:33` `ConditionalExpression → "false"`.

The local run of `bun run scripts/mutants.ts diff origin/main` on `a688599` gives the same result: 476 killed, 2 survived, 0 timeouts, 0 no coverage. It also counts `src/handlers/lightning.ts:195` as survived, but does not list it as a changed line.

| File | Killed | Survived |
|---|---:|---:|
| `src/evm/bot.ts` | 228 | 1 |
| `src/handlers/faucet.ts` | 60 | 0 |
| `src/handlers/lightning.ts` | 168 | 1 |
| `src/utils/context-helpers.ts` | 18 | 0 |
| `src/bot.ts` | 2 | 0 |

Both survivors are equivalent. The table below gives the reasons.

### All survivors in scope after this PR

| Location | Mutant | Why it is equivalent |
|---|---|---|
| `src/evm/bot.ts:268` | `!token` → `false` | `token.address` throws in the same try, and the catch gives the same answer. |
| `src/evm/bot.ts:289` | `!ctx.from` → `false` | `ctx.from.id` throws on the next line, and every caller handles both errors the same way. |
| `src/evm/bot.ts:486` | `gameType === 0 ? 2 : 1` → `false` | `validateGameDraft` refuses a one-player coinflip, and the catch sends the same usage. |
| `src/evm/bot.ts:490` | `!inferred.ok` → `false` | `validateGameDraft` refuses a missing player count, and the catch sends the same usage. |
| `src/evm/bot.ts:580` | `decimals === undefined` → `false` | `parseTokenAmount` calls `assertDecimals`, which throws in the same try, and the catch sends the same usage. |
| `src/evm/bot.ts:665` | `data.gameType === 0` → `true` | A giveaway creator can close every time the first player can refund. |
| `src/handlers/lightning.ts:195` | `message.messageId` → `true` | `respondWithMenu` gives a null id only for a sent message without `message_id`. The Bot API always sets it, and edit targets carry a number from the callback message or from `createMessageEditAdapter`. |
| `src/handlers/faucet.ts:101` | `seen.add(error)` removed | Timeout, which Stryker counts as detected. An error that is its own cause recurses until the stack overflows, and that is slow under instrumentation. This PR does not change the line. |

## Review

- [ ] **Agent review**
- [ ] **User-like check**

### Agent review on `121ebff`

The agent review found no blocker and one nit.

1. **Nit:** `tests/helpers/evm-bot.ts:113` and `:136`. `createEvmHarness` replaced `globalThis.setInterval` before `registerEvmBot` and restored it only when registration succeeded. The two tests that expect registration to fail ("deployment mismatch" and "EVM oracle API token") left `setInterval` stubbed for the rest of the file. They also left the temporary folder and the SQLite database open.
2. **Fix:** `cab7c43` restores the spy in a `finally` and deletes the folder when registration fails. The two tests now check both. With the old harness, both tests fail.
3. The open database came from `registerEvmBot` itself, not from the harness: the store opened before the token file read failed, and nothing closed it. `a688599` closes the store in `registerEvmBot` (bug 4 in **Bugs fixed**). For the deployment mismatch, `EvmBotStore` already closed its own database.

### Areas that need a careful look

1. The Lightning backend rewrite (`82c39eb`): one nullable object replaces three checks. Deposits, polling and refusals are tested through the handler.
2. The EVM routing middleware now listens to `message:text` only. Non-text messages already passed through without action.
3. The faucet refactor (`302bbd4`) removes checks that no input can change. The commit message gives the reason for each one.
4. The busy-wallet check in `/withdraw` runs after the input checks, so bad input still gets the usage reply. A replay of an old `/withdraw` update while the wallet is busy now gets the busy reply, and not the old proposal again.
5. `safeAnswerCallbackQuery` with `showAlert` sends an object (`{ text, show_alert: true }`). The throttled queue (`useQueue`) and the late-answer fallback ignore `showAlert`. The faucet uses neither.

## Disable audit

This PR adds 25 `// Stryker disable next-line` comments. They hide 30 mutants: 29 in the EVM bot and 1 in Lightning. Each comment names its mutators and the exact reason. No comment lists a mutator that has a killable variant on the same line. A Stryker rerun on `2557f7d` confirmed this. The faucet file has no new disables; its 6 ignored mutants are already on `main`. The changes after that run add no disables.

| Line | Code | Mutators hidden | Reason | Verdict |
|---|---|---|---|---|
| `src/evm/bot.ts:166` | `tokens[0]?.address` | OptionalChaining | `evm` was found in `tokens`, so `tokens` has a first entry. | Equivalent |
| `src/evm/bot.ts:268` | `throw new Error("Unsupported token")` | CallExpression, StringLiteral | Without the throw, `token.address` throws in the same try, and the catch gives the same answer. | Equivalent |
| `src/evm/bot.ts:289` | `throw new Error("Missing user")` | CallExpression, StringLiteral | Without the throw, `ctx.from.id` throws on the next line, and every caller handles both errors the same way. | Equivalent |
| `src/evm/bot.ts:340` | `"Insufficient token balance"` | StringLiteral | The setup catch sends the same answer for every error. | Equivalent |
| `src/evm/bot.ts:363` | `ctx.chat?.type` | OptionalChaining | Without a chat, `ctx.reply` below throws too. | Equivalent |
| `src/evm/bot.ts:428` | `ctx.message?.external_reply` | OptionalChaining | Only a channel post arrives here without a message. It has no sender, so `user(ctx)` throws in the same try. | Equivalent |
| `src/evm/bot.ts:467` | `"Invalid token"` | StringLiteral | The catch sends the same usage for every error. | Equivalent |
| `src/evm/bot.ts:490` | `throw new Error(inferred.error)` | CallExpression | `validateGameDraft` refuses a missing player count too, and the catch sends the same usage. | Equivalent |
| `src/evm/bot.ts:549` | `"Invalid invitation"` | StringLiteral | The catch sends the same usage for every error. | Equivalent |
| `src/evm/bot.ts:563` | `ctx.chat?.type` | OptionalChaining | Commands always arrive with a chat. | Equivalent |
| `src/evm/bot.ts:566` | `amountText = ""`, `recipientText = ""` | StringLiteral | A missing amount or address fails the checks below either way, and the catch sends the same usage. | Equivalent |
| `src/evm/bot.ts:571` | `symbol?.toUpperCase()` | OptionalChaining | Same reason as line 566. | Equivalent |
| `src/evm/bot.ts:574` | `symbol?.toLowerCase()` | OptionalChaining | Same reason as line 566. | Equivalent |
| `src/evm/bot.ts:577` | `token?.decimals` | OptionalChaining | An unknown token throws here too, in the same try. | Equivalent |
| `src/evm/bot.ts:580` | `throw new Error("Unknown token")` | CallExpression, StringLiteral | `parseTokenAmount` refuses a missing decimals count too. The check narrows the type. | Equivalent |
| `src/evm/bot.ts:583` | `"Invalid amount format"` | StringLiteral | The catch sends the same usage for every error. | Equivalent |
| `src/evm/bot.ts:588` | `"Invalid amount"` | StringLiteral | The catch sends the same usage for every error. | Equivalent |
| `src/evm/bot.ts:620` | `operation = ""`, `value = ""` | StringLiteral | Both groups always take part in a match. The defaults only narrow the types. | Equivalent |
| `src/evm/bot.ts:627` | `ctx.chat?.id` | OptionalChaining | Without a chat, `ctx.chat.id` throws in the same try, and the catch sends the same alert. | Equivalent |
| `src/evm/bot.ts:631` | `"Unavailable withdrawal"` | StringLiteral | The catch sends the same alert for every error. | Equivalent |
| `src/evm/bot.ts:638` | `"Wallet busy"` | StringLiteral | The catch sends the same alert for every error. | Equivalent |
| `src/evm/bot.ts:647` | `"Invalid action"` | StringLiteral | The catch sends the same alert for every error. | Equivalent |
| `src/evm/bot.ts:674` | `"Action unavailable"` | StringLiteral | The catch sends the same alert for every error. | Equivalent |
| `src/evm/bot.ts:678` | `"Invitation required"` | StringLiteral | The catch sends the same alert for every error. | Equivalent |
| `src/handlers/lightning.ts:397` | `store.get(deposit.id)?.messageId` | OptionalChaining | Deposit rows are never deleted, so this row exists. | Equivalent |

## Evidence

Full Stryker runs (`nice -n 10 bun x stryker run --mutate <file>`). The baseline is `851c7f0` (`origin/main`). The EVM and Lightning results after the change are from `2557f7d`. The faucet result is from the run after `9403ad7`; the faucet handler did not change after that run. The bug fixes after `2557f7d` are covered by the changed-code check above.

| File | Before: killed / open / ignored | After: killed / ignored / left |
|---|---|---|
| `src/evm/bot.ts` | 803 / 184 / 1 | 894 / 30 / 6 survived |
| `src/handlers/lightning.ts` | 420 / 119 / 0 | 509 / 1 / 1 survived |
| `src/handlers/faucet.ts` | 400 / 101 / 6 | 486 / 6 / 1 timeout (detected) |
| **Total** | 1,623 / 404 / 7 | 1,889 / 37 / 8 |

Approximate net counts: about 266 killed, about 100 removed by rewrites, 4 bugs fixed, 30 excluded, 8 left (7 equivalent survivors and 1 timeout). The killed and rewritten counts are net changes in Stryker status, not a mutant-by-mutant mapping.

CI on `a688599`: **CI / Required**, **Static checks**, **Validate**, **Verify tested source tree**, **Mutants / Changed code** and **CodeQL** passed. **Publish OCI image** and the full mutant matrix were skipped, as expected on a pull request.

## Done when

- [x] `bun run format:check`
- [x] `bun run lint`
- [x] `bun run typecheck`
- [x] Coverage run for contract 0.3.0 → `coverage/v03`: 6,545 pass, 0 fail
- [x] Coverage run for contract 0.2.0 → `coverage/v02`: 6,544 pass, 1 skip, 0 fail. The skip is the contract-gated `tests/bot-token-policy.test.ts:87`, which is already on `main`.
- [x] `bun run scripts/check-coverage.ts coverage-scope.json coverage/v03/lcov.info coverage/v02/lcov.info`: 100% of 37,829 lines
- [x] `bun run scripts/mutants.ts diff origin/main`: every survivor in changed lines has a reason (see **Changed-code mutants**)
- [x] `git diff --stat origin/main -- package.json bun.lock .npmrc` prints nothing
- [x] Each bug fix has a test that fails on `main`
- [x] CI on `a688599` passed
