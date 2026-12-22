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
        result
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
        match (unclear, refusal) {
            (None, Some(reason)) => {
                for line in reason.logs() {
                    warn!("🔍 {line}");
                }
                Err(WalletError::Refused { signature: prepared.signature.clone(), reason: Box::new(reason) })
            }
            (Some(error), _) => Err(unknown(prepared, error.to_string())),
            // The loop runs at least once, so one of the two is set.
            (None, None) => Err(unknown(prepared, "not sent")),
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
