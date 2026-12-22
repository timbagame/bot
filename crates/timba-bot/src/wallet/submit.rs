//! Sending payments, and finding out what happened to them.

use std::time::Duration;

use futures::future::BoxFuture;
use timba_runtime::solana::pool::{SendError, Submission};
use timba_runtime::solana::rpc::{RpcError, SignatureStatus, TransactionFailure};
use timba_runtime::{error, info, warn};

use super::{Payment, Prepared, Wallet, WalletError};

/// The same bytes are sent up to this many times, 1 and 2 seconds apart.
const SEND_TRIES: u32 = 3;
const SEND_BACKOFF: Duration = Duration::from_secs(1);
/// A payment is signed again this many times after it provably expired.
const NEW_SIGNATURES: u32 = 2;
/// The number of the recipient among the accounts of a SOL transfer.
const RECIPIENT: u64 = 1;
/// The least SOL of an account, for when the RPC does not tell it.
const LEAST_BALANCE: u64 = 890_880;
/// Looks at a payment whose confirmation ended without an answer.
const SETTLE_WAITS_S: [u64; 6] = [2, 4, 8, 12, 16, 20];

/// What the chain says about a transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Confirmed,
    /// It landed and failed. Until the failure is finalized, a fork can still undo it.
    Failed {
        failure: TransactionFailure,
        finalized: bool,
    },
    /// Not seen, or not confirmed yet.
    Unknown,
}

impl Outcome {
    pub(super) fn of(status: Option<SignatureStatus>) -> Self {
        match status {
            Some(status) if status.is_confirmed() => match status.err {
                Some(failure) => {
                    Self::Failed { failure, finalized: status.confirmation_status.as_deref() == Some("finalized") }
                }
                None => Self::Confirmed,
            },
            // A processed failure can belong to a fork that the network drops.
            _ => Self::Unknown,
        }
    }

    /// `Some` once the transaction is final.
    pub(super) fn settled(self, signature: &str) -> Option<Result<(), WalletError>> {
        match self {
            Self::Confirmed => Some(Ok(())),
            Self::Failed { failure, .. } => {
                error!("❌ Transaction {signature} failed: {failure}");
                Some(Err(WalletError::Failed { signature: signature.into(), failure }))
            }
            Self::Unknown => None,
        }
    }
}

/// In milliseconds. Nodes delete old transactions, so a missing one proves nothing after this time.
pub const HISTORY_MS: i64 = 24 * 60 * 60 * 1_000;

/// Looks for the effect of a payment on the chain, for example the player in the game. Returns
/// true only when it sees the effect: a failed read is not one.
pub type Probe<'a> = &'a (dyn Fn() -> BoxFuture<'a, bool> + Send + Sync);

pub(super) fn unknown(prepared: &Prepared, detail: impl Into<String>) -> WalletError {
    WalletError::OutcomeUnknown { signature: prepared.signature.clone(), detail: detail.into() }
}

impl Wallet {
    /// Signs, sends and confirms a payment, and returns its signature. When the transaction
    /// provably expired, it is signed and sent again, up to 2 times.
    pub async fn pay(&self, payment: &Payment) -> Result<String, WalletError> {
        self.pay_with(payment, |_| Ok(()), None).await
    }

    /// Like [`pay`](Self::pay), and calls `save` with each transaction before it is sent. When
    /// `save` fails, nothing is sent. With a probe, a payment without a clear status gets one
    /// more minute in which its effect counts as success.
    pub async fn pay_with(
        &self,
        payment: &Payment,
        mut save: impl FnMut(&Prepared) -> anyhow::Result<()> + Send,
        probe: Option<Probe<'_>>,
    ) -> Result<String, WalletError> {
        let mut expired = 0;
        let result = loop {
            let prepared = self.prepare(payment).await?;
            save(&prepared).map_err(|error| WalletError::NotSaved {
                signature: prepared.signature.clone(),
                reason: format!("{error:#}"),
            })?;
            let result = match probe {
                Some(probe) => self.submit_and_settle(&prepared, probe).await,
                None => self.submit(&prepared).await,
            };
            match result {
                Err(WalletError::Expired { signature }) if expired < NEW_SIGNATURES => {
                    expired += 1;
                    warn!("♻️ {} resubmit {expired}/{NEW_SIGNATURES}: {signature} expired", payment.label);
                }
                result => break result.map(|()| prepared.signature),
            }
        };
        for signer in std::iter::once(&payment.payer).chain(&payment.cosigners) {
            self.forget(&signer.address());
        }
        match result {
            Err(error) if payment.is_sol_transfer() && error.account_below_rent() == Some(RECIPIENT) => {
                let signature = error.signature().unwrap_or_default().to_string();
                let least = self.rpc.get_minimum_balance_for_rent_exemption(0).await.unwrap_or(LEAST_BALANCE);
                Err(WalletError::TooLittleForNewWallet { signature, least })
            }
            result => result,
        }
    }

    /// Sends a prepared transaction for the first time and waits for its confirmation. It never
    /// signs a new one. For a transaction that may have been sent before, use
    /// [`resend`](Self::resend) and [`settle`](Self::settle): there, a refusal proves nothing.
    pub async fn submit(&self, prepared: &Prepared) -> Result<(), WalletError> {
        match self.send(prepared).await {
            // The network may have it, so only the chain can answer.
            Ok(()) | Err(WalletError::OutcomeUnknown { .. }) => self.confirm(prepared).await,
            Err(refused) => Err(refused),
        }
    }

    async fn submit_and_settle(&self, prepared: &Prepared, probe: Probe<'_>) -> Result<(), WalletError> {
        match self.submit(prepared).await {
            Err(error @ WalletError::OutcomeUnknown { .. }) => self.search(prepared, Some(probe), error).await,
            result => result,
        }
    }

    /// Confirms a sent transaction with more patience than [`confirm`](Self::confirm): while
    /// the outcome is unknown, it looks again for about a minute.
    pub async fn settle(&self, prepared: &Prepared, probe: Option<Probe<'_>>) -> Result<(), WalletError> {
        match self.confirm(prepared).await {
            Err(error @ WalletError::OutcomeUnknown { .. }) => self.search(prepared, probe, error).await,
            result => result,
        }
    }

    async fn search(
        &self,
        prepared: &Prepared,
        probe: Option<Probe<'_>>,
        unknown: WalletError,
    ) -> Result<(), WalletError> {
        for wait in SETTLE_WAITS_S {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            if let Some(probe) = probe {
                if probe().await {
                    return Ok(());
                }
            }
            match self.outcome(&prepared.signature).await {
                Ok(outcome) => {
                    if let Some(result) = outcome.settled(&prepared.signature) {
                        return result;
                    }
                }
                // A failed read says nothing about the transaction.
                Err(error) => warn!("⚠️ Status of {} is not available: {error}", prepared.signature),
            }
        }
        Err(unknown)
    }

    /// Sends the signed bytes until an RPC accepts them. `Refused` means that no RPC forwarded
    /// them. `OutcomeUnknown` means that one may have: confirm the transaction to find out.
    pub async fn send(&self, prepared: &Prepared) -> Result<(), WalletError> {
        let mut unclear: Option<RpcError> = None;
        let mut refusal: Option<RpcError> = None;
        for attempt in 0..SEND_TRIES {
            if attempt > 0 {
                tokio::time::sleep(SEND_BACKOFF * 2u32.pow(attempt - 1)).await;
            }
            match self.rpc.send_transaction(&prepared.wire, Submission::Checked).await {
                Ok(signature) if signature == prepared.signature => {
                    info!("📤 Transaction sent: {signature}");
                    return Ok(());
                }
                Ok(other) => {
                    unclear = Some(RpcError::decode(format!("the RPC answered with another signature: {other}")));
                }
                Err(SendError::Unclear(error)) => unclear = Some(error),
                Err(SendError::Refused(error)) => refusal = Some(error),
            }
            // An answer can get lost after the network took the transaction.
            if matches!(self.outcome(&prepared.signature).await, Ok(Outcome::Confirmed)) {
                return Ok(());
            }
        }
        match refusal {
            // Only when no try had an unclear answer.
            Some(reason) if unclear.is_none() => {
                for line in reason.logs() {
                    warn!("🔍 {line}");
                }
                Err(WalletError::Refused { signature: prepared.signature.clone(), reason: Box::new(reason) })
            }
            _ => Err(unknown(prepared, unclear.map(|error| error.to_string()).unwrap_or_default())),
        }
    }

    /// Sends an old transaction again to every RPC, for one that was saved before a restart
    /// and may not have landed. Succeeds when one RPC takes it. The same bytes can never pay
    /// twice.
    pub async fn resend(&self, prepared: &Prepared) -> Result<(), WalletError> {
        match self.rpc.send_everywhere(&prepared.wire).await {
            Ok(signature) if signature == prepared.signature => Ok(()),
            Ok(other) => Err(unknown(prepared, format!("the RPC answered with another signature: {other}"))),
            Err(error) => Err(unknown(prepared, error.to_string())),
        }
    }

    /// What happened to a transaction, from its signature alone.
    pub async fn outcome(&self, signature: &str) -> Result<Outcome, WalletError> {
        Ok(Outcome::of(self.rpc.get_signature_status(signature, true).await?.status))
    }

    /// The network fee in lamports of a confirmed transaction, or `None` when it cannot be read.
    pub async fn paid_fee(&self, signature: &str) -> Option<u64> {
        match self.rpc.get_transaction(signature).await {
            Ok(transaction) => transaction?.fee,
            Err(error) => {
                warn!("Unable to read network fee for {signature}: {error}");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};

    use serde_json::{json, Value};
    use timba_protocol::Address;
    use timba_runtime::solana::instructions::transfer_sol;
    use tokio::time::Instant;

    use super::super::testing::{refusal, status, FakeChain, OTHER_RPC, OWN_RPC};
    use super::super::PaymentProblem;
    use super::*;

    const FRIEND: Address = Address([8; 32]);

    fn payment(wallet: &Wallet) -> Payment {
        wallet.sol_transfer(&wallet.signer(7).unwrap(), &FRIEND, 5).unwrap()
    }

    /// Queues answers to the first sends.
    fn answer_sends(chain: &FakeChain, answers: impl IntoIterator<Item = RpcError>) {
        for error in answers {
            chain.rpc.push("sendTransaction", Err(error));
        }
    }

    fn no_funds() -> RpcError {
        refusal(json!({ "InstructionError": [0, { "Custom": 1 }] }), &["insufficient lamports 1, need 5"])
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_is_confirmed_and_changes_the_balances() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let (user, friend) = (wallet.signer(7).unwrap(), wallet.signer(8).unwrap());
        for owner in [&user, &friend] {
            chain.fund(&owner.address(), 100);
            wallet.sol_balance(&owner.address()).await.unwrap();
        }
        let instructions = vec![transfer_sol(&friend.address(), &FRIEND, 5)];
        let payment = Payment::new("test", &user, instructions).cosigned_by(&friend);
        let signature = wallet.pay(&payment).await.unwrap();
        assert_eq!(chain.payments().len(), 1);
        assert_eq!(wallet.outcome(&signature).await.unwrap(), Outcome::Confirmed);
        assert_eq!(wallet.last_sol_balance(&user.address()), None);
        assert_eq!(wallet.last_sol_balance(&friend.address()), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_payment_was_never_sent() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        answer_sends(&chain, [no_funds(), no_funds(), no_funds()]);
        let started = Instant::now();
        let error = wallet.pay(&payment(&wallet)).await.unwrap_err();
        assert!(matches!(&error, WalletError::Refused { reason, .. } if **reason == no_funds()), "{error}");
        assert_eq!(error.problem(), PaymentProblem::MissingSol { lamports: 4 });
        assert_eq!(started.elapsed(), Duration::from_secs(3), "3 tries, 1 and 2 seconds apart");
        assert!(chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_wallet_cannot_get_less_than_the_least_balance() {
        let poor = |account: u64| json!({ "InsufficientFundsForRent": { "account_index": account } });
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let refuse = |account: u64| answer_sends(&chain, [0; 3].map(|_| refusal(poor(account), &[])));
        for least in [1_000_000, LEAST_BALANCE] {
            refuse(1);
            let answer =
                if least == LEAST_BALANCE { Err(RpcError::json_rpc(-32602, "broken")) } else { Ok(json!(least)) };
            chain.rpc.push("getMinimumBalanceForRentExemption", answer);
            let error = wallet.pay(&payment(&wallet)).await.unwrap_err();
            assert_eq!(error.problem(), PaymentProblem::TooLittleForNewWallet { lamports: least });
        }
        // The same failure on the chain.
        chain.land(Duration::ZERO, status("confirmed", poor(1)));
        let error = wallet.pay(&payment(&wallet)).await.unwrap_err();
        assert!(matches!(error, WalletError::TooLittleForNewWallet { .. }), "{error}");

        // Account 0 is the payer. In other payments, account 1 can also be a wallet that pays.
        refuse(0);
        assert_eq!(wallet.pay(&payment(&wallet)).await.unwrap_err().problem(), PaymentProblem::NotEnoughSolForRent);
        let (user, friend) = (wallet.signer(7).unwrap(), wallet.signer(8).unwrap());
        let transfer = |from: &Address| transfer_sol(from, &FRIEND, 5);
        for payment in [
            Payment::new("test", &user, vec![transfer(&friend.address())]).cosigned_by(&friend),
            Payment::new("test", &user, vec![transfer(&user.address()), transfer(&user.address())]),
        ] {
            refuse(1);
            assert_eq!(wallet.pay(&payment).await.unwrap_err().problem(), PaymentProblem::NotEnoughSolForRent);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_node_that_was_behind_gets_another_try() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        answer_sends(&chain, [refusal(json!("BlockhashNotFound"), &[]), refusal(json!("BlockhashNotFound"), &[])]);
        wallet.pay(&payment(&wallet)).await.unwrap();
        assert_eq!(chain.payments().len(), 1);
        assert_eq!(chain.rpc.calls_for("sendTransaction").len(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refusal_after_a_lost_answer_does_not_mean_unpaid() {
        // The first answer got lost, but the network has the transaction. A second try is
        // refused, for example because the money is gone.
        for lands in [true, false] {
            let chain = FakeChain::default();
            let wallet = chain.wallet();
            let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
            answer_sends(&chain, [RpcError::timed_out(), no_funds(), no_funds()]);
            chain.rpc.on(|_, method, _| (method == "sendTransaction").then(|| Err(RpcError::timed_out())));
            if lands {
                chain.set_status_after(Duration::from_secs(10), &prepared.signature, status("confirmed", Value::Null));
            }
            match wallet.submit(&prepared).await {
                Ok(()) => assert!(lands),
                Err(error) => assert!(!lands && error.is_outcome_unknown(), "{error}"),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_answer_is_looked_up_before_the_next_try() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        answer_sends(&chain, [RpcError::timed_out()]);
        chain.set_status(&prepared.signature, status("confirmed", Value::Null));
        assert_eq!(wallet.send(&prepared).await, Ok(()));
        assert_eq!(chain.rpc.calls_for("sendTransaction").len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_rpc_that_takes_the_transaction_ends_the_send() {
        let chain = FakeChain::default();
        chain.lose();
        let wallet = chain.wallet();
        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        let started = Instant::now();
        assert_eq!(wallet.send(&prepared).await, Ok(()));
        assert_eq!((chain.sent().len(), started.elapsed()), (1, Duration::ZERO));
        assert!(chain.rpc.calls_for("getSignatureStatuses").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_about_another_transaction_is_no_answer() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        chain.rpc.on(|_, method, _| (method == "sendTransaction").then(|| Ok(json!("other"))));
        for result in [wallet.send(&prepared).await, wallet.resend(&prepared).await] {
            let error = result.unwrap_err();
            assert!(error.is_outcome_unknown());
            assert!(error.to_string().ends_with("the RPC answered with another signature: other"), "{error}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_is_saved_before_it_is_sent() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let saved = Mutex::new(Vec::new());
        let save = |prepared: &Prepared| {
            assert!(chain.sent().is_empty());
            saved.lock().unwrap().push(prepared.signature.clone());
            Ok(())
        };
        let signature = wallet.pay_with(&payment(&wallet), save, None).await.unwrap();
        assert_eq!(*saved.lock().unwrap(), [signature]);

        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let error = wallet.pay_with(&payment(&wallet), |_| anyhow::bail!("disk full"), None).await.unwrap_err();
        assert!(matches!(&error, WalletError::NotSaved { reason, .. } if reason == "disk full"), "{error}");
        assert!(chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_expired_payment_is_signed_again_twice() {
        let chain = FakeChain::default();
        chain.change(|settings| settings.blockhash_life = 20);
        chain.lose();
        let wallet = chain.wallet();
        let saved = AtomicU32::new(0);
        let save = |_: &Prepared| {
            saved.fetch_add(1, Ordering::Relaxed);
            Ok(())
        };
        let error = wallet.pay_with(&payment(&wallet), save, None).await.unwrap_err();
        assert!(matches!(error, WalletError::Expired { .. }), "{error}");
        assert_eq!((chain.payments().len(), saved.load(Ordering::Relaxed)), (3, 3));

        // The second one lands.
        let chain = FakeChain::default();
        chain.change(|settings| settings.blockhash_life = 20);
        chain.lose();
        let wallet = chain.wallet();
        let payment = payment(&wallet);
        let paying = wallet.pay(&payment);
        let landing = async {
            while chain.payments().len() < 2 {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            chain.land(Duration::ZERO, status("confirmed", Value::Null));
        };
        let (signature, ()) = tokio::join!(paying, landing);
        assert_eq!(chain.payments().len(), 2);
        assert_eq!(wallet.outcome(&signature.unwrap()).await.unwrap(), Outcome::Confirmed);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_or_unknown_payment_is_not_signed_again() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let failure = json!({ "InstructionError": [0, { "Custom": 6 }] });
        chain.land(Duration::ZERO, status("confirmed", failure.clone()));
        let error = wallet.pay(&payment(&wallet)).await.unwrap_err();
        assert!(matches!(error, WalletError::Failed { failure: TransactionFailure(found), .. } if found == failure));
        chain.lose();
        assert!(wallet.pay(&payment(&wallet)).await.unwrap_err().is_outcome_unknown());
        assert_eq!(chain.payments().len(), 2);
    }

    /// Answers `true` from the given call on, and counts the calls.
    struct Effect {
        appears_at: u32,
        calls: Arc<AtomicU32>,
    }

    impl Effect {
        fn after(calls: u32) -> Self {
            Self { appears_at: calls, calls: Arc::default() }
        }

        fn look(&self) -> BoxFuture<'static, bool> {
            let seen = self.calls.fetch_add(1, Ordering::Relaxed) + 1 >= self.appears_at;
            Box::pin(async move { seen })
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_effect_of_a_payment_proves_it() {
        let chain = FakeChain::default();
        chain.lose();
        let wallet = chain.wallet();
        let started = Instant::now();
        let effect = Effect::after(3);
        let look = || effect.look();
        wallet.pay_with(&payment(&wallet), |_| Ok(()), Some(&look)).await.unwrap();
        assert_eq!(effect.calls.load(Ordering::Relaxed), 3);
        let searched = started.elapsed().as_secs();
        assert!((60..75).contains(&searched), "45 seconds, then 2, 4 and 8 more: {searched}");
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_payment_gets_one_more_minute() {
        let chain = FakeChain::default();
        chain.land(Duration::from_secs(100), status("finalized", Value::Null));
        chain.change(|settings| settings.blockhash_life = 1_000);
        let wallet = chain.wallet();
        let effect = Effect::after(u32::MAX);
        let look = || effect.look();
        wallet.pay_with(&payment(&wallet), |_| Ok(()), Some(&look)).await.unwrap();
        assert_eq!(effect.calls.load(Ordering::Relaxed), 6);

        // Without a probe it does not wait that long, but `settle` does.
        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        assert!(wallet.submit(&prepared).await.unwrap_err().is_outcome_unknown());
        assert_eq!(wallet.settle(&prepared, None).await, Ok(()));

        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        chain.rpc.on(|_, method, _| (method == "getSignatureStatuses").then(|| Err(RpcError::json_rpc(-1, "broken"))));
        chain.rpc.on(|_, method, _| (method == "getTransaction").then(|| Err(RpcError::json_rpc(-1, "broken"))));
        let started = Instant::now();
        let error = wallet.settle(&prepared, Some(&look)).await.unwrap_err();
        assert!(error.is_outcome_unknown(), "a failed read never means failed: {error}");
        assert!(started.elapsed() > Duration::from_secs(45 + 62));
        assert_eq!(effect.calls.load(Ordering::Relaxed), 12);
    }

    #[tokio::test(start_paused = true)]
    async fn the_effect_is_asked_only_when_the_status_is_not_clear() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let effect = Effect::after(1);
        let look = || effect.look();
        wallet.pay_with(&payment(&wallet), |_| Ok(()), Some(&look)).await.unwrap();
        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        wallet.send(&prepared).await.unwrap();
        wallet.settle(&prepared, Some(&look)).await.unwrap();
        assert_eq!(effect.calls.load(Ordering::Relaxed), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_payment_goes_to_every_provider() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let prepared = wallet.prepare(&payment(&wallet)).await.unwrap();
        chain.rpc.on(|endpoint, method, _| {
            (endpoint == OWN_RPC && method == "sendTransaction").then(|| Err(RpcError::timed_out()))
        });
        assert_eq!(wallet.resend(&prepared).await, Ok(()));
        let endpoints: Vec<String> = chain.rpc.calls_for("sendTransaction").into_iter().map(|(rpc, _)| rpc).collect();
        assert_eq!(endpoints, [OWN_RPC, OTHER_RPC]);
        chain.rpc.on(|_, method, _| (method == "sendTransaction").then(|| Err(no_funds())));
        let error = wallet.resend(&prepared).await.unwrap_err();
        assert!(error.is_outcome_unknown(), "it may have landed before: {error}");
    }

    #[tokio::test(start_paused = true)]
    async fn only_confirmed_statuses_are_outcomes() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        assert_eq!(wallet.outcome("sig").await.unwrap(), Outcome::Unknown);
        let failure = json!("AccountInUse");
        let failed = |finalized| Outcome::Failed { failure: TransactionFailure(failure.clone()), finalized };
        for (level, failure, outcome) in [
            ("processed", Value::Null, Outcome::Unknown),
            ("processed", failure.clone(), Outcome::Unknown),
            ("confirmed", Value::Null, Outcome::Confirmed),
            ("finalized", Value::Null, Outcome::Confirmed),
            ("confirmed", failure.clone(), failed(false)),
            ("finalized", failure.clone(), failed(true)),
        ] {
            chain.set_status("sig", status(level, failure));
            assert_eq!(wallet.outcome("sig").await.unwrap(), outcome);
        }
        chain.rpc.push("getSignatureStatuses", Err(RpcError::json_rpc(-32602, "bad")));
        assert!(matches!(wallet.outcome("sig").await, Err(WalletError::Rpc(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn reads_the_paid_fee() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        assert_eq!(wallet.paid_fee("sig").await, None);
        chain.set_status("sig", status("confirmed", Value::Null));
        assert_eq!(wallet.paid_fee("sig").await, Some(5_000));
        chain.rpc.push("getTransaction", Err(RpcError::json_rpc(-32602, "bad")));
        assert_eq!(wallet.paid_fee("sig").await, None);
    }
}
