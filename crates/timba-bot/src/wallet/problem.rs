//! What users read when a payment or a swap does not work.

use timba_protocol::address::{SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID};
use timba_protocol::Address;
use timba_runtime::solana::rpc::{RpcError, TransactionFailure};
use timba_runtime::solana::token::TOKEN_2022_PROGRAM_ID;

use super::{FeeBudget, WalletError};

const LAMPORTS_PER_SOL: u64 = 1_000_000_000;
/// Error 1 of the system program and of both token programs: the account has too little.
const INSUFFICIENT_FUNDS: u32 = 1;
/// Telegram shows at most this much text in a button alert.
const CALLBACK_TEXT_LENGTH: usize = 180;

/// A reason that a user can understand. [`PaymentProblem::text`] is the message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PaymentProblem {
    StillConfirming {
        signature: String,
    },
    Dropped {
        signature: String,
    },
    /// The network named the missing amount.
    MissingSol {
        lamports: u64,
    },
    NotEnoughSolForFees,
    /// An account would have less SOL than the network asks for.
    NotEnoughSolForRent,
    NotEnoughTokens,
    WrappedSolChanged,
    DecimalsChanged,
    AmountTooSmall,
    ZeroPercentage,
    AccountMissing,
    WrappedSolLeftover,
    WrapFailed,
    Rejected,
    NoRoute,
    /// The route needs a lookup table that the bot cannot read.
    UnusableRoute,
    PriceMoved,
    PriceImpact,
    PricesUnavailable,
    NoPrice,
    NotTradable,
    SameToken,
    Unknown,
}

/// SOL with up to 6 decimals, rounded up so that the shown amount is enough.
fn sol_text(lamports: u64) -> String {
    let micros = lamports.div_ceil(1_000);
    let (whole, part) = (micros / (LAMPORTS_PER_SOL / 1_000), micros % (LAMPORTS_PER_SOL / 1_000));
    let text = format!("{whole}.{part:06}");
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// The message for a user who lacks `missing` lamports. `reason` and `action` are sentences.
pub fn shortfall_text(missing: u64, reason: Option<&str>, action: Option<&str>) -> String {
    let reason = reason.unwrap_or_default().trim().trim_end_matches(['.', '?', '!']);
    let reason = if reason.is_empty() { String::new() } else { format!("{reason}. ") };
    let action = action.unwrap_or("Add SOL or reduce the amount and try again.");
    format!("💰 Not enough SOL\n{reason}You need about {} SOL more.\n{action}", sol_text(missing))
}

/// The missing lamports from the system program's log `insufficient lamports 5, need 7`.
fn missing_lamports(logs: &[&str]) -> Option<u64> {
    logs.iter().find_map(|log| {
        let (_, amounts) = log.split_once("insufficient lamports ")?;
        let (available, needed) = amounts.split_once(", need ")?;
        let needed = needed.split(|c: char| !c.is_ascii_digit()).next()?;
        needed.parse::<u64>().ok()?.checked_sub(available.parse().ok()?)
    })
}

/// The program that failed first, from the log `Program <address> failed: ...`.
fn failed_program(logs: &[&str]) -> Option<Address> {
    logs.iter().find_map(|log| {
        let (program, _) = log.strip_prefix("Program ")?.split_once(" failed: ")?;
        Address::parse(program).ok()
    })
}

fn failure_problem(failure: &TransactionFailure) -> PaymentProblem {
    if failure.is("InsufficientFundsForRent") {
        PaymentProblem::NotEnoughSolForRent
    } else if failure.is("InsufficientFundsForFee") || failure.is("AccountNotFound") {
        // The network does not know the payer when it never had SOL.
        PaymentProblem::NotEnoughSolForFees
    } else {
        PaymentProblem::Rejected
    }
}

fn refusal_problem(reason: &RpcError) -> PaymentProblem {
    let logs = reason.logs();
    if let Some(lamports) = missing_lamports(&logs) {
        return PaymentProblem::MissingSol { lamports };
    }
    let Some(failure) = reason.transaction_failure() else { return PaymentProblem::Rejected };
    if failure.custom_program_error() == Some(INSUFFICIENT_FUNDS) {
        match failed_program(&logs) {
            Some(TOKEN_PROGRAM_ID | TOKEN_2022_PROGRAM_ID) => return PaymentProblem::NotEnoughTokens,
            Some(SYSTEM_PROGRAM_ID) => return PaymentProblem::NotEnoughSolForFees,
            _ => {}
        }
    }
    failure_problem(&failure)
}

impl PaymentProblem {
    pub(super) fn from_wallet(error: &WalletError) -> Self {
        match error {
            WalletError::OutcomeUnknown { signature, .. } => Self::StillConfirming { signature: signature.clone() },
            WalletError::Expired { signature } => Self::Dropped { signature: signature.clone() },
            WalletError::Refused { reason, .. } => refusal_problem(reason),
            WalletError::Failed { failure, .. } => failure_problem(failure),
            WalletError::NothingToWithdraw | WalletError::NotEnoughForFee | WalletError::UnwrapCannotRepaySponsor => {
                Self::NotEnoughSolForFees
            }
            WalletError::WrappedSolChanged => Self::WrappedSolChanged,
            WalletError::DecimalsChanged => Self::DecimalsChanged,
            _ => Self::Unknown,
        }
    }

    /// The message for the user. `fees` gives the amounts to keep in the wallet.
    pub fn text(&self, fees: &FeeBudget) -> String {
        let for_fees = sol_text(fees.single_transaction);
        let text = match self {
            Self::StillConfirming { signature } => {
                return format!(
                    "⏳ Still confirming\nThe network is slow, so this may still go through.\nSignature: {signature}\nCheck it on Solscan before you retry."
                )
            }
            Self::Dropped { signature } => {
                return format!(
                    "⛔ Transaction dropped\nThe network dropped it before it was confirmed.\nSignature: {signature}\nTry again to send a fresh transaction."
                )
            }
            Self::MissingSol { lamports } => {
                return format!(
                    "💰 Not enough SOL\nThis needs about {} SOL more. Top up with /deposit and try again.",
                    sol_text(*lamports)
                )
            }
            Self::NotEnoughSolForFees => {
                return format!(
                    "💰 Not enough SOL for fees\nKeep at least {for_fees} SOL in your wallet, or top up with /deposit."
                )
            }
            Self::NotEnoughSolForRent => {
                return format!(
                    "💰 Not enough SOL\nOpening a token account needs a small deposit. Keep at least {} SOL in your wallet and try again.",
                    sol_text(fees.game)
                )
            }
            Self::AccountMissing => {
                return format!(
                    "🏗️ Account setup needed\nKeep at least {for_fees} SOL in your wallet to cover the setup fee."
                )
            }
            Self::NotEnoughTokens => {
                "💰 Not enough tokens\nCheck your balance with /balance and top up before trying again."
            }
            Self::WrappedSolChanged => "⚠️ WSOL balance changed\nOpen Unwrap again to review the new balance.",
            Self::DecimalsChanged => "⚠️ Token decimals changed\nOpen Withdraw again to review the token.",
            Self::AmountTooSmall => "⚠️ Amount too small\nIncrease the swap amount and try again.",
            Self::ZeroPercentage => {
                "⚠️ Amount too small\nThat percentage leaves nothing after fees. Pick a larger one or type a custom amount."
            }
            Self::WrappedSolLeftover => {
                "🪙 Couldn't convert SOL\nUnwrap any leftover WSOL from wallet ⚙️ Settings, then try again. Ask an admin if it keeps happening."
            }
            Self::WrapFailed => {
                "🪙 Couldn't convert SOL\nTry again in a moment, or add more SOL if it keeps happening."
            }
            Self::Rejected => {
                "❌ Transaction failed\nThe network rejected it. Try again shortly, or ask an admin if it keeps happening."
            }
            Self::NoRoute => {
                "🛣️ No swap route\nThere's no way to trade this pair right now. Try a smaller amount, another pair, or later.\nKeep some SOL in your wallet for fees."
            }
            Self::UnusableRoute => {
                "🔗 No swap route\nThis trade needs a route we can't use here. Try a smaller amount or another pair."
            }
            Self::PriceMoved => {
                "📊 Price moved\nThe price changed too much while swapping. Try a smaller amount or a slightly higher tolerance."
            }
            Self::PriceImpact => {
                "💹 Price impact too high\nThis swap would move the price too much. Try a smaller amount or split it into several trades."
            }
            Self::PricesUnavailable => {
                "🌐 Swaps temporarily unavailable\nWe can't reach the price service right now. Wait a moment and try again."
            }
            Self::NoPrice => {
                "📋 No price available\nWe couldn't price this swap. Try again shortly or pick another pair."
            }
            Self::NotTradable => {
                "🚫 Token can't be swapped\nThis token isn't tradable yet. Try a more liquid pair like SOL or USDC."
            }
            Self::SameToken => {
                "🔄 Same token\nYou can't swap a token for itself. Pick a different token to receive."
            }
            Self::Unknown => {
                "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening."
            }
        };
        text.to_string()
    }
}

/// Shortens a message for a button alert: to its first sentence when it starts with a
/// warning, or else at a word.
pub fn callback_text(message: &str) -> String {
    // Telegram counts UTF-16 units.
    let cut = |limit: usize| {
        let mut length = 0;
        let end = message.char_indices().find(|(_, character)| {
            length += character.len_utf16();
            length > limit
        });
        end.map_or(message, |(end, _)| message.get(..end).unwrap_or(message))
    };
    if cut(CALLBACK_TEXT_LENGTH).len() == message.len() {
        return message.to_string();
    }
    let start = cut(CALLBACK_TEXT_LENGTH - 3);
    if ["❌", "⚠️", "Error:", "Failed:", "Invalid:"].iter().any(|prefix| message.starts_with(prefix)) {
        if let Some((sentence, _)) = message.split_once(". ") {
            if sentence.len() < start.len() {
                return format!("{sentence}.");
            }
        }
    }
    let words = start.rsplit_once(' ').map(|(words, _)| words);
    // A long last word would leave too little text.
    let long = |words: &&str| words.encode_utf16().count() * 10 > CALLBACK_TEXT_LENGTH * 7;
    format!("{}...", words.filter(long).unwrap_or(start))
}
