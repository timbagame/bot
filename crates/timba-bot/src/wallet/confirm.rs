//! Waiting for a sent transaction, and proving that a lost one can no longer land.
//!
//! A transaction is lost only when the chain passed its last valid block, and then several
//! RPCs of different providers, each with blocks past that point, do not know it, three times
//! in a row. Anything less could pay twice, so it ends as an unknown outcome.

use std::time::Duration;

use futures::future::join_all;
use timba_runtime::solana::pool::{rpc_provider, StatusRead};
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
        let started = Instant::now();
        let watch = Watch {
            wallet: self,
            prepared,
            started,
            seen: false,
            expired_at: None,
            next_height_check: started + HEIGHT_CHECK_EVERY,
            next_proof: started,
            next_rebroadcast: started + REBROADCAST_EVERY,
            next_outside_look: started + HISTORY_AFTER,
        };
        watch.run().await
    }

    /// The status from another provider, once the transaction is confirmed there.
    async fn outside_status(&self, signature: &str) -> Option<SignatureStatus> {
        let search = self.rpc.search_endpoints().await;
        let provider = rpc_provider(self.rpc.active_endpoint());
        let others = search.endpoints.iter().filter(|endpoint| rpc_provider(endpoint) != provider);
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

impl Watch<'_> {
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
                    if self.is_expired(false).await && Instant::now() >= self.next_proof {
                        if let Some(result) = self.prove().await {
                            return result;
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

    /// True once the chain is past the last block that could hold the transaction. A
    /// transaction that was seen in a block has no deadline any more.
    async fn is_expired(&mut self, now: bool) -> bool {
        if self.seen {
            return false;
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
        self.expired_at.is_some()
    }

    /// Looks for a transaction past its deadline. `Some` when it is lost or final.
    async fn prove(&mut self) -> Option<Result<(), WalletError>> {
        match self.search_until_proven().await {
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

    async fn search_until_proven(&mut self) -> Proof {
        let Some(deadline) = self.expired_at else { return Proof::Unproven };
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
        let known = rpc.search_endpoints().await;
        // Pinned to one endpoint. After a failover, a witness could answer for itself twice.
        let Some((own, others)) = known.endpoints.split_first() else { return Search::Inconclusive };
        let witnesses: Vec<&String> =
            others.iter().filter(|endpoint| rpc_provider(endpoint) != rpc_provider(own)).collect();
        let (answer, answers) = tokio::join!(
            rpc.signature_status_on(own, signature, OWN_LIMIT),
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
        } else if !known.complete {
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
                if self.is_expired(true).await {
                    if let Some(result) = self.prove().await {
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
                Ok(Some(transaction)) => match transaction.err {
                    Some(failure) => Outcome::Failed { failure, finalized: false },
                    None => Outcome::Confirmed,
                },
                Ok(None) => match wallet.outcome(signature).await {
                    Ok(Outcome::Unknown) => break,
                    Ok(outcome) => outcome,
                    Err(_) => continue,
                },
                Err(_) => continue,
            };
            if let Some(result) = outcome.settled(signature) {
                return result;
            }
        }
        error!("⏰ {signature} is not confirmed after {}s", self.started.elapsed().as_secs());
        Err(unknown(self.prepared, format!("not confirmed after {} seconds", LIMIT.as_secs())))
    }
}
