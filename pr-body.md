Part of #451

## Scope

This PR handles the open missed-mutant rows of Issue #451 for one file: `src/utils/wallet.ts` (group "wallet"). On checkpoint `5d5fd87` the ledger row for this file was 639 open rows: 0 survived, 0 without coverage, 567 not yet measured and 72 source changed.

A fresh Stryker run on `main` (`851c7f0`) scored the whole file: 2,429 mutants, 1,898 killed, 68 ignored, 432 survived, 18 without coverage and 13 timeouts. That is 463 open rows. Each one is now killed by a test, removed by a behavior-keeping rewrite, excluded with an exact reason, or listed as equivalent.

| Outcome | Rows |
|---|---:|
| Killed by a new test | 386 |
| Removed by a behavior-keeping rewrite | 67 |
| Excluded with a `Stryker disable next-line` and a reason | 9 |
| Left, equivalent and listed (see **Changed-code mutants**) | 1 |
| Bug fixes (no mutant row was a bug; the bugs below came from the user-like check and the review) | 0 |
| **Total** | **463** |

These counts are for the mutant-work commit `95d3eb1`. Review 3 later removed one of the 9 disables, because the line it covered was rewritten (see **Disable audit**).

The mutant work edits only `src/utils/wallet.ts`, adds 12 new test files named `tests/wallet.*.mutants.test.ts`, and adds one row to `tests/wallet.blockhash-cache.test.ts`. The bug fixes under **Bugs fixed** and **Review** also change `src/bot.ts`, `src/bot/flows/sol-conversion.ts`, `src/handlers/wallet-transactions.ts`, `src/utils/errors/` (`formatter.ts`, `parser.ts`, new `transaction-outcome.ts`), `src/utils/swap-manager.ts` and `src/utils/transaction-runner.ts`, with their tests. Review 3 adds `src/utils/constants.ts` (two constants for the drop proof) and `tests/wallet-mutation-bounds.test.ts` (one updated test). Review 4 changes `src/utils/rpc-endpoints.ts` (the mainnet genesis hash), `src/utils/rpc-request-budget.ts` (`rpcCoolingDown` and a test reset), `src/utils/solana.ts` (the `EpochInfo` type), and adds `tests/helpers/chain.ts` and `tests/wallet.drop-proof-witnesses.test.ts`. It also changes 9 existing test files, for the new RPC fakes and new tests. Review 5 changes `src/utils/rpc-endpoints.ts` again (`pinActiveEndpoint` and `rpcProvider`), adds `tests/wallet.drop-proof-failover.test.ts`, and gives `tests/helpers/wallet-confirmation-clock.ts` a read cap option. It also moves the test RPC hosts of 6 test files to one domain for each provider. In total the PR changes 48 files. It does not change `scripts/stryker-ignorers.mjs`, `stryker.conf.mjs`, `package.json`, `bun.lock` or `.npmrc`.

## Changes

New tests (no existing test changed, except one added row):

1. `tests/wallet.internals.mutants.test.ts`: RPC connection setup, `withTimeout`, `retryWithBackoff` attempts and delays, throttle keys and spacing, user cache keys, ATA and missing-account error checks.
2. `tests/wallet.keypair-cache.mutants.test.ts`: the default keypair cache keeps a derived keypair for 30 minutes of idle time, expiry at the boundary, and eviction.
3. `tests/wallet.probe.mutants.test.ts`: post-timeout `getTransaction` and `getSignatureStatus` probes, retryable errors, the attempt count and the retry delay.
4. `tests/wallet.sleep.mutants.test.ts`: `sleep` uses one timer, and none for a zero or negative wait. It is a small file, so the mutant that removes the wait fails fast and does not time out.
5. `tests/wallet.balances.mutants.test.ts`: token balance reads, ticker metadata, held mints, discovery results and cache refresh.
6. `tests/wallet.token-page.mutants.test.ts`: `getWalletTokenBalancePage` account checks, malformed accounts, page bounds and held mints.
7. `tests/wallet.token-discovery.mutants.test.ts`: discovery cooldown, ATA lookup plans for known tokens, token program detection and persistence, and decimals validation.
8. `tests/wallet.token-metadata.mutants.test.ts`: `getTokenTransferSafety`, the metadata loader cache, and full metadata decimals.
9. `tests/wallet.transfers.mutants.test.ts`: associated token accounts, SOL and token transfers, WSOL wrap and unwrap with and without sponsorship, the rent reserve, and `withdrawAllSol`.
10. `tests/wallet.confirmation.mutants.test.ts`: confirmation polling, fallback status reads for game creations, transient status errors and the history cutoff.
11. `tests/wallet.send.mutants.test.ts`: `sendTransaction` preflight options, signature records and pruning, `SendTransactionError` logs, priority fee estimates and retry counts.
12. `tests/wallet.game-recovery.mutants.test.ts`: recovery endpoints, the mainnet fallback after a genesis hash check, rebroadcast fan-out and absence proofs.
13. `tests/wallet.blockhash-cache.test.ts`: one new row checks a cache hit at an age of exactly 0 ms. Before, only a real-clock test could kill `age >= 0` → `age > 0`, when two reads fell in the same millisecond.

Behavior-keeping rewrites in `src/utils/wallet.ts`:

14. Remove the unused `SolanaJSONRPCError` import and its branch in `isMissingTokenAccountError`. The generic `message` branch below gives the same result for that error.
15. `withTimeout` calls `clearTimeout(timer)` without a guard. `clearTimeout(undefined)` does nothing.
16. Add a module helper `wait(ms)`. `retryWithBackoff` and `sleep` use it.
17. `retryWithBackoff` loops over `Array(maxRetries).keys()`, and `probeTransactionAfterTimeout` loops over a bounded list of attempt numbers. A mutant that reverses the step can no longer hang the test runner. Edge: `Array(n)` throws for a negative or fractional `n`. No caller passes `retryAttempts`, so production always uses `MAX_RETRIES = 3`.
18. `probeTransactionAfterTimeout` calls `this.sleep(delay)` directly. `sleep` already returns at once for a delay of 0 or less. The error text uses `String(error)`, which gives the same text for `null` and `undefined` in the `includes` checks.
19. `walletThrottleKey` uses `address.toString()`. `PublicKey.toString()` returns the base58 address, and a string returns itself.
20. `getUserCacheKey` returns `String(telegramId)`. It gives the same text as `toString()` for a bigint.
21. `resolveTokenProgram` takes only a `PublicKey`. No caller passes a string.
22. `isAtaAlreadyExistsError` returned `false` first for a value that is neither an `Error` nor a string. Review 2 finding 3 later removed the matcher and the wrap retry that used it (`b55f7d5`, see **Review**).
23. Discovery adds its accounts to the scanned mints without the `ran` check. Discovery returns no accounts when it did not run.
24. The held-mint check and `processParsedTokenAccount` use `(parseLamports(...) ?? 0n) > 0n`. A null amount was skipped before and is skipped now.
25. `getWalletTokenBalancePage` reads `parsed.info` and `tokenAmount` without optional chaining. A missing field throws inside the existing `try`, and the `catch` skips the account. On `main` the same account was skipped too. Tests check each missing field.
26. Discovery reads `tokenAmount.decimals` without `?.`, because the line before already checked `tokenAmount?.amount`.
27. The metadata loader's `catch` no longer deletes the cache entry. Only a successful lookup writes the cache, so there is nothing to delete.
28. `formatSolBalance` and `formatTokenBalance` drop `{ trim: true }`, because `formatAmount` trims by default. `buildWalletTokenBalanceEntry` drops `trim: false`: that string goes only to `Number.parseFloat`, which ignores trailing fraction zeros, and trimming removes only those zeros.
29. `loadFullTokenMetadata.getDecimals` calls `getTokenMetadata` directly. `resolveTokenMetadata` keeps its first decimals result, and `getTokenMetadata` has its own cache (`src/utils/token-metadata.ts`).
30. `unwrapSolWithKeypair` computes `isSponsored` directly from `adminTopUpLamports`. The parameter defaults to 0.
31. `withdrawAllSol` drops `allowStaleOnError: true`. With `forceFresh: true`, `getBalance` never uses a stale value.
32. `sendTransaction` checks for a fee payer before it waits on the throttle, and uses `feePayer.publicKey`. This removes two non-null `!`. With no signers, it now throws without first waiting on the `"system"` throttle key. It made no RPC call in that case before either.
33. `SendTransactionError` logs: `else if (error.logs)` is `else`. A missing or empty `logs` takes the same "no logs" branch below, as before.
34. `(this.connection as any)?.getSignatureStatuses` drops the first `?.`. `this.connection` is always set. The `as any` was on `main`. Review 5 replaced the line with a `Reflect.get` check, so it has no `as any` now.
35. `gameRecoveryEndpoints` falls back to `[]`. The next line always adds `this.connection.rpcEndpoint`.
36. The genesis hash check is `Promise.all(...).then(match, () => null)`, in place of an async function with `try`/`catch`.
37. `buildAtaLookupForKnownTokens` writes the program ID to `knownTokensMap.get(mint) ?? token`. The caller builds the map from the same tokens, so the entry is always there. A test still covers a repeated mint.
38. `unwrapSolWithKeypair` drops `rentReserveLamports < 0`. `getAccount` decodes the reserve from an unsigned u64 (`src/utils/token-kit.ts`), so it is never negative. The safe-integer check stays.
39. A comment in `throttle` says why the call time is recorded before any `await`.

## Bugs fixed

The user-like check (below) found bugs 1 to 5 on a real local chain. Review finding 2 found bug 6. All 6 are on `main` too. Each test below fails on `95d3eb1` (the head before the fixes) and passes on this head.

1. **A withdraw that timed out but landed was paid twice.** When the send RPC hangs for longer than about 150 blocks, the landed transaction leaves the recent status cache. `checkForExpiration` called it expired, and `sendAndConfirmWithResubmits` sent a second copy.
   a. Fix `cc24c1d`: before it calls a transaction expired, the bot searches history once. Fix `ca23484` (review 2 finding 1): a status that this search finds counts as seen, so later empty reads cannot expire it. Test `28226ff`: the final check does not search twice. Fix `79351ab` (review 3 finding 1): one empty read is not enough. The bot needs 3 empty history reads 2 s apart, also from the other configured RPCs (see **Areas that need a careful look**).
   b. Tests that fail on main: "confirmTransaction searches history before it calls a landed transaction expired" (`tests/wallet.confirm-and-send.test.ts`), and "a landed transaction that the expiry search finds confirms at once", "a processed status from the expiry search rules out expiry while later reads are empty" and "a game creation that another RPC's history finds confirms even if that RPC then answers without it" (`tests/wallet.confirmation.mutants.test.ts`). Review 3 adds the tests under **Review 3**.
   c. On chain (step 33, `hold`): alice paid 100,010,000 lamports on main and the outside address got 0.1 SOL for one 0.05 SOL withdraw. With the fix she paid 50,005,000 lamports (`final3` on the final head: one send, and the first read of the drop proof confirmed it at 1,219 ms. `final2` on `71e5add` gave 1,216 ms).
2. **"Unwrapping 0 WSOL" while Unwrap All ran.** The progress text used an empty amount.
   a. Fix `f2ce649`: the text says "Unwrapping all WSOL to SOL".
   b. Test: "unwrapping reports success, empty accounts and failures" (`tests/wallet-transactions.flows.test.ts`).
   c. On chain (steps 21 and 31): main showed "Unwrapping 0 WSOL to SOL..." for 0.25 and 0.02 WSOL. The fix shows "Unwrapping all WSOL to SOL...".
3. **The Confirm Wrap toast said "✅ Wrap 0.03 SOL submitted" when the wrap failed.** The handler checked only that a result existed.
   a. Fix `1ec5a15`: the toast follows the status. `de44d0e` then moved it to the shared toast function (bug 6).
   b. Test: "wrap failures and invalid amounts show an error" (`tests/wallet-transactions.flows.test.ts`).
   c. On chain (step 32): main showed "❌ Something went wrong" with the toast "✅ Wrap 0.03 SOL submitted".
4. **A transaction that failed on chain showed "❌ Something went wrong".** The Kit RPC client returns instruction indexes as BigInt, and `JSON.stringify` threw "cannot serialize BigInt" while it built the error text.
   a. Fix `84f82b6`: a shared `transactionErrorText` writes BigInt as a number. wallet.ts, transaction-runner.ts and swap-manager.ts use it.
   b. Test: "a final-check failure with a BigInt instruction index keeps its error text" (`tests/wallet.transactions.test.ts`).
   c. On chain (step 32): the `IllegalOwner` failure reached the user as "❌ Something went wrong". With bug 5 fixed, this step no longer fails on chain, so the unit test is the measurement.
5. **Two wraps at the same time charged a fee for nothing.** `findOrCreateAssociatedTokenAccount` used the plain ATA Create. If the other transaction created the account first, the ATA program failed with `IllegalOwner`.
   a. Fix `9d2950d`: use `CreateIdempotent`. The plain Create stays only in the partial unwrap plan, which closes the account earlier in the same transaction. `d49872d` and `433f180` cover that plain Create for classic SPL and Token-2022.
   b. Test: "findOrCreateAssociatedTokenAccount creates idempotently after %s" (`tests/wallet.find-ata.catch.test.ts`).
   c. On chain (step 32): on main the 0.03 wrap landed as failed and alice paid 5,000 lamports for it. With the fix both wraps land, and alice ends the step with 0.04 WSOL.
6. **A wrap or unwrap whose result was unknown said it failed** (review finding 2). A confirmation timeout or a send with an unknown result gives `TransactionOutcomeUnknownError`, and the flow returned "error". The toasts said "❌ Wrap failed" or "❌ Unwrap failed". A send with an unknown result also showed the card "❌ Something went wrong. That didn't go through." The transaction may still land.
   a. Fix `de44d0e`: the flow returns "unknown". One `solConversionToast` function gives the toasts for **Confirm Wrap**, **Unwrap All** and the SOL/WSOL swap (review finding 4b). The unknown toasts are "⏳ Wrap still confirming. It may still go through." and "⏳ Unwrap still confirming. It may still go through.". The card shows "⏳ Still confirming" with the signature for every `TransactionOutcomeUnknownError`.
   b. Tests: "wrap and unwrap say %s may still go through" (`tests/wallet-transactions.flows.test.ts`, 2 cases), "an unknown %s outcome says it may still go through" (`tests/sol-wsol-swap.test.ts`, 2 cases), "a wrap whose confirmation timed out reports unknown, not error" and "an unwrap whose send result is unknown reports unknown, not error" (`tests/sol-conversion.flows.test.ts`), and "an unknown outcome (%s) may still go through" (`tests/errors.test.ts`, 2 cases).
   c. Not on chain: the check has no step where a wrap times out. The card text was measured with a script on `433f180`: a `TransactionOutcomeUnknownError("SIG", "Transaction submission outcome is unknown for SIG")` gave "❌ Something went wrong".
   d. Visible change: the **Confirm Wrap** and **Unwrap All** success toasts now match the swap ("✅ Wrapped SOL to WSOL", "✅ Unwrapped WSOL to SOL"). Before, they were "✅ Wrap 0.02 SOL submitted" and "✅ WSOL unwrapped".

## Areas that need a careful look

1. **Bug 1, the proof that a transaction was dropped** (`confirmTransaction` in `src/utils/wallet.ts`, changed in review 3 by `79351ab`, in review 4 by `a009f74`, and in review 5 by `5895b72` and `03c6167`). After the blockhash deadline, a resend pays twice if the old transaction landed. So the bot calls a transaction expired only with strong proof that it did not land:
   a. Proof: 3 empty history reads in a row (`DROPPED_PROOF_READS`), 2 s apart (`DROPPED_PROOF_READ_SPACING_MS`), both in `src/utils/constants.ts`. Each read is `getSignatureStatuses` with `searchTransactionHistory: true` for the one signature that `confirmTransaction` confirms. The poll's own history read (after 8 s) does not count.
   b. Deadline slot: the block height check uses `getEpochInfo`, so one reply gives the block height and its slot. The bot keeps the slot where it first saw the deadline pass. An empty answer counts only if its `context.slot` is at or past that slot. A node that is behind has not seen the blocks where the transaction could land. A reply without a usable slot (missing, text or a fraction) is not an empty answer. A `getEpochInfo` reply without `blockHeight` stops the expiry check, so the transfer ends as "⏳ Still confirming" at 45 s. That is the safe side, and Agave always sends the field.
   c. Witnesses: each read also asks the RPCs of other providers. The list is the configured endpoints, plus the public mainnet endpoint when the bot's RPC serves mainnet. A provider is the registrable domain of the host, without a trailing dot: the last two labels, or the last three when the second-to-last label is `ac`, `co`, `com`, `edu`, `gov`, `net` or `org` (as in `provider.co.uk`). So a second key, `www.`, a trailing dot or another subdomain of the bot's own provider (`mainnet.helius-rpc.com` and `atlas-mainnet.helius-rpc.com`) is not a witness, because it reads the same backend. An IP address is compared as it is: the bot cannot tell who runs it, so two IP addresses of one operator still count as two witnesses. `proveGameCreationAbsent` and the mainnet fallback check use the same rule (one helper, `independentWitnesses`, with `rpcProvider` in `src/utils/rpc-endpoints.ts`). When there are witnesses, at least one must give a fresh empty answer, with a 1.5 s timeout each.
   d. The bot's own read: the endpoint manager fails a read over to the other configured RPCs and to the public fallback. So the proof reads its own status with `RpcEndpointManager.pinActiveEndpoint()`: one read from the active endpoint, with no failover and no promotion, and the same 5 s read timeout. The witnesses are compared with that same endpoint. A pinned read that fails makes the proof inconclusive. Normal confirmation polling still goes through the failover: a status that any RPC finds is real, and its empty answers never count for the proof.
   e. Mainnet fallback check: the bot asks only its own RPC for `getGenesisHash` and compares it with the mainnet genesis hash, a constant (`MAINNET_GENESIS_HASH`). The public endpoint is never asked for its hash. Three results: mainnet (the public endpoint is a witness), another cluster (no public witness, so the bot's own reads decide), or a failed check (an error, a reply that is not a string, or a host in a rate-limit cooldown). A failed check makes the proof inconclusive, and the bot checks again after 5 s (`RECOVERY_FALLBACK_RETRY_MS`). A known answer is kept for 60 s.
   f. Any status found on the way decides at once: confirmed or finalized from any RPC confirms, an error fails the transaction with its error text, and processed from the bot's RPC rules out expiry for the later checks.
   g. Anything less than proof is "inconclusive": a failed read, a stale answer, a failed fallback check, no answer from any witness, a reply without a status list, or a status from another RPC that is not confirmed yet. The bot logs a warning and waits 2 s (`DROPPED_PROOF_READ_SPACING_MS`) before the next proof. A witness in a rate-limit cooldown gets no request and counts as no answer. If the final check after 45 s still has no proof, the result is `TransactionOutcomeUnknownError`. `transaction-runner.ts` then confirms again and does not resend.
   h. Why this design: one read can hit a node that is behind or does not keep the transaction (the reviewer's probes H and I). Reads spread over 4 s ride out a node that catches up, and an RPC on another host rules out a gap in one backend's history. The reviewer asked for 2 or 3 reads about 2 s apart. I chose 3, because a node that is behind can stay behind for more than one read, and 3 reads cost only 2 s more than 2 reads. More reads only delay a real drop.
   i. Blockhash context: the bot caches a blockhash for up to 10 s (`BLOCKHASH_CACHE_DURATION`), and a blockhash is valid for about 150 blocks, about 60 s at 400 ms a block. So a transaction usually has 50 s or more before its deadline, and the 45 s confirmation timeout ends first. Most dropped transactions then end as "⏳ Still confirming", on `main` too, and never reach the proof. The proof runs when the deadline passes inside the window, for example after a slow send call (step 33 of the user-like check held the send for 310 s).
   j. Cost, measured in unit tests with a fake clock, for the transactions that reach the proof: a dropped transaction is resent 4 s later than on `71e5add`. "confirmTransaction throws when blockhash expires" expires at 5.2 s, against 1.2 s before (and on `main`). After 8 s, "after 8 s, a dropped transaction still needs three spaced history reads of its own" expires at 12.4 s, against 8.4 s. Each proof costs 3 history calls on the bot's RPC, plus 3 on each witness. Request counts are under **Review 4**.
   k. Risk: on mainnet with no other configured provider, the public endpoint is the only witness, and its rate limits can leave the proof inconclusive. Then the user sees "⏳ Still confirming" in place of a resend. That is the safe side: it never pays twice.
2. **Bug 5, `CreateIdempotent`** changes the instruction that creates every associated token account that `findOrCreateAssociatedTokenAccount` builds: wrap, token transfers, swap setup and the fee sweeper (through `ensureAssociatedTokenAccount`), and the token balance check. Instruction data is `[1]` in place of `[0]`, and the accounts are the same. It succeeds when the account already exists, and fails as before when the account exists with another owner.
3. **Bug 6, the "unknown" status** is new in `WrapFlowResult` and `UnwrapFlowResult`. `handleSolWsolSwap` returns it, and its only caller ignores the value.

## Changed-code mutants

A local run of `bun run scripts/mutants.ts diff origin/main` on the final head `a33f5d6` mutated the changed regions of 11 source files: 680 mutants, 656 killed, 17 ignored (16 log-text strings and 1 disable in the **Disable audit**), 6 survived, 1 timeout, 0 without coverage. On the changed lines, 483 of 487 are caught by a test. The 4 others:

1. `src/bot/flows/sol-conversion.ts:218`, `{ status: "error" }` → `{ status: "" }` and `{}` (2 mutants, equivalent). `executeSolConversionFlow` is internal: `createSolConversionUtilities` returns only `executeWrapFlow`, `executeUnwrapFlow` and `validatePendingTransaction`. Both wrappers map every status they do not name to `{ status: "error" }`, so the user sees the same result.
2. `src/bot/flows/sol-conversion.ts:267`, `result.status === "insufficient" || result.status === "unknown"` → `true` (equivalent). The other statuses that reach this line are "error", which the next line also returns as `{ status: "error" }`, and "empty", which a wrap never gives: its `ensureProceed` never returns "empty", `perform` always gives an amount, `treatZeroAmountAsEmpty` is false and `handleEmptyError` is not set.
3. `src/utils/wallet.ts:2573`, `read += 1` → `read -= 1` in `proveDropped` (timeout, detected). The loop never ends, so the tests time out. Stryker counts a timeout as detected.

The other 3 survivors are on `src/bot.ts:5116`, a line that this PR does not change: `transaction.fromToken === "SOL" && transaction.toToken === "WSOL"` → `true` (2 mutants) and `||`. They are equivalent: the only caller (`confirm_swap_`, `src/bot.ts:5256`) calls `handleSolWsolSwap` only for SOL to WSOL or WSOL to SOL, so either half of the check decides the direction.

Review 5 mutant fixes: the run on `03c6167` found 8 new survivors in `rpcProvider`. Five were the second-level labels `ac`, `edu`, `gov`, `net` and `org`, which no test named; each label now has a case. Three were in a bracket strip for IPv6 hosts, which changed nothing: an IPv6 host keeps its brackets and has no dots, so it stays whole. `a33f5d6` removes the strip. That run also showed a timeout on `isSafeIntegerNumber` → `() => undefined`, while a realchain run used the same 4 cores. Each wallet test file kills that mutant in under 300 ms, and the run on `a33f5d6` (with no other load) has no such timeout.

Review 4 mutant fixes: see **Review 4**. The run on `a009f74` found 13 new survivors, and the final head has none of them.

Review 3 mutant fixes:

1. The first run on `ff7a2ce` found 2 survivors in the new proof: `return "inconclusive"` → `return ""` at the two warnings in `readForDroppedProof`. With `""`, the caller took the result as a found status, marked it as seen and turned on history reads. `ce5e380` checks the timeout log (`history=not-used, firstStatus=none`) in the two tests for those paths, and kills both.
2. That run also found `response?.value` → `response.value` in `readStatus` (a line that this PR does not change). Finding 2 made it survive: the TypeError it causes now also ends as `TransactionOutcomeUnknownError`. `798972e` checks the timeout text in "a null single-status response counts as no status, not as a lookup failure", and kills it.

`71e5add` removed 5 survivors that an earlier run found: the 3 `kind: "unwrap"` → `""` mutants (`solConversionToast` now uses a switch with no default), `{ found: null }` → `{}` in the expiry search, and the final-check `console.error` (now asserted).

The mutant work's own result is unchanged: the **Mutants / Changed code** job passed on `95d3eb1`, and the full-file run has one survivor left. It is on a line that this PR does not change, and it is equivalent:

1. `proveGameCreationAbsent`, `if (!primary) return false;` → `if (false)`. With no endpoints, `endpoints.find(...)` on the next line returns `undefined`, and `if (!witness) return false` gives the same result. `noUncheckedIndexedAccess` needs the guard for the type of `primary`. A disable comment would also hide `if (true)`, which a test kills, so the survivor stays listed here instead.

## Review

### Review 2

An agent reviewed the 6 bug fix commits in parallel and reported 6 findings. Each is fixed with a test that fails before the fix, or rejected with a reason.

| # | Finding | Severity | Outcome | Commit |
|---|---|---|---|---|
| 1 | The history search in the expiry check found the landed transaction, but the code dropped the status. Empty history reads for about 1.2 s then led to "expired" and a resend. | Blocker | Fixed. A status that the expiry search finds counts as seen and is handled at once. 6 tests, 3 of them for the bug (the reviewer's flap test, processed, and the game-creation fallback path). | `ca23484` |
| 2 | An unknown outcome toasted "❌ Wrap failed" (Confirm Wrap, `handleSolWsolSwap`, and the unwrap toasts). | Should fix | Fixed. An "unknown" status and toasts that say it may still go through. The error card had the same bug for a send with an unknown result and is fixed too (bug 6). 8 tests. | `de44d0e` |
| 3 | The `isAtaAlreadyExistsError` retry in `wrapSolWithKeypair` is dead after `CreateIdempotent`. | Nit | Fixed. The retry and the matcher are removed; nothing else used the matcher. A failed wrap send is rethrown after one send. | `b55f7d5` |
| 4a | `transactionErrorText` duplicates the BigInt replacer in `src/evm/store.ts`. | Nit | Rejected: the outputs differ, see below. | none |
| 4b | The Confirm Wrap handler repeats the wrap and unwrap toast logic of `handleSolWsolSwap`. | Nit | Fixed. One `solConversionToast` function in `src/bot/flows/sol-conversion.ts`, used by both modules. | `de44d0e` |
| 5 | A test comment said "350 s" for the hold. | Nit | Fixed. The comment says about 310 s, and the test uses `Date.now() - 310_000`. The commit body of `cc24c1d` stays as is. | `ca23484` |
| 6 | `historyEnabledAt` was set without `getSignatureStatuses`, so the log claimed history it did not use. | Nit | Fixed. It is set only when `hasStatusesMethod`. Test: "the expiry search does not claim history without getSignatureStatuses". | `ca23484` |

Finding 4a reason, measured with both functions on the same input:

1. `{ InstructionError: [0n, { Custom: 1n }] }`: `transactionErrorText` gives `{"InstructionError":[0,{"Custom":1}]}`, the same text as the web3.js client. `json` in `src/evm/store.ts` gives `{"InstructionError":["0",{"Custom":"1"}]}`.
2. `{ value: 2n ** 60n }`: `transactionErrorText` gives `1152921504606847000`, and `json` gives `"1152921504606846976"`.
3. The EVM store keeps wei amounts above 2^53 exact as strings, so it cannot use numbers. The Solana error text must match the web3.js text that users and the error parser see, so it cannot use strings. One helper would need a mode flag for the only line they share.

Checks that found nothing:

1. A network error in the history search: the bot warns and searches again at the next block height check. It does not expire the transaction. Test: "a failed expiry search warns and searches again at the next block height check". Changed in review 3: a failed read restarts the full proof, and a non-network error ends as an unknown outcome.
2. A history result with `err`: the transaction fails with its error text and is not resent. Test: "a failed status from the expiry search fails the transaction instead of expiring it".
3. A processed-only status from the expiry search rules out expiry while later reads are empty.
4. The final check after the timeout searches history once and reports expiry after that (`28226ff`). Changed in review 3: the final check needs the same 3-read proof.
5. The other callers of `confirmTransaction` and `sendAndConfirmWithResubmits`: token transfer, withdraw-all, the fee sweeper, swap setup, `src/utils/transaction-runner.ts` and `src/utils/game.ts`. They see the same errors as before, and a landed transaction now confirms in place of a resend.
6. A dropped transaction: 1 extra RPC call. It expires at the same check as before (1.2 s in "confirmTransaction throws when blockhash expires", the same as on `main`), and at 8.4 s in "confirmTransaction does not repeat a history search that already came back empty". Changed in review 3: the drop now needs 3 reads, so it expires at 5.2 s and 12.4 s.
7. `CreateIdempotent` for classic SPL and Token-2022: the instruction data is `[1]` and the program is right for both.
8. The partial unwrap plan keeps the plain Create (`[0]`) after it closes the account in the same transaction. `tests/token-kit.instructions.test.ts` covers it for both token programs.
9. `transactionErrorText` output without BigInt is the same as `JSON.stringify`.
10. The "all" text shows only for **Unwrap All**. A partial unwrap still shows its amount.
11. The wrap toasts for success, not enough SOL and failure follow the flow status.
12. All new bug tests fail on `95d3eb1` and pass on this head: the 5 bug tests under **Bugs fixed**, the 6 finding 1 tests, the 8 finding 2 tests and the 2 finding 3 tests. Measured by running the head's test files on a `95d3eb1` worktree.

Other review notes:

1. Self-check of the diff: the PR adds 0 `as any`, 0 `@ts-ignore`, 0 `eslint-disable` and 0 non-null `!`. It removes two non-null `!` in `sendTransaction`. The new tests use `WalletManager.createForTest`, `fake<T>()`, typed bracket access to private members (`wallet["throttle"]`), `stubInstantTimers`, `withinTestDeadline` and `useWalletConfirmationClock`, as in PR #458.
2. A disable at `proveGameCreationAbsent` was removed after the final full run. It hid `if (!primary)` → `true`, which a test kills on `main`. That mutant is scored again and killed.
3. Each rewrite was checked against its callers and data sources. The two that depend on other files: `src/utils/token-kit.ts` decodes the WSOL rent reserve from an unsigned u64 (item 38), and `src/utils/token-metadata.ts` caches the first decimals result (item 29).
4. Two mutants that were first planned as exclusions were not equivalent: `body.error ||` in the recovery RPC and `retryAttempts && MAX_RETRIES` in `sendVersionedTransactionWithRetry`. Tests kill both.

### Review 3

The reviewer checked `71e5add` and reported 4 findings. Findings 1 to 3 are fixed. Finding 4 needs no change.

| # | Finding | Severity | Outcome | Commit |
|---|---|---|---|---|
| 1 | One empty history read past the deadline still led to a resend. A node that is behind, or a history read that flaps, made a landed transaction look dropped (probes H and I). | Should fix | Fixed. A resend needs 3 empty history reads 2 s apart for the signature being confirmed, from the bot's RPC and the other configured RPCs (review 4 limits these to RPCs on another host with a fresh answer). Design, reasons and cost: **Areas that need a careful look**, item 1. 13 new or changed tests. | `79351ab` |
| 2 | An RPC that rejects history searches ended with a plain `Error`, a hard failure. | Nit | Fixed, and widened: every failed status read after the send (the poll and the final check) now ends as `TransactionOutcomeUnknownError` with the original message as its `cause`. A failed read never proves that the transaction failed. 3 tests that checked the rethrow were updated, and probe J has a test. | `fff33b5`, `79351ab` |
| 3 | The test "a landed transaction that the expiry search finds confirms even if later history reads are empty" did not check later reads. | Nit | Fixed. Renamed to "a landed transaction that the expiry search finds confirms at once". | `a8a89d8` |
| 4 | `tests/errors.test.ts` and `tests/sol-conversion.flows.test.ts` fail on `9aff1e2`. | Note | No change. They fail there only because the module `src/utils/errors/transaction-outcome` does not exist on `9aff1e2`. The behavior tests in `tests/wallet-transactions.flows.test.ts` and `tests/sol-wsol-swap.test.ts` fail on behavior. | none |

The reviewer's probes, run on worktrees of both heads with a fake clock:

| Probe | `71e5add` | Final head |
|---|---|---|
| A to E | pass | pass, same result |
| F | expired at 4.8 s (4 history reads) | expired at 8.8 s (6 history reads) |
| G | expired at 1.2 s | expired at 5.2 s |
| H (one empty read, then found) | expired at 1.2 s after 1 read, then resent | confirmed at 3.2 s after 2 reads |
| I (empty poll read after 8 s, then found) | expired at 1.2 s, then resent | confirmed at 3.2 s |
| J (history search always rejects) | plain `Error` at 8 s | `TransactionOutcomeUnknownError` at 8 s |

New and changed tests for review 3. Each fails on the `71e5add` source and passes on the final head (measured by running the final test files against the `71e5add` source):

1. `tests/wallet.confirmation.mutants.test.ts`: "one empty history read before 8 s does not call a landed transaction expired" (probe H), "after 8 s, the poll's own empty history read does not call a landed transaction expired" (probe I), "a dropped transaction is called expired after three empty history reads 2 s apart", "a failed read in the proof starts the proof again at the next block height check", "another RPC's history confirms any transaction past its deadline", "empty answers from this RPC and another RPC prove the transaction was dropped", "when no other RPC answers, the drop is not proven and nothing is resent", "an RPC that rejects every history search ends as an unknown outcome, not a hard error" (probe J), "a reply from another RPC without a status list does not count as an empty answer", "a failed lookup of the other RPCs leaves the drop unproven", "a processed status from another RPC blocks the proof that the transaction was dropped", and new timings in "checks the block height exactly one check interval after the start".
2. `tests/wallet.confirm-and-send.test.ts`: "confirmTransaction throws when blockhash expires" (5.2 s), "after 8 s, a dropped transaction still needs three spaced history reads of its own" (12.4 s) and "the final check reports expiry only after three spaced history reads".
3. `tests/wallet.transactions.test.ts`: "logs a non-network status error %p and ends as an unknown outcome without polling again" and "a non-transient error from the final provider read ends as an unknown outcome".
4. `tests/wallet-mutation-bounds.test.ts`: "a status lookup that rejects without an error object ends as an unknown outcome".
5. The reviewer's flap test stays: "a game creation that another RPC's history finds confirms even if that RPC then answers without it".

Other review 3 changes:

1. `ff7a2ce`: `tests/wallet.token-page.mutants.test.ts` left the verified token list empty after its tests. Then "buildWalletTokenLines batches price lookups and reuses cached values" in `tests/wallet-ui.test.ts` failed when the `tests/wallet*` files ran in one process. The file now restores the list in `afterAll`. `bun run test` was not affected, because it runs with `--isolate`, so each file gets a fresh module state.
2. `fetchStatus` no longer checks for `getSignatureStatuses` before the game-creation fallback. The fallback asks the other RPCs, so the bot's own client methods do not matter there.
3. The Stryker disable for `result?.value[0]` in the fallback read is removed. A reply without a status list now throws on purpose, so it never counts as an empty answer, and a test checks it.

Checks that found nothing (from the reviewer, re-checked on the final head):

1. `processed`, `confirmed`, `finalized` and `err` from the expiry search.
2. A 429 and a non-transient error in the search.
3. Flapping reads, including the reviewer's flap test.
4. The final check after 45 s.
5. The game-creation path.
6. A dropped transaction still resends once, and the loop is bounded.
7. The unknown-outcome texts for **Confirm Wrap**, `handleSolWsolSwap`, **Unwrap** and **Unwrap All**, and the other outcome texts.
8. `b55f7d5`: the removed retry was dead.
9. Finding 4a stays rejected: the reviewer agrees that the two outputs differ.
10. The typed fakes in the new tests.

### Review 4

The reviewer checked `798972e` and reported 6 items. Items 1 to 4 are fixed in the code, and items 5 and 6 are fixed in this body. The tests in `tests/wallet.drop-proof-witnesses.test.ts` were run against the `798972e` source, with the new helper modules and a `getBlockHeight` fake added. 17 of its 19 tests fail there and pass on the final head. The 2 that pass are controls that must expire on both: "an empty answer from another RPC at the deadline slot" and "one fresh empty answer is enough when another RPC is behind". The `tests/wallet.game-recovery.mutants.test.ts` tests call `recoveryEndpoints`, which `798972e` does not have.

| # | Item | Outcome | Commit | Tests |
|---|---|---|---|---|
| 1 | A failed mainnet fallback check left the bot's own RPC as the only witness (probes K1 and K2). | Fixed. The check gives mainnet, another cluster, or failed. A failed check makes the proof inconclusive and is checked again after 5 s, not cached for 60 s. The check asks only the bot's RPC and compares with a constant genesis hash, so the public endpoint gets no genesis request. | `67a0867`, `a009f74` | "a failed mainnet fallback check leaves the drop unproven", "a rate limited mainnet fallback is no answer, so the drop stays unproven" (`tests/wallet.drop-proof-witnesses.test.ts`), "a fallback check that gets %s is incomplete and is checked again after 5 s" (3 cases), "a fallback check of a cooling RPC sends nothing and is incomplete", "another cluster has no fallback, and its endpoint list is complete" (`tests/wallet.game-recovery.mutants.test.ts`) |
| 2 | A second key on the same provider counted as a witness (probe L). | Fixed. Only an RPC on another host counts. One helper, `independentWitnesses`, serves the drop proof and `proveGameCreationAbsent`. | `a009f74` | "a second key on the bot's own provider is not a witness", "the bot's own RPC under another spelling is not a witness" (probe M) |
| 3 | An empty answer from a node that is behind counted. | Fixed. The block height check uses `getEpochInfo` and keeps the deadline slot. An empty answer counts only at or past that slot. The test fakes now return real slots, and `tests/helpers/chain.ts` holds the shared values. | `67a0867`, `a009f74`, `abd7d6a`, `17a6b3f`, tests in `d1c8bb0` | "an empty answer from another RPC %s" and "an empty answer from this bot's RPC %s" (one slot behind, at the deadline slot), "a status reply without a slot is not an empty answer", "one fresh empty answer is enough when another RPC is behind", "an own answer with %s as its slot is not an empty answer" (text, a fraction), "an own answer with a bigint slot counts" |
| 4 | After an inconclusive proof, the next proof ran at the next 1 s block height check, so a stuck transfer read every RPC each second. | Fixed. The next proof waits 2 s. A witness in a rate-limit cooldown gets no request and counts as no answer. | `a009f74`, tests in `d1c8bb0` | "a transfer that another RPC holds unconfirmed is read at most once per 2 s", "a stale proof because %s waits 2 s" (2 cases), "the next proof runs when the 2 s wait has just passed", "a witness in a rate limit cooldown gets no request, and counts as no answer", "a game creation does not read a cooling witness" |
| 5 | The body said each read asks for "every signature of the transaction". | Fixed in **Areas that need a careful look** 1a, the review 3 table and **Done when**: each read asks only for the signature being confirmed. | body | none |
| 6 | The body did not explain the blockhash context of the 4 s delay. | Fixed in **Areas that need a careful look** 1i. | body | none |

The reviewer's probes, run on `798972e` and on `a009f74` with a fake clock (the later commits `abd7d6a` and `17a6b3f` only change how a reply slot is parsed, and the tests above cover it), each probe in its own process (the rate-limit cooldowns are module state). The probe file fakes `getBlockHeight`, and the new code reads `getEpochInfo`, so the file was adapted: the same fakes, plus `getEpochInfo` and a context slot of 5,000. The probes answer `getGenesisHash` with "GEN", which is not the mainnet hash, so the new code treats the cluster as one with no public fallback (the devnet case). A second variant answers with the mainnet hash.

| Probe | `798972e` | `a009f74`, "GEN" | `a009f74`, mainnet hash |
|---|---|---|---|
| K1 (mainnet 429s the genesis check) | expired at 5.2 s on the bot's reads only | expired at 5.2 s: another cluster, so the bot's reads decide. 1 request (the bot's `getGenesisHash`) | unknown at 45.2 s: the public endpoint 429s every status read. 8 requests |
| K2 (mainnet 429s the status read) | unknown at 45.2 s, 40 requests | expired at 5.2 s (another cluster) | unknown at 45.2 s, 8 requests |
| L (second key is the only other answer) | expired at 5.2 s on the second key | expired at 5.2 s (another cluster). The second key gets no request | unknown at 45.2 s. The second key gets no request |
| M (own RPC with a trailing slash) | expired at 5.2 s, with the bot's RPC under the slash spelling read as a witness | expired at 5.2 s. 1 request | expired at 5.2 s: the public endpoint answered empty at a fresh slot, a real witness |

Request counts for one transaction with one witness on another host, measured with a counting fake and the fake clock (`798972e`, then `a009f74`):

| Case | Outcome | Requests | Witness reads | Own history reads |
|---|---|---:|---:|---:|
| Dropped | expired at 5.2 s, both | 11, then 11 | 3, then 3 | 3, then 3 |
| Landed | confirmed at 1.2 s, both | 7, then 7 | 1, then 1 | 1, then 1 |
| Stuck (the witness holds it unconfirmed) | unknown at 45.2 s, both | 192, then 156 | 38, then 20 | 132, then 114 |

Mutant fixes for review 4: the first changed-code run on `a009f74` found 13 new survivors. `d1c8bb0` kills 11 with tests: the cooldown boundary and the lane reset, the genesis hash value, reply slots that are text, fractions or bigints, one fresh witness next to a stale one, the 2 s wait after each kind of unproven proof, and a proof that runs exactly when the wait ends. `abd7d6a` removes one equivalent (a `typeof` check before `Number.isSafeInteger`, which is false for other types anyway). The last one was `read.slot !== undefined` → `true` in the freshness check, which is equivalent because `undefined >= slot` is false too. A disable comment for it also hid 3 mutants that tests kill, so `17a6b3f` reads a missing slot as -1 (before every real slot) in place of the disable. The new expression has no equivalent mutant.

Design note: the reviewer suggested a fallback check that fails safe. The constant genesis hash goes further: the bot never asks the public endpoint for its hash, so the check cannot fail on a public rate limit, and each check is 1 request in place of 2.

### Review 5

The reviewer checked `17a6b3f` and reported one should-fix (item 1) and two nits (items 2 and 3). Items 1 and 2 are fixed in the code, and item 3 is in this body.

| # | Item | Outcome | Commit | Tests |
|---|---|---|---|---|
| 1 | The bot's own read in the drop proof went through the endpoint manager, which fails over to the other configured RPCs and to the public fallback. The witnesses were compared with the active endpoint, so one host could answer both (probe P1: expired at 5.2 s, with every own and witness read on the public endpoint). | Fixed. `RpcEndpointManager.pinActiveEndpoint()` gives the active endpoint and a read that goes only to it: no failover, no promotion, and the 5 s read timeout. The proof reads its own status with it and compares the witnesses with the same endpoint. A pinned read that fails makes the proof inconclusive. I chose the pinned read over "a read from another host is no answer", because the manager does not report which endpoint answered. Normal confirmation polling keeps the failover: a status that any RPC finds is real, and the poll's empty answers never count for the proof. The wallet takes an `rpcEndpointManager` option, so the tests can inject a real manager. | `5895b72` | "an own read that fails over to the public fallback does not prove a drop" and "an own read that fails over to the witness provider does not prove a drop" (`tests/wallet.drop-proof-failover.test.ts`, the real `RpcEndpointManager` with a fake connection for each endpoint). "reads only the active endpoint, with no failover and no promotion", "follows the endpoint that is active when it is pinned" and "a hung pinned read ends after the read timeout" (`tests/rpc-endpoints.test.ts`) |
| 2 | Another spelling of one provider counted as a witness: a trailing dot, `www.`, or another subdomain (probe P2: expired at 5.2 s on key B alone). | Fixed. `rpcProvider` compares the registrable domain without a trailing dot (see **Areas that need a careful look** 1c). An IP address is compared as it is, because the bot cannot resolve who runs it. The test fakes used subdomains of one test domain (for example `primary.drop.test` and `witness.drop.test`) for different providers, so 6 test files now use one domain for each provider (`primary-drop.test`). `a33f5d6` kills the mutants that the first changed-code run found in `rpcProvider`. | `03c6167`, `a33f5d6` | "the bot's own provider under %s is not a witness" (a trailing dot and port, `www`, another subdomain; `tests/wallet.drop-proof-witnesses.test.ts`). "rpcProvider" in `tests/rpc-endpoints.test.ts`: one provider for a trailing dot, `www`, two Helius subdomains, two `.co.uk` subdomains and upper case; two providers for two `.co.uk` domains, two domains, two IPv4 and two IPv6 addresses; each second-level label; and the provider of localhost, an IPv4 and an IPv6 address |
| 3 | A `getEpochInfo` reply without `blockHeight` stops expiry. | No code change: the result is "⏳ Still confirming" at 45 s, the safe side, and Agave always sends the field. Added to **Areas that need a careful look** 1b. | body | none |

How the new tests fail before the fixes:

1. Item 1: `17a6b3f` has no `rpcEndpointManager` option, so I ran the two failover tests on the new code with only the old own read put back (`readOwnStatus(true)` through the failover proxy, and the witnesses compared with `this.connection.rpcEndpoint`). Both end "expired before confirmation". With the fix, both end as unknown at 45 s.
2. Item 2: with the old hostname comparison put back, the 3 probe P2 cases expire at 5.2 s. `rpcProvider` does not exist on `17a6b3f`.
3. The real manager reads the clock on each call, so the shared confirmation clock now takes a read cap (500 by default, 10,000 in the failover tests).

### Disable audit

Each `Stryker disable` that this PR adds, with the mutants that the full report on `95d3eb1` shows as ignored on that line. Line numbers are on the final head. The ignorers and `stryker.conf.mjs` are unchanged.

| Line | Mutator | Mutants hidden | Verdict |
|---|---|---|---|
| `wallet.ts:2180` | ArrayDeclaration | `["Stryker was here"]` | Correct: `createTransferCheckedInstruction` in `src/utils/token-kit.ts` never reads `_multiSigners` |
| `wallet.ts:2396` | StringLiteral | `""` | Correct: the `catch` drops the `Promise.any` rejection and its message |
| `wallet.ts:2804` | ObjectLiteral | `{}` | Correct: `sendVersionedTransactionWithRetry` defaults to `skipPreflight: false`, `"confirmed"` and `BigInt(3)` |
| `wallet.ts:2935` | OptionalChaining | `result.priorityFeeEstimate` | Correct: a TypeError reaches the same `catch`, which returns the minimum fee |
| `wallet.ts:2937` | StringLiteral | `""` | Correct: the `catch` drops this message and returns the minimum fee |
| `wallet.ts:3012` | StringLiteral | `""` | Correct: `Promise.any` drops this message, and the caller reports an unknown outcome |
| `wallet.ts:3450` | StringLiteral | `""` | Correct: every other throttle key starts with `wallet:` or `mint:`, so `""` paces blockhash reads the same way |

The disable at `wallet.ts:2680` (ObjectLiteral) is on `main` and unchanged. Review 4 removed the ArrowFunction disable at the old mainnet fallback (`wallet.ts:2980` on `798972e`), because `a009f74` rewrote that code. Review 3 removed one disable: the OptionalChaining disable on `result?.value[0]` in the game-creation fallback read. That read now throws on purpose for a reply without a status list (so the reply never counts as an empty answer), and "a reply from another RPC without a status list does not count as an empty answer" checks it. So the PR now adds 7 disables. On `95d3eb1` the ignored count was 78: 67 log-text strings from the `console-text` ignorer, 1 disable on `main`, and 10 mutants under the 9 disables of that time. The full-file run was not repeated on the final head; the changed-code run covers the changed lines.

## Evidence

1. `main` (`851c7f0`), full Stryker on `src/utils/wallet.ts`: 2,429 mutants, 1,898 killed, 68 ignored, 432 survived, 18 without coverage, 13 timeouts.
2. Mutant-work commit `95d3eb1`, full Stryker on the same file: 2,350 mutants, 2,271 killed, 78 ignored, 1 survived (listed above), 0 without coverage, 0 timeouts. Score 99.96%. There are 79 fewer mutants because the rewrites removed code.
3. Each of the 463 open rows on `main` was matched to the `95d3eb1` report by mutator, column, replacement and line text. This gives the counts under **Scope**.
4. Local checks on the final head `a33f5d6`: `bun run format:check`, `bun run lint` and `bun run typecheck` pass. Tests with coverage pass for contract v0.3.0 (7,013 pass, 0 fail) and v0.2.0 (7,012 pass, 1 contract-specific skip as on `main`, 0 fail). `scripts/check-coverage.ts` reports 100% with no missing lines.
5. `git diff --stat 8f795b6 HEAD` (the merge base) shows 48 files, all part of this PR, and the same diff for `package.json`, `bun.lock` and `.npmrc` prints nothing. The branch contains `main` at `8f795b6`. `main` has 2 newer commits (`abf7e82`, `6f0bb41`) that touch none of this PR's files and merge cleanly; I did not merge them, so the review diff stays the same.
6. Changed-code mutants on `a33f5d6`: see **Changed-code mutants**.
7. User-like check on the final head (`final8`, run on `a33f5d6`, and `final7` on `03c6167`): see **User-like check**. Bug 1's step pays once (50,005,000 lamports).
8. CI on the final head `a33f5d6`: **CI / Required**, **Static checks**, **Validate**, **Verify tested source tree**, **Mutants / Changed code**, **CodeQL** and the 3 **Analyze** jobs pass. The publish and weekly-mutant jobs are skipped, as on every PR.

## Done when

- [x] Each mutant in `src/utils/wallet.ts` is killed, rewritten, a listed bug fix, or excluded with an exact reason (one equivalent survivor is listed).
- [x] The 5 bugs from the user-like check and bug 6 from the review are fixed, each with a test that fails on `95d3eb1`.
- [x] Each review 2 finding is fixed with a test that fails before the fix, or rejected with a reason under **Review 2**.
- [x] Review 3 findings 1 to 3 are fixed with tests that fail on `71e5add` (**Review 3**). Finding 4 needs no change, with the reason.
- [x] Review 4 items 1 to 4 are fixed with tests that fail on `798972e`, and items 5 and 6 are fixed in this body (**Review 4**).
- [x] Review 5 items 1 and 2 are fixed with tests that fail before the fixes, and item 3 is in this body (**Review 5**).
- [x] A dropped transaction needs 3 empty history reads 2 s apart for the signature being confirmed, from the bot's own RPC (with no failover) and from RPCs of another provider, before a resend. It is resent 4 s later than on `71e5add` (5.2 s against 1.2 s in the unit test).
- [x] Format, lint, typecheck, both contract versions and the 100% line coverage gate pass on the final head.
- [x] The changed-code mutants run against `origin/main` leaves no survivor in changed lines without a reason.
- [x] The realchain runs after review 5 (`final7` on `03c6167`, `final8` on the final head) match `base4` (`798972e`) apart from timing: bug 1's step pays once, every balance matches, and the drop steps send as before.
- [ ] Agent review.
- [ ] User-like check.

## User-like check

**Result:** before the fixes, main (`851c7f0`) and the mutant-work head (`95d3eb1`) gave the same result in every step on a real local Solana chain. Replies, `sendTransaction` counts, landed statuses and every lamport and token balance matched, after masking signatures, blockhashes and times. So the mutant work causes no regression in these flows. The check found 5 bugs that are on main too. Their fixes are now on this branch (see **Bugs fixed**). The run on the review 2 head (`final2`, `71e5add`) matched the fix run (`fix4`) in every balance. After review 3, `base3` (`71e5add` again) and `final3` (`ce5e380`) match in every balance and landed status, and bug 1's step pays once. After review 4, `base4` (`798972e`) and `final6` (`17a6b3f`) match the same way. After review 5, `final7` (`03c6167`) and `final8` (the final head) match `base4` the same way.

### Setup

1. Chain: `solana-test-validator` from Agave v4.4.1 (each run records `solana cluster-version`: 4.4.1). The bot's RPC goes through a proxy on the same validator, and its WebSocket goes straight to the validator PubSub port.
2. Fakes: Telegram, the oracle, Jupiter, the price feeds and the other HTTPS hosts stay fake, as in `harness/`.
3. Isolation: the validator, the fakes and the bot run in one Podman container with `--network none` and `docker.io/oven/bun:1.4.5`. Each run checks that a public DNS lookup fails (`ISOLATION OK: EAI_AGAIN`).
4. Wallets: airdrops to the wallets the bot derives for alice (5 SOL), bob (2 SOL) and carol (1 SOL). The outside address is a throwaway key with nothing on it.
5. Tokens:
   a. `RCS` is a classic SPL mint with 6 decimals. `RCT` is a Token-2022 mint with 9 decimals.
   b. Alice gets 1000 RCS, 500 RCT and 0.25 WSOL.
   c. Carol, bob and the outside address have no token accounts at the start.
6. RPC proxy: it forwards every call and records each `sendTransaction`. A step can arm it for its next send:
   a. `hold` forwards the transaction but holds the reply until the bot gives up.
   b. `drop` loses the first send and answers with its signature.
   c. `drop-all` loses every send of the step, rebroadcasts too.
   d. `pair` holds the first send until a second send arrives, then forwards both.
7. Measurement: after each step, the runner records the bot's texts, the sends, the landed status of each signature, and the exact balances. It reads the balances straight from the validator, not through the proxy.
8. Runs: `main4` (`851c7f0`) and `head4` (`95d3eb1`) ran at the same time on the same machine. `fix3` ran with the fix series before it was on the branch. After the merge of `8f795b6`, `main5` (`851c7f0`) and `fix4` (`28226ff`, the fix series) were run again as references, and `final2` ran on `71e5add`. For review 3, `base3` ran on `71e5add` and `final3` on `ce5e380` (its `src/` is the same as `798972e`; only one test file differs). For review 4, `base4` ran on `798972e`, `final5` on `d1c8bb0`, and `final6` on `17a6b3f`. For review 5, `base4` ran again on `798972e`, `final7` on `03c6167`, and `final8` on the final head `a33f5d6`. Scripts: `realchain/` on `claude/user-check-harness`.

### Results before the fixes (main4 and head4)

Balances are lamports, with raw token units in brackets. "same" means head's replies equal main's. The balances column is one value because main and head had equal balances after every step.

| # | Step | main | head | sendTransaction (main/head) | Landed (main/head) | Balances after the step (lamports; token raw units), main = head |
|---|---|---|---|---|---|---|
| 1 | alice: /start | Solana address 🔎 <alice> (Tap to copy) SOL: 5 SOL ($750) WSOL: 0.25 ($37.5) RCS: 1000 ($500) RCT: 500 ($1,000) | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 2 | bob: /start | Solana address 🔎 <bob> (Tap to copy) SOL: 2 SOL ($300) | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 3 | carol: /start | Solana address 🔎 <carol> (Tap to copy) SOL: 1 SOL ($150) | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 4 | bob@group: hi from bob | (no reply) | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 5 | carol@group: hi from carol | (no reply) | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 6 | alice: /wallet | Solana address 🔎 <alice> (Tap to copy) SOL: 5 SOL ($750) WSOL: 0.25 ($37.5) RCS: 1000 ($500) 0% RCT: 500 ($... | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 7 | alice raw callback "wallet_page_1" | Solana address 🔎 <alice> (Tap to copy) SOL: 5 SOL ($750) WSOL: 0.25 ($37.5) RCS: 1000 ($500) 0% RCT: 500 ($... | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 8 | alice: /balance | Solana address 🔎 <alice> (Tap to copy) SOL: 5 SOL ($750) WSOL: 0.25 ($37.5) RCS: 1000 ($500) 0% RCT: 500 ($... | same | 0/0 | none / none | alice 5000000000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2000000000; carol 1000000000; outside 0 |
| 9 | alice@group reply "/tip 0.01 SOL" to bob's message | ⏳ Tip of 0.01 SOL ($1.5) to @bob… / ✅ Tip of 0.01 SOL ($1.5) to @bob sent / 💸 @alice sent you 0.01 SOL ($1.5). | same | 1/1 | confirmed / confirmed | alice 4989995000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000; outside 0 |
| 10 | carol@group reply "/tip 1 <RCS>" to bob's message | ❌ Not enough RCS. Deposit more with /deposit or lower the amount. | same | 0/0 | none / none | alice 4989995000 (RCS 1000000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000; outside 0 |
| 11 | alice@group reply "/tip 5 RCS" to carol's message | ⏳ Tip of 5 RCS ($2.5) to @carol… / ✅ Tip of 5 RCS ($2.5) to @carol sent / 💸 @alice sent you 5 RCS ($2.5). | same | 1/1 | confirmed / confirmed | alice 4987950720 (RCS 995000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 5000000); outside 0 |
| 12 | alice@group reply "/tip 5 <RCS>" to carol's message | ⏳ Tip of 5 RCS ($2.5) to @carol… / ✅ Tip of 5 RCS ($2.5) to @carol sent / 💸 @alice sent you 5 RCS ($2.5). | same | 1/1 | confirmed / confirmed | alice 4987945720 (RCS 990000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 0 |
| 13 | alice: /withdraw <outside> 0.1 SOL | ⏳ Withdrawal of 0.1 SOL… / ✅ Withdrawal of 0.1 SOL sent 🔗 View transaction | same | 1/1 | confirmed / confirmed | alice 4887940720 (RCS 990000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 |
| 14 | alice: /withdraw <outside> 10 RCS | ⏳ Withdrawal of 10 RCS… / ✅ Withdrawal of 10 RCS sent 🔗 View transaction | same | 1/1 | confirmed / confirmed | alice 4885896440 (RCS 980000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 10000000) |
| 15 | alice: /withdraw <outside> 10 <RCS> | ⏳ Withdrawal of 10 RCS… / ✅ Withdrawal of 10 RCS sent 🔗 View transaction | same | 1/1 | confirmed / confirmed | alice 4885891440 (RCS 970000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000) |
| 16 | alice: /withdraw <outside> 7 RCT | ❌ Unknown token RCT | same | 0/0 | none / none | alice 4885891440 (RCS 970000000, RCT 500000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000) |
| 17 | alice: /withdraw <outside> 7 <RCT> | ⏳ Withdrawal of 7 RCT… / ✅ Withdrawal of 7 RCT sent 🔗 View transaction | same | 1/1 | confirmed / confirmed | alice 4883812360 (RCS 970000000, RCT 493000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 18 | alice: /wallet | Solana address 🔎 <alice> (Tap to copy) SOL: 4.88381236 SOL ($732.57) WSOL: 0.25 ($37.5) RCS: 970 ($485) 0% ... | same | 0/0 | none / none | alice 4883812360 (RCS 970000000, RCT 493000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 19 | alice press /Settings/ | ⚙️ Settings Choose an option: / toast: ⚙️ Settings | same | 0/0 | none / none | alice 4883812360 (RCS 970000000, RCT 493000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 20 | alice press /Unwrap WSOL/ | 🧼 Unwrap WSOL Native SOL: 4.88381236 WSOL: 0.25 Unwrap converts WSOL back to native SOL and closes the WSOL... / toast: 🧼 Ready to unwrap WSOL | same | 0/0 | none / none | alice 4883812360 (RCS 970000000, RCT 493000000000, WSOL 250000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 21 | alice press /Unwrap All/ | ⏳ Unwrapping… Unwrapping 0 WSOL to SOL... This usually takes a few seconds. / ✅ Unwrap Completed Unwrapped 0.25 WSOL to SOL 🔗 View transaction / toast: ✅ WSOL unwrapped | same | 1/1 | confirmed / confirmed | alice 5135846640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 22 | alice: /wallet | Solana address 🔎 <alice> (Tap to copy) SOL: 5.13584664 SOL ($770.38) RCS: 970 ($485) 0% RCT: 493 ($986) 0% | same | 0/0 | none / none | alice 5135846640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 23 | alice press /Settings/ | ⚙️ Settings Choose an option: / toast: ⚙️ Settings | same | 0/0 | none / none | alice 5135846640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 24 | alice press /Wrap SOL/ | 🔧 Wrap SOL Native SOL: 5.13584664 WSOL: 0 Convert native SOL to WSOL tokens for DeFi operations. Quick Wrap... / toast: 🔧 Select wrap amount | same | 0/0 | none / none | alice 5135846640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 25 | alice press /Custom/ on /Wrap SOL/ | ✏️ Custom Wrap Amount Reply to this message with the amount of SOL you want to wrap. Examples: • 0.5 • 1.25... / toast: Send the amount as a message | same | 0/0 | none / none | alice 5135846640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 26 | alice reply "0.02" to /Reply to this message/Please type/Enter/Send the/address/i | ✅ Wrap Confirmation Amount: 0.02 SOL → WSOL Available SOL: 5.13584664 Current WSOL: 0 ⚠️ Please confirm thi... | same | 0/0 | none / none | alice 5135846640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 27 | alice double-tap /Confirm Wrap/ | ⏳ Wrapping… Wrapping 0.02 SOL to WSOL... This usually takes a few seconds. / ⏳ Wrapping… Wrapping 0.02 SOL to WSOL... This usually takes a few seconds. / ✅ Wrap Completed Wrapped 0.02 SOL to WSOL 🔗 View transaction / toast: ✅ Wrap 0.02 SOL submitted / ✅ Wrap Completed Wrapped 0.02 SOL to WSOL 🔗 View transaction / toast: ✅ Wrap 0.02 SOL submitted | same | 2/2 | confirmed / confirmed | alice 5113802360 (RCS 970000000, RCT 493000000000, WSOL 20000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 28 | alice: /wallet | Solana address 🔎 <alice> (Tap to copy) SOL: 5.11380236 SOL ($767.07) WSOL: 0.02 ($3) RCS: 970 ($485) 0% RCT... | same | 0/0 | none / none | alice 5113802360 (RCS 970000000, RCT 493000000000, WSOL 20000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 29 | alice press /Settings/ | ⚙️ Settings Choose an option: / toast: ⚙️ Settings | same | 0/0 | none / none | alice 5113802360 (RCS 970000000, RCT 493000000000, WSOL 20000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 30 | alice press /Unwrap WSOL/ | 🧼 Unwrap WSOL Native SOL: 5.11380236 WSOL: 0.02 Unwrap converts WSOL back to native SOL and closes the WSOL... / toast: 🧼 Ready to unwrap WSOL | same | 0/0 | none / none | alice 5113802360 (RCS 970000000, RCT 493000000000, WSOL 20000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 31 | alice press /Unwrap All/ | ⏳ Unwrapping… Unwrapping 0 WSOL to SOL... This usually takes a few seconds. / ✅ Unwrap Completed Unwrapped 0.02 WSOL to SOL 🔗 View transaction / toast: ✅ WSOL unwrapped | same | 1/1 | confirmed / confirmed | alice 5135836640 (RCS 970000000, RCT 493000000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 32 | alice taps "confirm_wrap_10000000" and "confirm_wrap_30000000" at once | ⏳ Wrapping… Wrapping 0.01 SOL to WSOL... This usually takes a few seconds. / ⏳ Wrapping… Wrapping 0.03 SOL to WSOL... This usually takes a few seconds. / ❌ Something went wrong That didn't go through. Try again in a moment, or ask an admin if it keeps happening. / ✅ Wrap Completed Wrapped 0.01 SOL to WSOL 🔗 View transaction / toast: ✅ Wrap 0.03 SOL submitted / toast: ✅ Wrap 0.01 SOL submitted | same | 2/2 | confirmed, confirmed with {"InstructionError": [0, "IllegalOwner"]} / confirmed, confirmed with {"InstructionError": [0, "IllegalOwner"]} | alice 5123787360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 100000000 (RCS 20000000, RCT 7000000000) |
| 33 | alice: /withdraw <outside> 0.05 SOL | ⏳ Withdrawal of 0.05 SOL… / ✅ Withdrawal of 0.05 SOL sent 🔗 View transaction | same | 2/2 | finalized, confirmed / finalized, confirmed | alice 5023777360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 200000000 (RCS 20000000, RCT 7000000000) |
| 34 | alice: /withdraw <outside> 0.04 SOL | ⏳ Withdrawal of 0.04 SOL… / ✅ Withdrawal of 0.04 SOL sent 🔗 View transaction | same | 2/2 | confirmed / confirmed | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 35 | alice: /withdraw <outside> 0.03 SOL | ⏳ Withdrawal of 0.03 SOL… / ⏳ Still confirming The network is slow, so this may still go through. Signature: <sig> Check it on Solscan ... | same | 23/23 | not found / not found | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 36 | bob: /wallet | Solana address 🔎 <bob> (Tap to copy) SOL: 2.01 SOL ($301.5) | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 37 | bob press /Withdraw/ | 💸 Withdraw From: <bob> Select token to withdraw: / toast: 💸 Select Token to Withdraw | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 38 | bob press /SOL/ | 📤 Send From: <bob> Balance: 2.01 SOL Quick Send Amounts: / toast: Token selected | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 39 | bob press /^MAX$/ | 📤 Send MAX (~2.00997 SOL) Step 2: Enter destination address Reply to this message with the Solana wallet ad... | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 40 | bob reply "<outside>" to /Reply to this message/Please type/Enter/Send the/address/i | ✅ Send Confirmation Amount: MAX (~2.00997 SOL) To: <outside> ⚠️ Please confirm this transaction This action... | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 2010000000; carol 1000000000 (RCS 10000000); outside 240000000 (RCS 20000000, RCT 7000000000) |
| 41 | bob press /Confirm/ | ⏳ Sending… Sending MAX (~2.00997 SOL)... This usually takes a few seconds. / ✅ Transaction Completed Sent 2.009995 SOL To: <outside> 🔗 View transaction / toast: ✅ Transaction submitted | same | 1/1 | confirmed / confirmed | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 0; carol 1000000000 (RCS 10000000); outside 2249995000 (RCS 20000000, RCT 7000000000) |
| 42 | alice: /wallet | Solana address 🔎 <alice> (Tap to copy) SOL: 4.98377236 SOL ($747.57) WSOL: 0.01 ($1.5) RCS: 970 ($485) 0% R... | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 0; carol 1000000000 (RCS 10000000); outside 2249995000 (RCS 20000000, RCT 7000000000) |
| 43 | alice raw callback "wallet_page_1" | Solana address 🔎 <alice> (Tap to copy) SOL: 4.98377236 SOL ($747.57) WSOL: 0.01 ($1.5) RCS: 970 ($485) 0% R... | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 0; carol 1000000000 (RCS 10000000); outside 2249995000 (RCS 20000000, RCT 7000000000) |
| 44 | carol: /wallet | Solana address 🔎 <carol> (Tap to copy) SOL: 1 SOL ($150) RCS: 10 ($5) | same | 0/0 | none / none | alice 4983772360 (RCS 970000000, RCT 493000000000, WSOL 10000000); bob 0; carol 1000000000 (RCS 10000000); outside 2249995000 (RCS 20000000, RCT 7000000000) |

### Paths reached

Each path below ran on both main and head. The evidence comes from `bot.log`, the proxy log and the balances.

1. `sendTransaction` and `confirmTransaction`: 18 "📤 Transaction sent" and 24 "🔍 Confirming transaction" lines on each side.
2. Tips (steps 9 to 12):
   a. Alice tips bob 0.01 SOL.
   b. Alice tips carol 5 RCS. Carol has no token account, so the bot creates one: alice pays 2,039,280 lamports of rent plus the 5,000 fee.
   c. Carol, who has no RCS account, tips 1 RCS. She gets "❌ Not enough RCS" from the missing-account path (`isMissingTokenAccountError`), and nothing is sent.
3. Withdraws (steps 13 to 17 and 36 to 41):
   a. 0.1 SOL.
   b. 10 RCS to the outside address, which has no token account. The bot creates it.
   c. 7 RCT through Token-2022. The bot creates a Token-2022 account (2,074,080 lamports of rent), and "🔍 Token … is Token-2022" shows `resolveTokenProgram`.
   d. Bob's MAX withdraw through `withdrawAllSol` ("[Withdraw SOL] Sent withdraw-all transaction"). It sent 2.009995 SOL and left bob at exactly 0.
4. Unwrap (steps 18 to 21 and 28 to 31): **Unwrap All** through `buildUnwrapWsolPlan` and `unwrapSolWithKeypair`. It unwrapped 0.25 WSOL and later 0.02 WSOL and closed the WSOL account.
5. Wallet menu and balance pages (steps 6 to 8, 18, 42 to 44): `/wallet`, `/balance` and `wallet_page_1`. They show SOL, WSOL, RCS and RCT with exact values. The proxy saw 28 `getTokenAccountsByOwner` calls on each side, from `getAllWalletTokenBalances`, `getWalletTokenBalancePage` and `discoverAdditionalTokenAccounts`.
6. Timeout, landed (step 33, `hold`): the proxy held the reply for 310.6 s (main) and 311.3 s (head) until Bun's fetch gave up. Both sides then searched the recent status cache, found nothing, and said "expired" (block height 987 against a limit of 417). Both resent the 0.05 SOL withdraw, and both copies landed. The bot reported "✅ Withdrawal of 0.05 SOL sent" once, but alice paid 100,010,000 lamports and the outside address got 0.1 SOL. This is bug 1 below. It is the same on main and head.
7. Timeout, not landed:
   a. Step 34 (`drop`): the first send was lost. The bot rebroadcast the same bytes, they landed once, and it reported "sent". Main and head are the same.
   b. Step 35 (`drop-all`): every send was lost (23 sends on each side). After 45 s, both sides ran `probeTransactionAfterTimeout` (`postTimeoutProbe=missing`). Both replied "⏳ Still confirming … Check it on Solscan before you retry". No balance changed.

### Bugs found (also on main)

All 5 bugs happen on main, so the mutant work does not cause them. **Bugs fixed** lists each fix commit, the test that fails on main, and the measurement. Before the fixes were on the branch, the patch was kept as `bugfix-465.patch` on the body branch.

1. A withdraw that timed out but landed was paid twice (step 33).
2. "Unwrapping 0 WSOL" while Unwrap All ran (steps 21 and 31).
3. The Confirm Wrap toast said "✅ Wrap 0.03 SOL submitted" when the wrap failed (step 32).
4. A transaction that failed on chain showed "❌ Something went wrong" (step 32).
5. Two wraps at the same time charged a fee for nothing (step 32).

### Review 5 run (final7 and final8 against base4)

The `base4` output from review 4 was deleted, so `base4` ran again on `798972e`. `final7` ran the same steps on `03c6167` (the review 5 fixes), and `final8` on the final head `a33f5d6`, which changes only the IPv6 branch of `rpcProvider` and tests. Compared with `python3 realchain/compare.py`, after masking signatures, blockhashes and times:

1. Every reply, balance and landed status after every step is equal, except the step 32 order below. The end balances are alice 5,003,777,360 and outside 2,199,995,000, the same as `final6`.
2. Step 33 (`hold`): 1 send in both runs (held 311.3 s in both). The first read of the proof finds the landed transaction: "confirmed in 1213ms" in both runs. Alice pays 50,005,000 lamports once.
3. Step 34 (`drop`): 2 sends in both runs. Step 35 (`drop-all`): 23 sends in both runs, and the same "⏳ Still confirming" reply.
4. Step 32: the two wraps finished in the other order, so the two "Wrap Completed" texts swap places. Both wraps landed in both runs, with equal balances. This is timing, as in earlier runs.
5. RPC calls: 1 `getGenesisHash` and 163 `getSignatureStatuses` in both runs. `final7` made 40 `getEpochInfo` calls where `base4` made 40 `getBlockHeight` calls. No line of `bot.log`, `http.jsonl` or `rpc.jsonl` names the mainnet host. The bot has one RPC, so the pinned own read and the failover read go to the same validator. Both runs logged the same 4 warnings. Each run checked that a public DNS lookup fails (`ISOLATION OK: EAI_AGAIN`).
6. `final8` (the final head) gives the same result as `final7` in every step, step 32 included: 1, 2 and 23 sends at steps 33 to 35, "confirmed in 1216ms" at step 33, the same end balances, no mainnet host, and `ISOLATION OK: EAI_AGAIN`. Against `base4`, only the step 32 order differs.

### Review 4 run (final6 against base4)

`base4` ran on `798972e`. `final6` ran the same steps on `17a6b3f`, the head after review 4. Compared with `python3 realchain/compare.py`, after masking signatures, blockhashes and times:

1. Every reply, balance and landed status after every step is equal. The end balances are alice 5,003,777,360 and outside 2,199,995,000, the same as `final3`.
2. Step 33 (`hold`): 1 send in both runs (held 309.3 s in `final6` and 310.5 s in `base4`). The first read of the proof finds the landed transaction: "confirmed in 1217ms" in `final6`, against 1219 ms in `base4`. Alice pays 50,005,000 lamports once.
3. Step 34 (`drop`): 2 sends in both runs. Step 35 (`drop-all`): 23 sends in both runs, and the same "⏳ Still confirming" reply.
4. Step 32: the two wraps reached the proxy in the other order (`pair`, then `forward`). Both wraps landed in both runs, with equal balances. This is timing, as in `final2` and `final3`.
5. RPC calls: the bot asked the validator for its genesis hash once in each run. `final6` made 40 `getEpochInfo` calls where `base4` made 40 `getBlockHeight` calls. The local validator's genesis hash is not the mainnet hash, so `final6` added no public witness. No line of `bot.log` or `http.jsonl` names the mainnet host, and no drop proof warning appears.
6. An earlier run on `d1c8bb0` (`final5`, before the last refactor) gave the same result: 1 send at step 33, confirmed in 1222 ms, and the same end balances.

### Review 3 run (final3 against base3)

`final3` ran the same steps with the drop proof. Compared with `base3` (`python3 realchain/compare.py`), after masking signatures, blockhashes and times:

1. Every balance after every step is equal, and every landed status is equal. The end balances are alice 5,003,777,360 and outside 2,199,995,000, the same as `final2`.
2. Step 33 (`hold`): 1 send in both runs. After the 310 s hold, the deadline has passed, and the first read of the proof finds the landed transaction: "confirmed in 1219ms" in `final3`, against 1215 ms in `base3`. Alice pays 50,005,000 lamports once.
3. Step 34 (`drop`): 2 sends of one signature (the lost send, then one rebroadcast) in both runs. The rebroadcast confirms at about 2.4 s ("confirmed in 2425ms" in `final3`), long before the deadline, so the proof does not run.
4. Step 35 (`drop-all`): 23 sends of one signature in both runs, and the same "⏳ Still confirming" reply. The 45 s timeout ends before the blockhash deadline on the local validator, so the proof does not run here either.
5. Step 32: the two wraps reached the proxy in the other order, so the toast for 0.01 came before the 0.03 "Wrap Completed". Both wraps landed in both runs, with equal balances. This is timing, as in `final2`.

### Review 2 run (final2)

`final2` ran the same steps on `71e5add`. Compared with `fix4` (`python3 realchain/compare.py`):

1. Every balance after every step is equal, and every landed status is equal.
2. Steps 21, 27, 31 and 32: the success toasts are the new shared texts, "✅ Unwrapped WSOL to SOL" and "✅ Wrapped SOL to WSOL", in place of "✅ WSOL unwrapped" and "✅ Wrap 0.02 SOL submitted". This is the intended change of bug 6 and review finding 4b.
3. Step 32: the two wraps reached the proxy in the other order (`pair`, then `forward`), so "Wrap Completed" for 0.03 came before 0.01. Both wraps landed in both runs, with equal balances. This is timing.
4. Step 35 (`drop-all`): the bot sent 23 times in `final2` and 22 times in `fix4` and `main5`. `main4` and `head4` sent 23 times. How many rebroadcasts fit in the 45 s window depends on timing. No send landed, and the reply is the same "⏳ Still confirming".
5. An earlier run on `b55f7d5` (`final1`, before the last refactor) gave the same result.

Compared with `main5`, `final2` differs in the places the fixes act, the same as `fix4` did:

| Step | main5 | final2 |
|---|---|---|
| 21, 31 Unwrap All | "Unwrapping 0 WSOL to SOL...", toast "✅ WSOL unwrapped" | "Unwrapping all WSOL to SOL...", toast "✅ Unwrapped WSOL to SOL" |
| 27 double-tap Confirm Wrap | toast "✅ Wrap 0.02 SOL submitted" twice | toast "✅ Wrapped SOL to WSOL" twice |
| 32 two wraps at once | 0.01 lands. 0.03 lands with `IllegalOwner` and shows "❌ Something went wrong", but its toast says "✅ Wrap 0.03 SOL submitted". | Both land: "✅ Wrap Completed" for 0.01 and 0.03, toast "✅ Wrapped SOL to WSOL" twice. |
| 33 hold | 2 sends (`hold`, then a resend), both land. Alice pays 100,010,000. The outside address gets 0.1 SOL. | 1 send (`hold`). After the expiry check at about 1.2 s, the history search finds it, and the bot reports "✅ Withdrawal of 0.05 SOL sent". Alice pays 50,005,000. The outside address gets 0.05 SOL. |
| End | alice 4,983,772,360, outside 2,249,995,000 | alice 5,003,777,360, outside 2,199,995,000 |

The end difference is exact: the extra withdraw (50,005,000) plus the failed wrap's fee (5,000), minus the 0.03 wrap that now succeeds (30,005,000), gives 20,005,000 lamports.

Checks on the fixes: see **Evidence** and **Changed-code mutants**.

### Differences between main and head (before the fixes)

There are none in `main4` and `head4`. An earlier pair (`main3` and `head3`) differed at steps 32 and 33. That was timing noise, not a regression:

1. In `main3`, the 0.03 wrap was sent after the 0.01 wrap had landed. Preflight rejected it ("Provided owner is not allowed"), and the bot retried it.
2. The last retry arrived after step 33 had started, so it took the proxy's `hold` mark. Then the 0.05 withdraw went through without a hold.
3. In `head3`, the 0.03 wrap was sent before the 0.01 wrap landed. It passed preflight and failed on chain with `IllegalOwner`.

The `pair` arm now sends both wraps to the validator together, and the step waits for both toasts. With that, `main4` and `head4` match.

### Not reached

1. `estimatePriorityFee` (wallet.ts): only game transactions use it (`priorityFee: true` in game.ts). The Timba game program is not deployed on the local validator. The proxy saw no `getPriorityFeeEstimate` call on either side.
2. `isAtaAlreadyExistsError` matching: on a real chain, a plain Create of an existing ATA fails with `IllegalOwner`, which this check did not match (bug 5). With the idempotent fix, the error no longer happens, and review finding 3 removed the matcher.
3. A wrap or unwrap whose outcome is unknown (bug 6): no step makes a wrap time out. Unit tests cover it.
4. A ticker (`RCS`, `RCT`) is "Unknown token" until someone uses its mint address once (step 16, then 17). This is the same on main and head. It comes from the token list, not from wallet.ts.
5. A real drop past the blockhash deadline: on the local validator, the 45 s confirmation timeout ends before the deadline, so the 3-read proof only ran for the landed transaction of step 33. The unit tests under **Review 3** measure the drop timings.
6. The hold lasted about 310 s, because Bun 1.4.5's fetch gives up then. The bot sets no shorter timeout on `sendTransaction`. A real RPC that answers faster with an error takes the same path. A reply that never comes was not tried.
