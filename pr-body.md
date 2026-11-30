## Scope

Catch the open StrykerJS mutants in the "evm" group of Issue #451. The ledger rows on checkpoint `5d5fd87` were:

| File | Open | Not measured | Source changed |
|---|---:|---:|---:|
| `src/evm/bot.ts` | 311 | 304 | 7 |
| `src/handlers/lightning.ts` | 196 | 185 | 11 |
| `src/handlers/faucet.ts` | 140 | 139 | 1 |

This PR changes these three source files, plus tests and test helpers. To fix the faucet alert bug, it also changes 1 line in `src/bot.ts` (the faucet wiring) and adds an option to `safeAnswerCallbackQuery` in `src/utils/context-helpers.ts`. To fix the two EVM button bugs, it adds 5 prefixes to the skip list in `src/handlers/game-callbacks.ts`. PR #460 and PR #462 also edit `src/bot.ts`, so a merge conflict on that one line is possible.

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
9. `fix(evm)`: show "none" when a deployment has no default token. This is a defensive change, not a user-visible fix: the user-like check showed that users cannot reach an empty token list (see **Bugs fixed**).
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
15. `fix(evm)`: let the EVM settings and wallet buttons reach their handlers (see **Bugs fixed**). Found by the user-like check. `createEvmHarness` takes a new `before` option that registers middleware before the EVM handlers, as `src/bot.ts` does. The new test file `tests/evm-bot.callback-order.test.ts` registers the real generic game callback handler first.
16. `fix(evm)`: let EVM game buttons with `_` in the game ID reach their handler (bug 5 in **Bugs fixed**). Then a merge of `origin/main` at `f0555e6` (PR #464), with no conflicts.

## Bugs fixed

Each fix has a test that fails on `main` and passes on this branch. The user-like check (see **Review**) tried each one through the real bot entry.

1. **A withdrawal from a busy wallet sent a proposal without buttons.** While the user had a pending action (for example an unconfirmed withdrawal or game), `/withdraw` sent "Withdraw 1 ETH on Anvil to ...?" and then "Use /withdraw ADDRESS AMOUNT TOKEN in private chat." `EvmBotStore.add` refuses a new action for a busy wallet, so the buttons were never added. `/withdraw` now checks the wallet before it sends the proposal, and it replies "Your Anvil wallet still has a transaction awaiting confirmation." This is the reply the game commands already give. Another user's pending action does not block a withdrawal. The "Wallet busy" check on the confirm button stays. Test: "a busy wallet cannot propose a withdrawal" in `src/evm/bot.test.ts`. On `main` it receives the usage reply.
2. **Faucet refusals showed as a short toast and not as an alert.** `src/bot.ts` wired the faucet with `answerCallback: (ctx, text) => safeAnswerCallbackQuery(ctx, text)`, which dropped the alert flag. The faucet passes `true` for a stale claim button and for refused claims and cancels (`src/handlers/faucet.ts:448`, `:472`, `:582`), but users saw a toast that closes by itself. `safeAnswerCallbackQuery` now takes `{ showAlert }`, and the wiring passes it. Other answers, such as "Faucet cancelled.", stay toasts. Test: "faucet refusals show an alert, and other answers a short notice" in `tests/bot-faucet.flows.test.ts`. On `main` the answer has no `show_alert`.
3. **A failed EVM bot start left its database open.** `registerEvmBot` opened the store and then read the wallet mnemonic and the oracle token file. When either read failed, the error left the SQLite handle open. `registerEvmBot` now closes the store and rethrows the same error. In production this error stops the process, and the user-like check showed the same result on both sides: exit status 1, the same error, and no `-wal` file. So the effect was limited to callers that catch the error, such as tests. Test: "a failed registration closes its database" in `tests/evm-bot.mutants.test.ts`. It checks that the WAL file is gone after the refusal. On `main` the WAL file stays.
4. **The EVM network, token and wallet buttons answered "Game not found or has expired."** Found by the user-like check. `src/bot.ts` registers the generic game callback handler (`src/handlers/game-callbacks.ts`) before the EVM handlers. The generic handler splits callback data on `_` and reads the second part as a game ID. So it took `game_network`, `game_network:evm`, `game_network_token`, `game_token:<address>`, `game_choice:<id>:<chain>`, `evm_wallet_withdraw` and `evm_wallet_refresh`, did not find a game, and answered "Game not found or has expired." The EVM handlers never ran. Effects on `main` where `EVM_BOT_CONFIG_FILE` is set:
   a. **/settings** → **⛓️ Network** and the wallet's **⚙️ Settings** button do not work, so no chat can choose the EVM network.
   b. Because no group can choose EVM, **🪙 Default token** always opens the Solana token prompt, and the EVM token menu cannot open.
   c. The chain choice for a token symbol on both chains ("USDC on Solana" / "USDC on Anvil") does not work, so that game is never created.
   d. The EVM wallet's **💸 Withdraw** and **🔁 Refresh** buttons do not work.
   The fix adds the prefixes `game_network`, `game_token:`, `game_choice:` and `evm_wallet_` to the generic handler's skip list, as for the other non-game callbacks. No Solana game callback starts with these prefixes. Tests: "the network, token, choice and wallet buttons reach the EVM handlers" in `tests/evm-bot.callback-order.test.ts`. On `main` all 6 presses answer "Game not found or has expired." A second test checks that a game button still reaches the generic handler.
5. **About half of the EVM game buttons answered "Game not found or has expired."** Found by a review of `71531ba`. It is the same kind of bug as bug 4. The EVM game buttons (**Join**, **Refund**, **Close**) carry `evm:<j|r|c>:<game id>`, where the game ID is 32 bytes in base64url (43 characters). Base64url uses `_`. When the ID has a `_` inside it, the generic handler splits the data on the first `_`, reads the rest as a game ID, does not find a game, and answers "Game not found or has expired." The EVM button handler never runs, so the user cannot join, refund or close that game from Telegram. The money stays safe: the game stays open on chain, and the web app can still act on it.
   a. Measured share: 47.331% of 100,000 random game IDs (47,331). 48.11% have a `_` somewhere. The other 0.78% escape because the first `_` is part of `__`, so the "game ID" part is empty and the handler calls `next()`.
   b. The review said that a `_` as the last character also escapes. That case cannot happen: the last base64url character of 32 bytes carries only 4 bits, so it is always `A`, `Q`, `g` or `w`. In the 100,000 IDs, 0 ended with `_`.
   c. The withdrawal buttons (`evm:w:<id>`, `evm:x:<id>`) use numeric IDs, so they were not affected.
   d. Game IDs are `keccak256(chainId, proxy, creator, nonce)`, so a creator cannot choose one. In the user-like check, Alice's first and third games on Anvil have a `_` inside, and her second has none.
   The fix adds the prefix `evm:` to the skip list. No Solana or generic callback data starts with `evm:` (all callback data in `src/` was checked: the only producers are `gameCallback` and the withdrawal buttons in `src/evm/bot.ts`). Test: "game buttons with a _ inside the id reach the EVM handler" in `tests/evm-bot.callback-order.test.ts` presses **Join** and **Refund** for an ID with `_` inside, with the real generic handler registered first, and checks that both actions are queued. On `main` both presses answer "Game not found or has expired." The same test with an ID without `_` passes on both sides. The first test in that file now also presses `game_network:solana` and `evm_wallet_refresh`.

**Not a user-visible bug: the "none" default token.** The unit test "a deployment without tokens shows none as the default token" replaces the oracle metadata with an empty token list, and `main` then shows "Default token on Anvil: undefined". The user-like check showed that users cannot reach this. The real oracle refuses to start with `"tokens": []` ("Invalid EVM config: tokens: Too small: expected array to have >=1 items"). When a proxy gives the bot an empty list, the bot's own metadata schema (`tokens.min(1)` in `@timbagame/protocol`) refuses it, and the menu answers "Token settings are temporarily unavailable." The "none" change stays as a defensive change that keeps behavior for every reachable input.

## Changed-code mutants

The CI mutant job on `0f0c337` says "258 of 259 changes caught by a test." It lists one survivor: `src/evm/bot.ts:580:11-580:33` `ConditionalExpression → "false"`.

The CI job on `71531ba` gave the same result. The local run of `bun run scripts/mutants.ts diff origin/main` on `0f0c337` gives the same result too: 476 killed, 2 survived, 0 timeouts, 0 no coverage. It also counts `src/handlers/lightning.ts:195` as survived, but does not list it as a changed line. `src/handlers/game-callbacks.ts` is one of the 6 files in the run, but its changed lines (5 entries in the skip list) get no mutants.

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
3. The open database came from `registerEvmBot` itself, not from the harness: the store opened before the token file read failed, and nothing closed it. `a688599` closes the store in `registerEvmBot` (bug 3 in **Bugs fixed**). For the deployment mismatch, `EvmBotStore` already closed its own database.

### User-like check on `71531ba` and `0f0c337`

For the first tables, main is `851c7f0` and head is `71531ba`. Each run starts the real bot entry (`bun run /app/src/bot.ts`) in its own sealed container and sends Telegram updates as users. The check found bug 4 in **Bugs fixed**, so head moved from `a688599` to `71531ba` and every run in the first tables uses `71531ba`. A review of `71531ba` then found bug 5. The EVM game table and the second full run use `f0555e6` as main and `0f0c337` as head.

| Step (user action) | `main` | Head |
|---|---|---|
| **Faucet (group, full run)** | | |
| Creator presses **✅ Collect** on their own faucet | Toast "You cannot collect your own faucet." | Alert (`show_alert: true`), same text |
| Another user presses **🚫 Cancel** | Toast "Only the faucet creator can cancel it." | Alert, same text |
| A claim button arrives on another message | Toast "This faucet button is no longer valid." | Alert, same text |
| Creator presses **🚫 Cancel** | Toast "Faucet cancelled.", card shows "🚫 Cancelled" | Same (toast, no alert) |
| Another user presses **✅ Collect** on the cancelled faucet | Toast "This faucet is no longer active." | Alert, same text |
| **EVM (private chat, Anvil)** | | |
| `/evm` | Anvil wallet: ETH 10, TEST 100 | Same |
| Wallet **💸 Withdraw** | "Game not found or has expired." | "To withdraw on Anvil, use /withdraw ADDRESS AMOUNT TOKEN. ..." |
| Wallet **⚙️ Settings**, then **Anvil** | "Game not found or has expired.", no network menu | "Network: Solana" menu, then "Network: Anvil" |
| `/balance` | Solana wallet | Anvil wallet |
| `/withdraw 0x…dEaD 1 ETH`, then **Confirm withdrawal** | Proposal with **Confirm withdrawal** / **Cancel**, buttons removed after the press | Same |
| `/withdraw 0x…dEaD 1 ETH` again while the first one is unconfirmed | Proposal "Withdraw 1 ETH on Anvil to …?" with no buttons, then "Use /withdraw ADDRESS AMOUNT TOKEN in private chat." | "Your Anvil wallet still has a transaction awaiting confirmation." |
| Wait for 2 blocks | "Withdrawal confirmed on Anvil. Transaction: 0x624d…73ff". `0x…dEaD` holds 1 ETH. | Same transaction hash and balances |
| `/withdraw 0x…dEaD 1 ETH` after the confirmation | Proposal with buttons | Same |
| **EVM (group)** | | |
| `/settings` → **⛓️ Network** → **Anvil** | "Game not found or has expired.", no network menu | "Network: Solana" menu, then "Network: Anvil". `/settings` then shows "Network: Anvil". |
| **🪙 Default token**, then **TEST** | Solana prompt "Send the SPL token ticker or mint …" (the group stays on Solana) | "Default token on Anvil: TEST" with a **TEST** button, twice |
| **Empty token list** | | |
| Real oracle started with `"tokens": []` | Oracle exits: "Invalid EVM config: tokens: Too small: expected array to have >=1 items" | Same (the oracle is not in this PR) |
| Bot reads the real oracle through a proxy that returns `"tokens": []`: `/evm` | "Anvil wallet is temporarily unavailable." | Same |
| Same proxy: group **🪙 Default token** | Solana prompt (the group cannot choose Anvil) | "Token settings are temporarily unavailable." |
| Same proxy: `/withdraw 0x…dEaD 1 ETH` | "Use /withdraw ADDRESS AMOUNT TOKEN in private chat." | Same |
| **Oracle token file with mode 644** | | |
| Bot start | Exit status 1: "EVM oracle API token has insecure permissions (644); use 400 or 600" | Same |
| Files in the data folder after the exit | `evm-bot.sqlite`, no `-wal` or `-shm` file | Same |

"undefined" did not appear in any run on either side.

#### EVM games on `0f0c337` (bug 5)

For bug 5, main is `f0555e6` (after the merge of PR #464) and head is `0f0c337`. Same sealed setup, with a new script part (`SCRIPT_PART=games`). Anvil mines a block every second for these runs. In the group, Alice sends `/cf 1 TEST` (1 TEST is the oracle minimum) three times, and Bob presses **Join** on the first two cards. A game ID is `keccak256(chainId, proxy, creator, nonce)`, so the three IDs are the same on both sides. TEST exists only on Anvil, so `/cf 1 TEST` creates an EVM game on `main` too, although the group network menu does not open there (bug 4).

| Game (Alice's nonce) | Button data | `_` inside | Step | `main` | Head |
|---|---|---|---|---|---|
| A (0) | `evm:j:T3A9_gpv2gmaaUbBH9sekVPqYZG6Xelo8IPN_dkVXto` | Yes (2) | Alice `/cf 1 TEST` | Card "1/2 players" with **Join**, **Refund**, **Close** | Same |
| | | | Bob presses **Join** | Toast "Game not found or has expired." Nothing is queued. After 90 s the card still says "Needs 1 more player". | Silent answer. 9.5 s later: "Status: Completed", "Winner: Bob", "Prize: 1.98 TEST" |
| | | | On chain at the end | Open, players [Alice], 1 TEST held | Completed, players [Alice, Bob] |
| B (1) | `evm:j:1S9EbDI8T-ix50Sw740XPl6ChiWD2qJlOuHmzh3TzXc` | No | Alice `/cf 1 TEST`, Bob presses **Join** | Silent answer, then "Status: Completed", "Winner: Alice", "Prize: 1.98 TEST" | Same |
| | | | On chain at the end | Completed, players [Alice, Bob] | Same |
| C (2) | `evm:j:j8zzjsRunjLwhbS8-UNxDOzrxFyPIfJAjn3O_Hy2fiQ` | Yes (1) | Alice `/cf 1 TEST`, then `evm_increaseTime 3700` and `evm_mine` (past the 1-hour timeout) | Card "1/2 players" | Same |
| | | | Alice presses **Refund** | Toast "Game not found or has expired." No change after 60 s. | Silent answer. 5.5 s later the card says "0/2 players". |
| | | | Alice presses **Close** | Toast "Game not found or has expired." No change after 60 s. | Silent answer. 5.5 s later: "Status: Closed", only **View game** |
| | | | On chain at the end | Open, players [Alice], 1 TEST held | Closed, no players |
| A, after the timeout | | | Alice presses **Close** on card A | Toast "Game not found or has expired." | No **Close** button: the game is completed |
| **TEST balances at the end** | | | | Alice 98.98, Bob 99, contract 2 | Alice 99.98, Bob 99.98, contract 0 |

On `main`, 2 TEST stay locked in the contract: Alice's stakes in games A and C. Telegram gives Alice no way to get them back. On head, the totals add up: each player staked 1 TEST in 2 settled games, each prize was 1.98 TEST, and Alice's refund in game C returned her stake. Alice won game B on both sides, and Bob won game A on head. The oracle makes a new secret in each run, so a winner can differ between runs.

#### Counts

1. Full harness script (no `SCRIPT_PART`), 319 steps on each side, compared with `diff_runs.py`: 312 identical, 0 order-only, 7 different.
   a. 4 differences are bug 2: the faucet refusals in steps 263, 264, 265 and 267 add `{"show_alert": true}`. Step 266 ("Faucet cancelled.") is identical, so it stays a toast.
   b. 3 differences are noise: the random `swap_retry_<id>` in the swap timeout message in steps 129, 154 and 160.
   c. 0 regressions.
2. `rpc_totals.py` on the full runs: 295 Solana RPC calls on each side, with no difference.
3. EVM run with one token (19 steps): 4 identical, 15 different. Each difference comes from bug 4 or bug 1. Steps 6, 7 and 17 differ only in message numbers and action IDs, because `main` sent different messages earlier. The fake Solana RPC got 40 calls on `main` and 31 on head, because on head `/balance` shows the Anvil wallet after the network switch.
4. EVM runs with an empty token list: 15 identical and 4 different, both with the proxy and with the refused oracle. The 4 differences are the group network and token steps (bug 4).
5. Token file 644 runs: both sides refuse to start with the same error and leave the same files.
6. Second full run, `f0555e6` against `0f0c337`, 319 steps on each side: 312 identical, 0 order-only, 7 different. The 7 steps are the same as in item 1 (4 faucet alerts from bug 2, 3 random `swap_retry_<id>` values). 0 regressions. `rpc_totals.py`: 295 Solana RPC calls on each side. The same 29 Lightning steps are skipped on both sides. Both runs finished in 851 s.
7. EVM game runs (13 steps): on `main`, 4 waits ran to their limit with no change (the game A join, the game C refund, the game C close and the game A close), and 1 step had no target (the **Anvil** network button, because of bug 4). On head, every wait ended in 5.5 to 9.5 s, and the last step had no target, because game A was completed and its card had no **Close** button.

#### Not reached

1. The Lightning deposit menu. The same 29 steps are skipped on both sides, because the harness has no Lightning backend.
2. The faucet refusals for an expired, full, already collected or processing faucet. The script does not create those states. Unit tests cover them.
3. The chain choice for a token symbol on both chains (`game_choice:`). The local deployment has only TEST, which is not a Solana token. The new unit test covers this button.
4. The EVM wallet **🔁 Refresh** button through the real bot entry. The unit test "the network, token, choice and wallet buttons reach the EVM handlers" presses it behind the real generic handler.
5. EVM giveaways (`/ga`) and private games with invitations. The game runs use public coinflips only. Bug 5 is in the shared button data, so it affects these the same way.
6. A game that times out with 2 players in it. A full 2-player coinflip settles at once, so it cannot time out. The refund path ran with one player (game C).
7. `lsof` was not used for the 644 case. The bot process exits at once on both sides, so no handle can stay. The check used the `-wal` and `-shm` files.

#### Setup

1. Podman 4.9.3. Image `docker.io/oven/bun:1.4.5` (`sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18`). One container per run with `--network none`, 2 CPUs and a new data folder. In every run, `fetch` to `api.telegram.org` and `1.1.1.1` failed with `ECONNREFUSED`.
2. Harness: branch `claude/user-check-harness` at `507861d`. Its fakes serve the Telegram Bot API, the Solana RPC, the Solana oracle and the HTTPS price and swap APIs inside the container. Command for the full run: `CONTAINER_TIMEOUT=1800 RUN_LIMIT_S=1500 sh harness/run.sh <side> full-<side>`. Both runs finished the script in 851 s.
3. Additions to the harness copy (local only, not pushed):
   a. 5 faucet steps after `/faucet 1 USDC 2` in the group: the creator presses **Collect**, another user presses **Cancel**, the claim data arrives on another bot message, the creator presses **Cancel**, and another user presses **Collect** on the cancelled faucet.
   b. `SCRIPT_PART=evm` with the steps in the table, and `evm-inside.sh` / `evm-run.sh`. These run Anvil, the real oracle, the fakes and the bot in one sealed container.
   c. `SCRIPT_PART=games` with the steps in the EVM game table. A step can now wait until a condition holds on the chat (for example "the card for game A says Completed with a winner"), with its own limit. A chain step sends JSON-RPC to Anvil (`evm_increaseTime`, `evm_mine`). At the end, `snapshot.ts` reads `getGame` for the three IDs and the TEST balances with viem. `anvil_setBalance` gives Bob 10 ETH too. `BLOCK_S=1` sets the block interval to 1 s.
4. Chain: Anvil from Foundry v1.10.0 (the version `timbagame/contracts` pins), chain ID 31337. `timbagame/contracts` at `62b2289`: `forge script script/Deploy.s.sol:Deploy --broadcast --offline` with Anvil account 1 as the operator and a contract address (made with `anvil_setCode`) as the upgrade authority. `SmokeToken` from `script/LocalSmoke.s.sol` (symbol TEST, 18 decimals) gives 100 TEST to Alice's EVM wallet. `anvil_setBalance` gives it 10 ETH. After the deployment, Anvil mines one block every 30 s, so a sent withdrawal stays unconfirmed for at least 30 s.
5. Oracle: the real `timba-evm-oracle` from `timbagame/oracle` at `b7bc3e1`, built with `cargo build --release --locked --bin timba-evm-oracle` (2 minutes). Config: one token (TEST, minimum 1), confirmations 1, port 3012 (the bot's internal server uses 3002). Key and token files have mode 600.
6. Bot: `EVM_BOT_CONFIG_FILE` with chain 31337, the deployed proxy, name "Anvil", confirmations 2 and an oracle token file with mode 600 (644 for that variant). The empty-list proxy is a 1-line Bun server that forwards to the real oracle and empties `tokens` in `/evm/config`.

### Areas that need a careful look

1. The Lightning backend rewrite (`82c39eb`): one nullable object replaces three checks. Deposits, polling and refusals are tested through the handler.
2. The EVM routing middleware now listens to `message:text` only. Non-text messages already passed through without action.
3. The faucet refactor (`302bbd4`) removes checks that no input can change. The commit message gives the reason for each one.
4. The busy-wallet check in `/withdraw` runs after the input checks, so bad input still gets the usage reply. A replay of an old `/withdraw` update while the wallet is busy now gets the busy reply, and not the old proposal again.
5. `safeAnswerCallbackQuery` with `showAlert` sends an object (`{ text, show_alert: true }`). The throttled queue (`useQueue`) and the late-answer fallback ignore `showAlert`. The faucet uses neither.
6. The EVM button fix (`71531ba`) makes the EVM network and token settings usable for the first time in a deployment that sets `EVM_BOT_CONFIG_FILE`. Before, only the EVM commands (`/evm`, `/withdraw ... ETH`, a token symbol that exists only on EVM) reached the EVM bot. After the merge, a group admin can switch the group to the EVM network, and then `/cf` and `/ga` without a token create EVM games. This is the documented design (`src/evm/README.md`, "Select the network through `/settings` → Network"), but it is new reachable behavior in production.
7. The `evm:` prefix (`8665ed5`) sends every `evm:` callback to the EVM handler, which answers its own alert for anything it cannot use. EVM games that are open on `main` today and have a `_` in their ID become usable from their existing Telegram cards after the merge: players can join, refund and close them again.
8. Seen in the game runs, not changed by this PR, and the same on both sides: the card of an open game that has passed its timeout still says "Needs N more players to start" and still shows **Join**. The runs did not press that **Join**. From the code, `evmGameActions` allows a join only before the timeout, so the press gets the alert "Action unavailable. …" and nothing is sent to the chain. A fix would change the card for every expired game, so it is left for a separate PR.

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

Approximate net counts: about 266 killed, about 100 removed by rewrites, 5 bugs fixed (plus 1 defensive change), 30 excluded, 8 left (7 equivalent survivors and 1 timeout). The killed and rewritten counts are net changes in Stryker status, not a mutant-by-mutant mapping.

CI on `0f0c337`: **CI / Required**, **Static checks**, **Validate**, **Verify tested source tree**, **Mutants / Changed code** and **CodeQL** passed. **Publish OCI image** and the full mutant matrix were skipped, as expected on a pull request.

## Done when

- [x] `bun run format:check`
- [x] `bun run lint`
- [x] `bun run typecheck`
- [x] Coverage run for contract 0.3.0 → `coverage/v03`: 6,709 pass, 0 fail
- [x] Coverage run for contract 0.2.0 → `coverage/v02`: 6,708 pass, 1 skip, 0 fail. The skip is the contract-gated `tests/bot-token-policy.test.ts:87`, which is already on `main`.
- [x] `bun run scripts/check-coverage.ts coverage-scope.json coverage/v03/lcov.info coverage/v02/lcov.info`: 100% of 37,745 lines
- [x] `bun run scripts/mutants.ts diff origin/main`: every survivor in changed lines has a reason (see **Changed-code mutants**)
- [x] `git diff --stat origin/main -- package.json bun.lock .npmrc` prints nothing
- [x] Each bug fix has a test that fails on `main`
- [x] CI on `0f0c337` passed
