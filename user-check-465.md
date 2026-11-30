## User-like check

**Result:** main (`851c7f0`) and head (`95d3eb1`) gave the same result in every step on a real local Solana chain. Replies, `sendTransaction` counts, landed statuses and every lamport and token balance match, after masking signatures, blockhashes and times. So the PR causes no regression in these flows. The check found 5 bugs that are on main too. They are listed under **Bugs found (also on main)**, and fixes are in `bugfix-465.patch` on this branch. They are not on the PR branch, as explained in that section.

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
8. Runs: `main4` and `head4` ran at the same time on the same machine, and `fix3` ran with the fix series. Scripts: `realchain/` on `claude/user-check-harness`.

### Results (main4 and head4)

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

All 5 bugs happen on main, so this PR does not cause them. Each fix has a test that fails without it. I did not put them on the PR branch for two reasons. First, the user-like check task said not to change the PR branch. Second, bugs 1 and 5 change how money moves (a resend decision and account creation), and the PR rules say to stop and report such fixes. To apply them, run `git am bugfix-465.patch` on `95d3eb1`. It holds 6 commits.

1. **A withdraw that timed out but landed is paid twice.** When the send RPC hangs for longer than about 150 blocks, the landed transaction leaves the recent status cache. `checkForExpiration` then calls it expired, and `sendAndConfirmWithResubmits` sends a second copy. On chain, alice paid 0.1 SOL for one 0.05 SOL withdraw. Fix `ec90002`: before it calls a transaction expired, the bot searches history once. Commit `de9e3c3` adds a test that the final check does not search twice.
2. **"Unwrapping 0 WSOL" while Unwrap All runs.** The progress text uses an empty amount. Fix `8095bca`: the text now says "Unwrapping all WSOL to SOL".
3. **The Confirm Wrap toast says "✅ Wrap 0.03 SOL submitted" when the wrap failed.** The handler checks only that a result exists. Fix `9d7534f`: the toast now follows the status ("❌ Not enough SOL" or "❌ Wrap failed").
4. **A transaction that fails on chain shows "❌ Something went wrong".** The Kit RPC client returns instruction indexes as BigInt, and `JSON.stringify` throws "cannot serialize BigInt" while it builds the error text. Fix `c3dd40c`: a shared `transactionErrorText` writes BigInt as a number. It is used in wallet.ts, transaction-runner.ts and swap-manager.ts.
5. **Two wraps at the same time charge a fee for nothing.** `findOrCreateAssociatedTokenAccount` uses the plain ATA Create. If the other transaction creates the account first, the ATA program fails with `IllegalOwner`, which `isAtaAlreadyExistsError` does not match. On chain, the 0.03 wrap landed as failed and alice paid 5,000 lamports. Fix `2eb2100`: use `CreateIdempotent`. The plain Create stays only in the partial unwrap plan, which closes the account earlier in the same transaction.

The fix run (`fix3`, the same steps on the patched code) differs from main only in the places these fixes act:

| Step | main4 (= head4) | fix3 |
|---|---|---|
| 21, 31 Unwrap All | "Unwrapping 0 WSOL to SOL..." | "Unwrapping all WSOL to SOL..." |
| 32 two wraps at once | 0.01 lands. 0.03 lands with `IllegalOwner` and shows "❌ Something went wrong", but its toast says "✅ Wrap 0.03 SOL submitted". Alice: 5,123,787,360 lamports, 0.01 WSOL. | Both land: "✅ Wrap Completed" for 0.01 and 0.03. Alice: 5,093,787,360 lamports, 0.04 WSOL. |
| 33 hold | 2 sends, both land. Alice pays 100,010,000. The outside address gets 0.1 SOL. | 1 send. History finds it, and the bot reports "sent". Alice pays 50,005,000. |
| End | alice 4,983,772,360, outside 2,249,995,000 | alice 5,003,777,360, outside 2,199,995,000 |

The end difference is exact: the extra withdraw (50,005,000) plus the failed wrap's fee (5,000), minus the 0.03 wrap that now succeeds (30,005,000), gives 20,005,000 lamports.

Checks on the patch: `bun run test` passes (6,554 tests, 0 fail), and tsc, eslint and prettier are clean. Diff mutation testing on the changed lines: 42 of 42 mutants are killed (41 by Stryker, and the last one by the `de9e3c3` test, which was checked by hand).

### Differences between main and head

There are none in `main4` and `head4`. An earlier pair (`main3` and `head3`) differed at steps 32 and 33. That was timing noise, not a regression:

1. In `main3`, the 0.03 wrap was sent after the 0.01 wrap had landed. Preflight rejected it ("Provided owner is not allowed"), and the bot retried it.
2. The last retry arrived after step 33 had started, so it took the proxy's `hold` mark. Then the 0.05 withdraw went through without a hold.
3. In `head3`, the 0.03 wrap was sent before the 0.01 wrap landed. It passed preflight and failed on chain with `IllegalOwner`.

The `pair` arm now sends both wraps to the validator together, and the step waits for both toasts. With that, `main4` and `head4` match.

### Not reached

1. `estimatePriorityFee` (wallet.ts): only game transactions use it (`priorityFee: true` in game.ts). The Timba game program is not deployed on the local validator. The proxy saw no `getPriorityFeeEstimate` call on either side.
2. `isAtaAlreadyExistsError` matching: on a real chain, a plain Create of an existing ATA fails with `IllegalOwner`, which this check does not match (bug 5). With the idempotent fix, the error no longer happens. Unit tests still cover the matcher.
3. A ticker (`RCS`, `RCT`) is "Unknown token" until someone uses its mint address once (step 16, then 17). This is the same on main and head. It comes from the token list, not from wallet.ts.
4. The hold lasted about 310 s, because Bun 1.4.5's fetch gives up then. The bot sets no shorter timeout on `sendTransaction`. A real RPC that answers faster with an error takes the same path. A reply that never comes was not tried.
