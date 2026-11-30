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
| Bug fixes | 0 |
| **Total** | **463** |

The PR edits only `src/utils/wallet.ts`, adds 12 new test files named `tests/wallet.*.mutants.test.ts`, and adds one row to `tests/wallet.blockhash-cache.test.ts`. It does not change `scripts/stryker-ignorers.mjs`, `stryker.conf.mjs`, `package.json`, `bun.lock` or `.npmrc`.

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
22. `isAtaAlreadyExistsError` returns `false` first for a value that is neither an `Error` nor a string. Before, it checked an empty string, with the same result.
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
34. `(this.connection as any)?.getSignatureStatuses` drops the first `?.`. `this.connection` is always set. The `as any` is on `main`; this PR adds none.
35. `gameRecoveryEndpoints` falls back to `[]`. The next line always adds `this.connection.rpcEndpoint`.
36. The genesis hash check is `Promise.all(...).then(match, () => null)`, in place of an async function with `try`/`catch`.
37. `buildAtaLookupForKnownTokens` writes the program ID to `knownTokensMap.get(mint) ?? token`. The caller builds the map from the same tokens, so the entry is always there. A test still covers a repeated mint.
38. `unwrapSolWithKeypair` drops `rentReserveLamports < 0`. `getAccount` decodes the reserve from an unsigned u64 (`src/utils/token-kit.ts`), so it is never negative. The safe-integer check stays.
39. A comment in `throttle` says why the call time is recorded before any `await`.

## Bugs fixed

None. No test found a behavior on `main` that this PR had to change.

## Changed-code mutants

The **Mutants / Changed code** job passes on the final commit `95d3eb1`, and it posted no `<!-- mutants -->` comment. A local run of `bun run scripts/mutants.ts diff origin/main` on the final commit gives the same result: 183 mutants on the changed lines, 174 killed, 9 ignored (8 log-text strings and the disable on the genesis check handler), 0 survived, 0 without coverage, 0 timeouts. "76 of 76 changes caught by a test."

The full-file run has one survivor left. It is on a line that this PR does not change, and it is equivalent:

1. `proveGameCreationAbsent`, `if (!primary) return false;` → `if (false)`. With no endpoints, `endpoints.find(...)` on the next line returns `undefined`, and `if (!witness) return false` gives the same result. `noUncheckedIndexedAccess` needs the guard for the type of `primary`. A disable comment would also hide `if (true)`, which a test kills, so the survivor stays listed here instead.

## Review

1. Agent review: not done in this session.
2. Self-check of the diff: the PR adds 0 `as any`, 0 `@ts-ignore`, 0 `eslint-disable` and 0 non-null `!`. It removes two non-null `!` in `sendTransaction`. The new tests use `WalletManager.createForTest`, `fake<T>()`, typed bracket access to private members (`wallet["throttle"]`), `stubInstantTimers`, `withinTestDeadline` and `useWalletConfirmationClock`, as in PR #458.
3. A disable at `proveGameCreationAbsent` was removed after the final full run. It hid `if (!primary)` → `true`, which a test kills on `main`. That mutant is scored again and killed.
4. Each rewrite was checked against its callers and data sources. The two that depend on other files: `src/utils/token-kit.ts` decodes the WSOL rent reserve from an unsigned u64 (item 38), and `src/utils/token-metadata.ts` caches the first decimals result (item 29).
5. Two mutants that were first planned as exclusions were not equivalent: `body.error ||` in the recovery RPC and `retryAttempts && MAX_RETRIES` in `sendVersionedTransactionWithRetry`. Tests kill both.

### Disable audit

Each `Stryker disable` that this PR adds, with the mutants that the final full report shows as ignored on that line. Line numbers are on the final commit. The ignorers and `stryker.conf.mjs` are unchanged.

| Line | Mutator | Mutants hidden | Verdict |
|---|---|---|---|
| `wallet.ts:2183` | ArrayDeclaration | `["Stryker was here"]` | Correct: `createTransferCheckedInstruction` in `src/utils/token-kit.ts` never reads `_multiSigners` |
| `wallet.ts:2360` | OptionalChaining | `result?.value[0]`, `result.value` | Correct: a TypeError rejects that endpoint like the throw below, and `Promise.any` drops both |
| `wallet.ts:2367` | StringLiteral | `""` | Correct: the `catch` drops the `Promise.any` rejection and its message |
| `wallet.ts:2643` | ObjectLiteral | `{}` | Correct: `sendVersionedTransactionWithRetry` defaults to `skipPreflight: false`, `"confirmed"` and `BigInt(3)` |
| `wallet.ts:2774` | OptionalChaining | `result.priorityFeeEstimate` | Correct: a TypeError reaches the same `catch`, which returns the minimum fee |
| `wallet.ts:2776` | StringLiteral | `""` | Correct: the `catch` drops this message and returns the minimum fee |
| `wallet.ts:2851` | StringLiteral | `""` | Correct: `Promise.any` drops this message, and the caller reports an unknown outcome |
| `wallet.ts:2913` | ArrowFunction | `() => undefined` | Correct: the caller checks `fallback ?`, so `undefined` and `null` take the same path |
| `wallet.ts:3261` | StringLiteral | `""` | Correct: every other throttle key starts with `wallet:` or `mint:`, so `""` paces blockhash reads the same way |

The disable at `wallet.ts:2523` (ObjectLiteral) is on `main` and unchanged. The ignored count is 78: 67 log-text strings from the `console-text` ignorer, 1 disable on `main`, and 10 mutants under the 9 new disables.

## Evidence

1. `main` (`851c7f0`), full Stryker on `src/utils/wallet.ts`: 2,429 mutants, 1,898 killed, 68 ignored, 432 survived, 18 without coverage, 13 timeouts.
2. Final commit `95d3eb1`, full Stryker on the same file: 2,350 mutants, 2,271 killed, 78 ignored, 1 survived (listed above), 0 without coverage, 0 timeouts. Score 99.96%. There are 79 fewer mutants because the rewrites removed code.
3. Each of the 463 open rows on `main` was matched to the final report by mutator, column, replacement and line text. This gives the counts under **Scope**.
4. Local checks on the final code: `bun run format:check`, `bun run lint` and `bun run typecheck` pass. Tests with coverage pass for contract v0.3.0 (6,548 pass) and v0.2.0 (6,547 pass, 1 contract-specific skip, as on `main`). `scripts/check-coverage.ts` reports 100% with no missing lines.
5. `git diff --stat origin/main -- package.json bun.lock .npmrc` prints nothing.
6. CI on the final commit `95d3eb1`: **Validate**, **Static checks**, **Mutants / Changed code**, **CodeQL**, **CI / Required** and **Verify tested source tree** pass.

## Done when

- [x] Each mutant in `src/utils/wallet.ts` is killed, rewritten, a listed bug fix, or excluded with an exact reason (one equivalent survivor is listed).
- [x] Format, lint, typecheck, both contract versions and the 100% line coverage gate pass, and CI passes on the final commit.
- [x] The **Mutants / Changed code** job leaves no survivor in changed lines without a reason.
- [ ] Agent review.
- [ ] User-like check.
