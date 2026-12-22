//! Waiting for a sent transaction, and proving that a lost one can no longer land.
//!
//! A transaction is lost only when the chain passed its last valid block, and then several
//! RPCs of different providers, each with blocks past that point, do not know it, three times
//! in a row. Anything less could pay twice, so it ends as an unknown outcome.

use std::time::Duration;

use futures::future::join_all;
use timba_runtime::solana::pool::{rpc_provider, SearchEndpoints, StatusRead};
use timba_runtime::solana::rpc::{RpcError, SignatureStatus};
use timba_runtime::{error, info, warn};
use tokio::time::Instant;

use super::submit::{unknown, Outcome};
use super::{Prepared, Wallet, WalletError};

const LIMIT: Duration = Duration::from_secs(45);
/// About one slot, so a landed transaction is seen right away.
const POLL: Duration = Duration::from_millis(400);
/// Nodes keep recent statuses in memory. After this time their history is searched too.
const HISTORY_AFTER: Duration = Duration::from_secs(8);
/// Other providers are asked less often, because the public RPC has a low rate limit.
const OUTSIDE_EVERY: Duration = Duration::from_secs(2);
/// Nodes drop pending transactions under load, so the same bytes are sent again and again.
const REBROADCAST_EVERY: Duration = Duration::from_secs(2);
const HEIGHT_CHECK_EVERY: Duration = Duration::from_secs(1);
/// Blocks past the deadline before the search for a lost transaction starts.
const HEIGHT_GRACE: u64 = 2;
/// One empty read can hit a node that is behind or that does not have the transaction.
const PROOF_READS: u32 = 3;
const PROOF_EVERY: Duration = Duration::from_secs(2);
const OWN_LIMIT: Duration = Duration::from_secs(5);
const WITNESS_LIMIT: Duration = Duration::from_millis(1_500);
const LAST_LOOK_AFTER: Duration = Duration::from_secs(2);
const LAST_LOOK_TRIES: u32 = 3;
const LAST_LOOK_RETRY: Duration = Duration::from_millis(250);

/// One look at all RPCs for a transaction past its deadline.
enum Search {
    /// The own RPC and an outside witness, both past the deadline, do not know it.
    Empty,
    Found(SignatureStatus),
    /// An RPC did not answer, is behind, or has it unconfirmed.
    Inconclusive,
}

/// What the search for a transaction past its deadline showed.
enum Proof {
    Dropped,
    Settled(Result<(), WalletError>),
    Unproven,
}

struct Watch<'a> {
    wallet: &'a Wallet,
    prepared: &'a Prepared,
    started: Instant,
    /// Set by any status. The transaction was in a block then, so it is not lost.
    seen: bool,
    /// The slot in which the chain was first past the deadline.
    expired_at: Option<u64>,
    next_height_check: Instant,
    next_proof: Instant,
    next_rebroadcast: Instant,
    next_outside_look: Instant,
}

impl Wallet {
    /// Waits until a sent transaction is confirmed, for up to 45 seconds. Meanwhile it sends
    /// the same bytes again, in case the network dropped them.
    pub async fn confirm(&self, prepared: &Prepared) -> Result<(), WalletError> {
        Watch::new(self, prepared).run().await
    }

    /// Looks once at a transaction whose outcome was unknown. `Expired` means that it did not
    /// land and never will, so that paying again is safe.
    pub async fn check(&self, signature: &str, last_valid_block_height: u64) -> Result<(), WalletError> {
        // Only the signature and the deadline matter: nothing is sent.
        let (wire, blockhash) = (String::new(), String::new());
        let prepared = Prepared { signature: signature.into(), wire, blockhash, last_valid_block_height };
        let mut watch = Watch::new(self, &prepared);
        let status = match self.rpc.get_signature_status(signature, true).await {
            Ok(read) => read.status,
            Err(error) => return Err(unknown(&prepared, error.to_string())),
        };
        let result = match status {
            Some(status) => watch.note(status),
            None => match watch.expiry(true).await {
                Some(deadline) => watch.prove(deadline).await,
                None => None,
            },
        };
        result.unwrap_or_else(|| Err(unknown(&prepared, "not confirmed yet")))
    }

    /// The status from another provider, once the transaction is confirmed there.
    async fn outside_status(&self, signature: &str) -> Option<SignatureStatus> {
        let SearchEndpoints { own, others, .. } = self.rpc.search_endpoints().await;
        let others = others.iter().filter(|endpoint| rpc_provider(endpoint) != rpc_provider(&own));
        let answers = self.ask_witnesses(signature, others).await;
        answers.into_iter().filter_map(|answer| answer.status).find(SignatureStatus::is_confirmed)
    }

    /// The answers of other RPCs. One that asked callers to wait gets no request.
    async fn ask_witnesses<'a>(&self, signature: &str, endpoints: impl Iterator<Item = &'a String>) -> Vec<StatusRead> {
        let ready = endpoints.filter(|endpoint| self.rpc.cooldown(endpoint).is_none());
        let reads = ready.map(|endpoint| self.rpc.signature_status_on(endpoint, signature, WITNESS_LIMIT));
        join_all(reads).await.into_iter().filter_map(Result::ok).collect()
    }
}

impl<'a> Watch<'a> {
    fn new(wallet: &'a Wallet, prepared: &'a Prepared) -> Self {
        let started = Instant::now();
        Self {
            wallet,
            prepared,
            started,
            seen: false,
            expired_at: None,
            next_height_check: started + HEIGHT_CHECK_EVERY,
            next_proof: started,
            next_rebroadcast: started + REBROADCAST_EVERY,
            next_outside_look: started + HISTORY_AFTER,
        }
    }

    async fn run(mut self) -> Result<(), WalletError> {
        let signature = &self.prepared.signature;
        while self.started.elapsed() < LIMIT {
            let status = self.poll().await;
            match status {
                Ok(Some(status)) => {
                    if let Some(result) = self.note(status) {
                        return result;
                    }
                }
                Ok(None) => {
                    if let Some(deadline) = self.expiry(false).await {
                        if Instant::now() >= self.next_proof {
                            if let Some(result) = self.prove(deadline).await {
                                return result;
                            }
                        }
                    }
                }
                // The transaction may still land, so a failed read only costs time.
                Err(error) => {
                    warn!("⚠️ Status of {signature} is not available: {error}");
                    tokio::time::sleep(POLL).await;
                }
            }
            self.rebroadcast_if_due().await;
            tokio::time::sleep(POLL).await;
        }
        self.last_look().await
    }

    async fn poll(&mut self) -> Result<Option<SignatureStatus>, RpcError> {
        let signature = &self.prepared.signature;
        let history = self.started.elapsed() >= HISTORY_AFTER;
        let own = self.wallet.rpc.get_signature_status(signature, history).await?.status;
        if own.is_some() || Instant::now() < self.next_outside_look {
            return Ok(own);
        }
        self.next_outside_look = Instant::now() + OUTSIDE_EVERY;
        Ok(self.wallet.outside_status(signature).await)
    }

    /// Takes a status into account. `Some` when it is the final one.
    fn note(&mut self, status: SignatureStatus) -> Option<Result<(), WalletError>> {
        self.seen = true;
        let result = Outcome::of(Some(status)).settled(&self.prepared.signature)?;
        if result.is_ok() {
            let elapsed = self.started.elapsed().as_millis();
            info!("✅ Transaction {} confirmed in {elapsed}ms", self.prepared.signature);
        }
        Some(result)
    }

    async fn rebroadcast_if_due(&mut self) {
        if Instant::now() >= self.next_rebroadcast {
            self.next_rebroadcast = Instant::now() + REBROADCAST_EVERY;
            self.wallet.rpc.broadcast_transaction(&self.prepared.wire).await;
        }
    }

    /// The slot in which the chain was past the last block that could hold the transaction. A
    /// transaction that was seen in a block has no deadline any more.
    async fn expiry(&mut self, now: bool) -> Option<u64> {
        if self.seen {
            return None;
        }
        if self.expired_at.is_none() && (now || Instant::now() >= self.next_height_check) {
            self.next_height_check = Instant::now() + HEIGHT_CHECK_EVERY;
            let deadline = self.prepared.last_valid_block_height;
            match self.wallet.rpc.get_chain_position().await {
                Ok(position) if position.block_height.saturating_sub(HEIGHT_GRACE) > deadline => {
                    self.expired_at = Some(position.slot);
                }
                Ok(_) => {}
                Err(error) => warn!("⚠️ Failed to check block height for {}: {error}", self.prepared.signature),
            }
        }
        self.expired_at
    }

    /// Looks for a transaction past its deadline. `Some` when it is lost or final.
    async fn prove(&mut self, deadline: u64) -> Option<Result<(), WalletError>> {
        match self.search_until_proven(deadline).await {
            Proof::Dropped => {
                let Prepared { signature, last_valid_block_height, .. } = self.prepared;
                error!(
                    "⛔ {signature} expired before confirmation (last valid block height {last_valid_block_height})"
                );
                Some(Err(WalletError::Expired { signature: signature.clone() }))
            }
            Proof::Settled(result) => Some(result),
            Proof::Unproven => {
                self.next_proof = Instant::now() + PROOF_EVERY;
                None
            }
        }
    }

    async fn search_until_proven(&mut self, deadline: u64) -> Proof {
        for read in 0..PROOF_READS {
            if read > 0 {
                tokio::time::sleep(PROOF_EVERY).await;
            }
            match self.search(deadline).await {
                Search::Empty => {}
                Search::Inconclusive => return Proof::Unproven,
                Search::Found(status) => return self.note(status).map_or(Proof::Unproven, Proof::Settled),
            }
        }
        Proof::Dropped
    }

    /// Asks the own RPC and every other provider. An empty answer counts only from a node with
    /// blocks up to `deadline`: one that is behind has not seen where the transaction landed.
    async fn search(&self, deadline: u64) -> Search {
        let (rpc, signature) = (&self.wallet.rpc, &self.prepared.signature);
        // Pinned to one endpoint. After a failover, a witness could answer for itself twice.
        let SearchEndpoints { own, others, complete } = rpc.search_endpoints().await;
        let witnesses: Vec<&String> =
            others.iter().filter(|endpoint| rpc_provider(endpoint) != rpc_provider(&own)).collect();
        let (answer, answers) = tokio::join!(
            rpc.signature_status_on(&own, signature, OWN_LIMIT),
            self.wallet.ask_witnesses(signature, witnesses.iter().copied())
        );
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => {
                warn!("⚠️ History search failed for {signature}: {error}");
                return Search::Inconclusive;
            }
        };
        if let Some(status) = answer.status {
            return Search::Found(status);
        }
        if let Some(status) = answers.iter().filter_map(|read| read.status.as_ref()).find(|s| s.is_confirmed()) {
            return Search::Found(status.clone());
        }
        let reached = |read: &StatusRead| read.slot.is_some_and(|slot| slot >= deadline);
        let doubt = if answers.iter().any(|read| read.status.is_some()) {
            "another RPC has it, but it is not confirmed yet"
        } else if !reached(&answer) {
            "the RPC in use is behind the deadline"
        } else if !complete {
            "the mainnet fallback check failed"
        } else if !witnesses.is_empty() && !answers.iter().any(reached) {
            "no other RPC past the deadline answered"
        } else {
            return Search::Empty;
        };
        warn!("⚠️ {signature} is past its deadline, but {doubt}");
        Search::Inconclusive
    }

    /// The end of the time limit: one more status, the proof, and the transaction itself.
    async fn last_look(mut self) -> Result<(), WalletError> {
        let (wallet, signature) = (self.wallet, &self.prepared.signature);
        self.next_outside_look = self.started;
        match self.poll().await {
            Ok(Some(status)) => {
                if let Some(result) = self.note(status) {
                    return result;
                }
            }
            Ok(None) => {
                if let Some(deadline) = self.expiry(true).await {
                    if let Some(result) = self.prove(deadline).await {
                        return result;
                    }
                }
            }
            Err(error) => warn!("⚠️ Final status of {signature} is not available: {error}"),
        }
        tokio::time::sleep(LAST_LOOK_AFTER).await;
        for attempt in 0..LAST_LOOK_TRIES {
            if attempt > 0 {
                tokio::time::sleep(LAST_LOOK_RETRY).await;
            }
            // `getTransaction` answers only for confirmed transactions.
            let outcome = match wallet.rpc.get_transaction(signature).await {
                Ok(Some(transaction)) => Ok(match transaction.err {
                    Some(failure) => Outcome::Failed { failure, finalized: false },
                    None => Outcome::Confirmed,
                }),
                Ok(None) => wallet.outcome(signature).await,
                Err(error) => Err(error.into()),
            };
            // A failed read is worth another try, but a missing transaction is an answer.
            if let Ok(outcome) = outcome {
                match outcome.settled(signature) {
                    Some(result) => return result,
                    None => break,
                }
            }
        }
        error!("⏰ {signature} is not confirmed after {}s", self.started.elapsed().as_secs());
        Err(unknown(self.prepared, format!("not confirmed after {} seconds", LIMIT.as_secs())))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    use serde_json::{json, Value};
    use timba_protocol::Address;

    use super::super::testing::{status, FakeChain, OTHER_RPC, OWN_RPC};
    use super::*;

    const OWN_TWIN: &str = "https://twin.own.example";

    /// A lost transaction that expires after 8 seconds.
    async fn lost(chain: &FakeChain, wallet: &Wallet) -> Prepared {
        chain.lose();
        chain.change(|settings| settings.blockhash_life = 20);
        let payment = wallet.sol_transfer(&wallet.signer(7).unwrap(), &Address([8; 32]), 5).unwrap();
        wallet.prepare(&payment).await.unwrap()
    }

    /// Changes the statuses that one RPC reports, and the slot it is at.
    fn report(chain: &FakeChain, endpoint: &'static str, status: Value, slot: Option<u64>) {
        chain.rpc.on(move |asked, method, _| {
            (asked == endpoint && method == "getSignatureStatuses")
                .then(|| Ok(json!({ "context": { "slot": slot }, "value": [status] })))
        });
    }

    fn fail(chain: &FakeChain, endpoint: &'static str, method: &'static str) {
        chain.rpc.on(move |asked, called, _| {
            (asked == endpoint && called == method).then(|| Err(RpcError::json_rpc(-32602, "broken")))
        });
    }

    fn is_expired(result: &Result<(), WalletError>) -> bool {
        matches!(result, Err(WalletError::Expired { .. }))
    }

    fn is_unknown(result: &Result<(), WalletError>) -> bool {
        matches!(result, Err(WalletError::OutcomeUnknown { .. }))
    }

    #[tokio::test(start_paused = true)]
    async fn sees_a_confirmation_soon() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        chain.set_status(&prepared.signature, status("processed", Value::Null));
        chain.set_status_after(Duration::from_secs(3), &prepared.signature, status("confirmed", Value::Null));
        let started = Instant::now();
        assert_eq!(wallet.confirm(&prepared).await, Ok(()));
        assert_eq!(started.elapsed(), Duration::from_millis(3_200));
        assert_eq!(chain.sent().len(), 1, "sent again after 2 seconds");
        let searched = chain.rpc.calls_for("getSignatureStatuses");
        assert!(searched.iter().all(|(_, params)| params.get(1).is_none()), "recent statuses need no search");
    }

    #[tokio::test(start_paused = true)]
    async fn a_quick_confirmation_does_not_ask_for_the_block_height() {
        for (landing, checks) in [(700, 0), (1_300, 1)] {
            let chain = FakeChain::default();
            chain.land(Duration::from_millis(landing), status("confirmed", Value::Null));
            let wallet = chain.wallet();
            let payment = wallet.sol_transfer(&wallet.signer(7).unwrap(), &Address([8; 32]), 5).unwrap();
            wallet.submit(&wallet.prepare(&payment).await.unwrap()).await.unwrap();
            assert_eq!(chain.rpc.calls_for("getEpochInfo").len(), checks, "{landing}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_failure_on_the_chain_is_final_once_confirmed() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        // The fork with this failure is dropped, and the transaction lands on the other one.
        chain.set_status(&prepared.signature, status("processed", json!("AccountInUse")));
        let confirming = wallet.confirm(&prepared);
        let landing = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            chain.set_status(&prepared.signature, status("confirmed", Value::Null));
        };
        assert_eq!(tokio::join!(confirming, landing).0, Ok(()));

        chain.set_status(&prepared.signature, status("confirmed", json!("AccountInUse")));
        let result = wallet.confirm(&prepared).await;
        assert!(matches!(result, Err(WalletError::Failed { failure, .. }) if failure.is("AccountInUse")));
    }

    #[tokio::test(start_paused = true)]
    async fn sends_the_same_bytes_every_two_seconds() {
        let chain = FakeChain::default();
        let wallet = chain.wallet_on(&[OWN_RPC, OWN_TWIN]);
        let prepared = lost(&chain, &wallet).await;
        chain.set_status_after(Duration::from_secs(7), &prepared.signature, status("confirmed", Value::Null));
        assert_eq!(wallet.confirm(&prepared).await, Ok(()));
        let sends = chain.rpc.calls_for("sendTransaction");
        assert_eq!(sends.len(), 6, "3 times to both RPCs");
        let config = json!({ "encoding": "base64", "maxRetries": 0, "skipPreflight": true });
        assert!(sends.iter().all(|(_, params)| *params == json!([prepared.wire, config])));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_read_only_costs_time() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        for _ in 0..5 {
            chain.rpc.push("getSignatureStatuses", Err(RpcError::json_rpc(-32602, "broken")));
        }
        chain.set_status(&prepared.signature, status("confirmed", Value::Null));
        let started = Instant::now();
        assert_eq!(wallet.confirm(&prepared).await, Ok(()));
        assert_eq!(started.elapsed(), Duration::from_secs(4), "5 reads, 800 ms apart");
    }

    #[tokio::test(start_paused = true)]
    async fn another_provider_can_confirm_after_8_seconds() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        chain.change(|settings| settings.blockhash_life = 1_000);
        let prepared = Prepared { last_valid_block_height: prepared.last_valid_block_height + 1_000, ..prepared };
        report(&chain, OTHER_RPC, status("confirmed", Value::Null), Some(9_000));
        let started = Instant::now();
        assert_eq!(wallet.confirm(&prepared).await, Ok(()));
        assert_eq!(started.elapsed(), Duration::from_secs(8));
        let searched = chain.rpc.calls_for("getSignatureStatuses");
        assert_eq!(searched.last().unwrap().1, json!([[prepared.signature], { "searchTransactionHistory": true }]));

        // A status that is not confirmed there proves nothing, and it is asked every 2 seconds.
        let chain = FakeChain::default();
        chain.lose();
        let wallet = chain.wallet();
        report(&chain, OTHER_RPC, status("processed", Value::Null), Some(9_000));
        assert!(is_unknown(&wallet.confirm(&prepared).await));
        let asked = chain.rpc.calls_for("getSignatureStatuses");
        let asked = asked.iter().filter(|(endpoint, _)| endpoint == OTHER_RPC).count();
        assert!((18..=20).contains(&asked), "{asked} times in 37 seconds");
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_transaction_is_proven() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        let started = Instant::now();
        let result = wallet.confirm(&prepared).await;
        assert!(is_expired(&result), "{result:?}");
        // 20 blocks and 3 more take 9.2 seconds. Then come 3 reads, 2 seconds apart.
        let elapsed = started.elapsed();
        assert!((13_200..=14_500).contains(&elapsed.as_millis()), "{elapsed:?}");
        let last: Vec<String> = chain.rpc.calls_for("getSignatureStatuses").into_iter().map(|(rpc, _)| rpc).collect();
        assert_eq!(last[last.len() - 6..], [OWN_RPC, OTHER_RPC, OWN_RPC, OTHER_RPC, OWN_RPC, OTHER_RPC]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_later_check_says_what_became_of_a_transaction() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        let check = || wallet.check(&prepared.signature, prepared.last_valid_block_height);
        assert!(is_unknown(&check().await), "it can still land");
        // 20 blocks and 3 more take 9.2 seconds.
        tokio::time::advance(Duration::from_secs(10)).await;
        assert!(is_expired(&check().await));
        assert_eq!(chain.sent(), Vec::<String>::new(), "a check sends nothing");

        chain.set_status(&prepared.signature, status("processed", Value::Null));
        assert!(is_unknown(&check().await), "a fork can drop it");
        chain.set_status(&prepared.signature, status("confirmed", json!("AccountInUse")));
        assert!(matches!(check().await, Err(WalletError::Failed { .. })));
        chain.set_status(&prepared.signature, status("confirmed", Value::Null));
        assert_eq!(check().await, Ok(()));
        for endpoint in [OWN_RPC, OTHER_RPC] {
            fail(&chain, endpoint, "getSignatureStatuses");
        }
        assert!(is_unknown(&check().await), "without an answer nobody knows");
    }

    #[tokio::test(start_paused = true)]
    async fn a_transaction_expires_only_past_the_grace_blocks() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        for (height, expired) in [(20, false), (21, false), (22, false), (23, true)] {
            let height = prepared.last_valid_block_height - 20 + height;
            chain.rpc.on(move |_, method, _| {
                (method == "getEpochInfo").then(|| Ok(json!({ "absoluteSlot": 5_000, "blockHeight": height })))
            });
            let result = wallet.confirm(&prepared).await;
            assert_eq!((is_expired(&result), is_unknown(&result)), (expired, !expired), "{height}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn doubt_is_never_an_expiry() {
        // What the own RPC and the other provider report: a status, and their slot.
        let (behind, ahead) = (Some(5_001), Some(9_000));
        let processed = || status("processed", Value::Null);
        for (own, other) in [
            // Behind the deadline: they have not seen where it landed.
            ((Value::Null, behind), (Value::Null, ahead)),
            ((Value::Null, ahead), (Value::Null, behind)),
            ((Value::Null, None), (Value::Null, ahead)),
            ((Value::Null, ahead), (Value::Null, None)),
            // One of them has it in a block.
            ((processed(), ahead), (Value::Null, ahead)),
            ((Value::Null, ahead), (processed(), ahead)),
        ] {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = lost(&chain, &wallet).await;
            report(&chain, OWN_RPC, own.0.clone(), own.1);
            report(&chain, OTHER_RPC, other.0.clone(), other.1);
            let result = wallet.confirm(&prepared).await;
            assert!(is_unknown(&result), "{own:?} {other:?} {result:?}");
            // Every 1.2 seconds until the chain is past the deadline, after 9.6 seconds.
            let checks = if own.0.is_null() { 8 } else { 0 };
            assert_eq!(chain.rpc.calls_for("getEpochInfo").len(), checks, "{own:?} {other:?}");
        }
        for (endpoint, method) in [
            (OWN_RPC, "getSignatureStatuses"),
            (OTHER_RPC, "getSignatureStatuses"),
            // Nobody knows whether the other provider serves the same chain.
            (OWN_RPC, "getGenesisHash"),
            (OWN_RPC, "getEpochInfo"),
        ] {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = lost(&chain, &wallet).await;
            fail(&chain, endpoint, method);
            let result = wallet.confirm(&prepared).await;
            assert!(is_unknown(&result), "{endpoint} {method} {result:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn one_doubt_starts_the_proof_again() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        // The other provider does not answer the second read of the first proof.
        let reads = AtomicU32::new(0);
        chain.rpc.on(move |endpoint, method, params| {
            let proof = endpoint == OTHER_RPC && method == "getSignatureStatuses" && params.get(1).is_some();
            let slot = params[0][0].as_str().map(|_| 9_000);
            proof.then(|| match reads.fetch_add(1, Ordering::Relaxed) {
                3 => Err(RpcError::timed_out()),
                _ => Ok(json!({ "context": { "slot": slot }, "value": [null] })),
            })
        });
        let started = Instant::now();
        assert!(is_expired(&wallet.confirm(&prepared).await));
        assert!(started.elapsed() > Duration::from_secs(16), "{:?}", started.elapsed());
    }

    #[tokio::test(start_paused = true)]
    async fn a_witness_past_the_deadline_can_confirm() {
        for (level, failure, confirmed) in
            [("confirmed", Value::Null, true), ("finalized", json!("AccountInUse"), false)]
        {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = lost(&chain, &wallet).await;
            let found = status(level, failure);
            // Its status shows up only when the deadline has passed.
            let started = Instant::now();
            chain.rpc.on(move |endpoint, method, _| {
                let late = started.elapsed() > Duration::from_millis(9_200);
                (late && endpoint == OTHER_RPC && method == "getSignatureStatuses")
                    .then(|| Ok(json!({ "context": { "slot": 9_000 }, "value": [found] })))
            });
            match wallet.confirm(&prepared).await {
                Ok(()) => assert!(confirmed),
                Err(error) => assert!(!confirmed && matches!(error, WalletError::Failed { .. }), "{error}"),
            }
            assert!(started.elapsed() < Duration::from_secs(12));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_own_rpc_can_change_its_answer_during_the_proof() {
        // The proof reads at 9.6, 11.6 and 13.6 seconds.
        for (level, failure, end) in [
            ("confirmed", Value::Null, 11),
            ("finalized", json!("AccountInUse"), 11),
            // Now it is in a block, so its deadline does not count any more.
            ("processed", Value::Null, 47),
        ] {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = lost(&chain, &wallet).await;
            let started = Instant::now();
            let found = status(level, failure.clone());
            chain.set_status_after(Duration::from_secs(11), &prepared.signature, found);
            let result = wallet.confirm(&prepared).await;
            assert_eq!(started.elapsed().as_secs(), end, "{level} {result:?}");
            match level {
                "confirmed" => assert_eq!(result, Ok(())),
                "finalized" => assert!(matches!(result, Err(WalletError::Failed { .. }))),
                _ => assert!(is_unknown(&result)),
            }
        }

        // One failed read is no proof, and the next proof starts from the beginning.
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        let started = Instant::now();
        chain.rpc.on(move |endpoint, method, _| {
            let second_read = (11..12).contains(&started.elapsed().as_secs());
            (second_read && endpoint == OWN_RPC && method == "getSignatureStatuses").then(|| Err(RpcError::timed_out()))
        });
        assert!(is_expired(&wallet.confirm(&prepared).await));
        assert!(started.elapsed() > Duration::from_secs(16), "{:?}", started.elapsed());
    }

    #[tokio::test(start_paused = true)]
    async fn a_transaction_that_was_in_a_block_does_not_expire() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        let seen = json!({ "context": { "slot": 5_000 }, "value": [status("processed", Value::Null)] });
        chain.rpc.push("getSignatureStatuses", Ok(seen));
        assert!(is_unknown(&wallet.confirm(&prepared).await));
        assert!(chain.rpc.calls_for("getEpochInfo").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_second_rpc_of_one_provider_is_no_witness() {
        let chain = FakeChain::default();
        let wallet = chain.wallet_on(&[OWN_RPC, OWN_TWIN]);
        let prepared = lost(&chain, &wallet).await;
        report(&chain, OTHER_RPC, Value::Null, None);
        let result = wallet.confirm(&prepared).await;
        assert!(is_unknown(&result), "the twin has the same history: {result:?}");
        let asked = chain.rpc.calls_for("getSignatureStatuses");
        assert!(asked.iter().all(|(endpoint, _)| endpoint != OWN_TWIN));
    }

    #[tokio::test(start_paused = true)]
    async fn another_cluster_has_no_witness() {
        // The public mainnet RPC cannot say anything about devnet.
        let chain = FakeChain::default();
        chain.rpc.on(|_, method, _| (method == "getGenesisHash").then(|| Ok(json!("devnet"))));
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        assert!(is_expired(&wallet.confirm(&prepared).await));
        let asked = chain.rpc.calls_for("getSignatureStatuses");
        assert!(asked.iter().all(|(endpoint, _)| endpoint == OWN_RPC));
    }

    #[tokio::test(start_paused = true)]
    async fn a_rate_limited_witness_is_left_alone() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        chain.rpc.on(|endpoint, method, _| {
            (endpoint == OTHER_RPC && method == "getSignatureStatuses")
                .then(|| Err(RpcError::http(429, "Too Many Requests", Some(3_600_000))))
        });
        assert!(is_unknown(&wallet.confirm(&prepared).await));
        let asked = chain.rpc.calls_for("getSignatureStatuses");
        assert_eq!(asked.iter().filter(|(endpoint, _)| endpoint == OTHER_RPC).count(), 1);
    }

    /// A chain whose blockhashes live too long for an expiry, with a transaction whose status
    /// is not known for the whole time limit.
    async fn slow(chain: &FakeChain, wallet: &Wallet) -> Prepared {
        let prepared = lost(chain, wallet).await;
        Prepared { last_valid_block_height: u64::MAX, ..prepared }
    }

    #[tokio::test(start_paused = true)]
    async fn the_time_limit_leaves_two_last_reads() {
        // With the second delay, the loop looks at the clock exactly at the limit.
        for delay in [0, 764].map(Duration::from_millis) {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = slow(&chain, &wallet).await;
            chain.rpc.delay(OWN_RPC, delay);
            let (started, late_reads) = (Instant::now(), Arc::new(AtomicU32::new(0)));
            let count = late_reads.clone();
            chain.rpc.on(move |endpoint, method, _| {
                let late = started.elapsed() >= LIMIT;
                if late && endpoint == OWN_RPC && method == "getSignatureStatuses" {
                    count.fetch_add(1, Ordering::Relaxed);
                }
                None
            });
            assert!(is_unknown(&wallet.confirm(&prepared).await));
            assert_eq!(late_reads.load(Ordering::Relaxed), 2, "the last poll and the last look, {delay:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_look_asks_for_the_transaction_itself() {
        let transaction = |failure: Value| json!({ "slot": 5_000, "meta": { "err": failure } });
        for (answers, confirmed, end) in [
            (vec![Ok(transaction(Value::Null))], Some(true), 47_200),
            (vec![Ok(transaction(json!("AccountInUse")))], Some(false), 47_200),
            // A failed read is tried again, twice, after 250 milliseconds.
            (vec![Err(()), Err(()), Ok(transaction(Value::Null))], Some(true), 47_700),
            (vec![Err(()), Err(()), Err(()), Ok(transaction(Value::Null))], None, 47_700),
            (vec![Ok(Value::Null), Ok(transaction(Value::Null))], None, 47_200),
        ] {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = slow(&chain, &wallet).await;
            for answer in answers {
                chain.rpc.push("getTransaction", answer.map_err(|()| RpcError::json_rpc(-32602, "broken")));
            }
            let started = Instant::now();
            let result = wallet.confirm(&prepared).await;
            match confirmed {
                Some(true) => assert_eq!(result, Ok(())),
                Some(false) => assert!(matches!(result, Err(WalletError::Failed { .. }))),
                None => assert!(is_unknown(&result), "{result:?}"),
            }
            assert_eq!(started.elapsed().as_millis(), end);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_look_asks_for_the_status_too() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = slow(&chain, &wallet).await;
        // The transaction itself is not available, and its status appears in the last moment.
        chain.rpc.on(|_, method, _| (method == "getTransaction").then(|| Ok(Value::Null)));
        chain.set_status_after(Duration::from_millis(46_500), &prepared.signature, status("confirmed", Value::Null));
        assert_eq!(wallet.confirm(&prepared).await, Ok(()));

        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = slow(&chain, &wallet).await;
        chain.rpc.on(|_, method, _| (method == "getTransaction").then(|| Ok(Value::Null)));
        let started = Instant::now();
        let signature = prepared.signature.clone();
        chain.rpc.on(move |_, method, _| {
            let failing = started.elapsed() > Duration::from_secs(45);
            (failing && method == "getSignatureStatuses").then(|| Err(RpcError::json_rpc(-32602, "broken")))
        });
        assert!(is_unknown(&wallet.confirm(&prepared).await), "{signature}");
        assert_eq!(chain.rpc.calls_for("getTransaction").len(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_of_the_limit_checks_the_expiry_once_more() {
        // The chain passes the deadline between the last check in the loop and the end.
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = lost(&chain, &wallet).await;
        let started = Instant::now();
        chain.rpc.on(move |_, method, _| {
            let early = started.elapsed() < Duration::from_secs(45);
            (early && method == "getEpochInfo").then(|| Ok(json!({ "absoluteSlot": 1, "blockHeight": 1 })))
        });
        assert!(is_expired(&wallet.confirm(&prepared).await));
        assert!(started.elapsed() < Duration::from_secs(50));

        // The same for a status that only another provider has.
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = slow(&chain, &wallet).await;
        let started = Instant::now();
        chain.rpc.on(move |endpoint, method, _| {
            let late = started.elapsed() >= Duration::from_secs(45);
            (late && endpoint == OTHER_RPC && method == "getSignatureStatuses")
                .then(|| Ok(json!({ "context": { "slot": 9_000 }, "value": [status("confirmed", Value::Null)] })))
        });
        assert_eq!(wallet.confirm(&prepared).await, Ok(()));
        assert!(started.elapsed() < Duration::from_secs(46));
    }
}
