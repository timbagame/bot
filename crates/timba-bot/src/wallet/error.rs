//! Why a wallet operation failed, and what the user reads about it.

use timba_protocol::codec::DecodeError;
use timba_protocol::Address;
use timba_runtime::solana::message::MessageError;
use timba_runtime::solana::rpc::{RpcError, TransactionFailure};

use super::problem::PaymentProblem;
use super::SwapRefusal;

/// Callers decide from the variant, never from the text. The text is for the logs.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WalletError {
    /// The network refused the transaction before it was sent. Nothing was paid.
    #[error("Transaction {signature} was refused before it was sent: {reason}")]
    Refused { signature: String, reason: Box<RpcError> },
    /// The transaction is on the chain, and it failed. Only its network fee was paid.
    #[error("Transaction {signature} failed: {failure}")]
    Failed { signature: String, failure: TransactionFailure },
    /// A new wallet would get less SOL than the network asks for. Nothing was paid.
    #[error("Transaction {signature} failed: a new wallet needs {least} lamports")]
    TooLittleForNewWallet { signature: String, least: u64 },
    /// The transaction can no longer land, and no RPC knows it. It is safe to pay again.
    #[error("Transaction {signature} expired before confirmation")]
    Expired { signature: String },
    /// The transaction may still land or may have landed. Paying again could pay twice.
    #[error("The outcome of transaction {signature} is unknown: {detail}")]
    OutcomeUnknown { signature: String, detail: String },

    /// The signature could not be saved, so the transaction was not sent.
    #[error("Transaction {signature} was not sent, because it could not be saved: {reason}")]
    NotSaved { signature: String, reason: String },
    #[error("The RPC did not supply a new blockhash")]
    NoFreshBlockhash,
    #[error("The signature of {0} is missing")]
    MissingSigner(Address),

    /// A read failed before anything was sent.
    #[error(transparent)]
    Rpc(#[from] RpcError),
    #[error(transparent)]
    Message(#[from] MessageError),
    #[error("Unreadable account: {0}")]
    Account(#[from] DecodeError),

    #[error("Missing Telegram id while deriving wallet, refusing to use fallback index 0")]
    MissingTelegramId,
    #[error("Invalid Telegram wallet identity")]
    InvalidIdentity,
    #[error("This Telegram account is shared by many people and has no wallet")]
    SharedAccount,
    #[error("Failed to load operator keypair {0}")]
    OperatorKey(String),

    #[error("The amount must be greater than zero")]
    ZeroAmount,
    #[error("Token mint {0} was not found")]
    MintNotFound(Address),
    /// The scale of the token is not the one that the user confirmed.
    #[error("Token decimals changed. Select the asset again.")]
    DecimalsChanged,
    /// A program address cannot own an ordinary token account.
    #[error("Token owner {0} is off curve")]
    OwnerOffCurve(Address),
    #[error("No SOL available to withdraw.")]
    NothingToWithdraw,
    #[error("Not enough SOL to cover the transaction fee. Leave a small amount for fees and try again.")]
    NotEnoughForFee,

    #[error("No WSOL account found to unwrap.")]
    NoWrappedSolAccount,
    #[error("Your WSOL account is already empty.")]
    WrappedSolEmpty,
    #[error("Invalid WSOL account: {0}")]
    InvalidWrappedSolAccount(&'static str),
    /// The balance is not the one that the user confirmed.
    #[error("WSOL balance changed since confirmation.")]
    WrappedSolChanged,
    #[error("Requested WSOL unwrap ({requested} lamports) exceeds current balance ({available}).")]
    UnwrapTooLarge { requested: u64, available: u64 },
    #[error("Unwrap proceeds and native SOL are insufficient to reimburse the sponsored network fee.")]
    UnwrapCannotRepaySponsor,
    /// The RPC gave no exact fee, which a sponsor needs.
    #[error("Unable to estimate the transaction fee.")]
    FeeUnknown,

    #[error("Oracle changed the game transaction message")]
    OracleChangedMessage,
    #[error("Invalid game transaction: {0}")]
    InvalidGameTransaction(String),
    /// Nobody signed the transaction of a swap.
    #[error("Swap transaction refused: {0}")]
    SwapRefused(#[from] SwapRefusal),
}

impl WalletError {
    /// The transaction that the error is about.
    pub fn signature(&self) -> Option<&str> {
        match self {
            Self::Refused { signature, .. }
            | Self::Failed { signature, .. }
            | Self::TooLittleForNewWallet { signature, .. }
            | Self::Expired { signature }
            | Self::NotSaved { signature, .. }
            | Self::OutcomeUnknown { signature, .. } => Some(signature),
            _ => None,
        }
    }

    /// True when the transaction may still land. Never report it as failed or pay again.
    pub fn is_outcome_unknown(&self) -> bool {
        matches!(self, Self::OutcomeUnknown { .. })
    }

    /// The error number of the program that stopped the transaction.
    pub fn program_error(&self) -> Option<u32> {
        match self {
            Self::Refused { reason, .. } => reason.transaction_failure()?.custom_program_error(),
            Self::Failed { failure, .. } => failure.custom_program_error(),
            _ => None,
        }
    }

    /// The number of the account that would keep less SOL than the network asks for.
    pub(super) fn account_below_rent(&self) -> Option<u64> {
        match self {
            Self::Refused { reason, .. } => reason.transaction_failure()?.account_below_rent(),
            Self::Failed { failure, .. } => failure.account_below_rent(),
            _ => None,
        }
    }

    /// What to tell the user.
    pub fn problem(&self) -> PaymentProblem {
        PaymentProblem::from_wallet(self)
    }
}
