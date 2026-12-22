//! What users read when a payment or a swap does not work.

use timba_protocol::address::{SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID};
use timba_protocol::Address;
use timba_runtime::solana::rpc::{RpcError, TransactionFailure};
use timba_runtime::solana::token::TOKEN_2022_PROGRAM_ID;

use super::{FeeBudget, SwapRefusal, WalletError};

const LAMPORTS_PER_SOL: u64 = 1_000_000_000;
/// Error 1 of the system program and of both token programs: the account has too little.
const INSUFFICIENT_FUNDS: u32 = 1;
/// Error of Jupiter's program: the swap would give less than the quote allows.
const SLIPPAGE_EXCEEDED: u32 = 6_001;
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
    /// The recipient has no SOL yet, and the network asks for at least this much.
    TooLittleForNewWallet {
        lamports: u64,
    },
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
pub fn sol_text(lamports: u64) -> String {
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
            WalletError::TooLittleForNewWallet { least, .. } => Self::TooLittleForNewWallet { lamports: *least },
            WalletError::NothingToWithdraw | WalletError::NotEnoughForFee | WalletError::UnwrapCannotRepaySponsor => {
                Self::NotEnoughSolForFees
            }
            WalletError::WrappedSolChanged | WalletError::UnwrapTooLarge { .. } => Self::WrappedSolChanged,
            WalletError::DecimalsChanged => Self::DecimalsChanged,
            WalletError::SwapRefused(SwapRefusal::GivesLess { .. }) => Self::PriceMoved,
            WalletError::SwapRefused(SwapRefusal::Fails(reason)) => {
                let named = reason.transaction_failure().and_then(|failure| Self::from_swap_failure(&failure));
                named.unwrap_or_else(|| refusal_problem(reason))
            }
            _ => Self::Unknown,
        }
    }

    /// The problem of a swap that failed, when Jupiter's program names it.
    pub fn from_swap_failure(failure: &TransactionFailure) -> Option<Self> {
        (failure.custom_program_error() == Some(SLIPPAGE_EXCEEDED)).then_some(Self::PriceMoved)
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
            Self::TooLittleForNewWallet { lamports } => {
                return format!(
                    "⚠️ Amount too small\nThe wallet that gets it has no SOL yet. Send at least {} SOL.",
                    sol_text(*lamports)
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

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::super::testing::refusal;
    use super::*;

    fn fees() -> FeeBudget {
        FeeBudget { single_transaction: 40_000, wrap: 65_000, swap: 200_000, game: 400_000 }
    }

    fn refused(failure: Value, logs: &[&str]) -> PaymentProblem {
        WalletError::Refused { signature: "sig".into(), reason: Box::new(refusal(failure, logs)) }.problem()
    }

    fn failed(failure: Value) -> PaymentProblem {
        WalletError::Failed { signature: "sig".into(), failure: TransactionFailure(failure) }.problem()
    }

    #[test]
    fn shows_sol_rounded_up() {
        for (lamports, text) in [
            (0, "0"),
            (1, "0.000001"),
            (1_000, "0.000001"),
            (1_001, "0.000002"),
            (40_000, "0.00004"),
            (999_999_001, "1"),
            (10_000_000_000, "10"),
            (12_345_678_901, "12.345679"),
            (u64::MAX, "18446744073.709552"),
        ] {
            assert_eq!(sol_text(lamports), text);
        }
    }

    #[test]
    fn a_shortfall_names_the_reason_and_the_way_out() {
        assert_eq!(
            shortfall_text(1_500_000, None, None),
            "💰 Not enough SOL\nYou need about 0.0015 SOL more.\nAdd SOL or reduce the amount and try again."
        );
        assert_eq!(
            shortfall_text(1, Some(" Fees went up.. "), Some("Top up.")),
            "💰 Not enough SOL\nFees went up. You need about 0.000001 SOL more.\nTop up."
        );
        assert!(shortfall_text(1, Some("?!"), None).starts_with("💰 Not enough SOL\nYou need"));
    }

    #[test]
    fn a_refusal_names_what_is_missing() {
        let custom = |code: u32| json!({ "InstructionError": [0, { "Custom": code }] });
        let system = "Program 11111111111111111111111111111111 failed: custom program error: 0x1";
        let token = "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1";
        let token_2022 = "Program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb failed: custom program error: 0x1";
        let game = "Program timbaE77DkZ5SaVatRvuvmsF1hADj8g9kUwxRBwGNJA failed: custom program error: 0x1";
        for (failure, logs, problem) in [
            (
                custom(1),
                vec!["Program log: hi", "Transfer: insufficient lamports 5, need 1000005", system],
                PaymentProblem::MissingSol { lamports: 1_000_000 },
            ),
            // Logs that do not hold two amounts say nothing.
            (custom(1), vec!["insufficient lamports 5", system], PaymentProblem::NotEnoughSolForFees),
            (custom(1), vec!["insufficient lamports 9, need 5", system], PaymentProblem::NotEnoughSolForFees),
            (custom(1), vec!["insufficient lamports x, need 5", system], PaymentProblem::NotEnoughSolForFees),
            (custom(1), vec![token, game], PaymentProblem::NotEnoughTokens),
            (custom(1), vec![token_2022], PaymentProblem::NotEnoughTokens),
            (custom(1), vec![game], PaymentProblem::Rejected),
            (custom(1), vec!["Program nonsense failed: x"], PaymentProblem::Rejected),
            (custom(2), vec![token], PaymentProblem::Rejected),
            (json!("InsufficientFundsForFee"), vec![], PaymentProblem::NotEnoughSolForFees),
            (json!("AccountNotFound"), vec![], PaymentProblem::NotEnoughSolForFees),
            (
                json!({ "InsufficientFundsForRent": { "account_index": 0 } }),
                vec![],
                PaymentProblem::NotEnoughSolForRent,
            ),
            (json!("BlockhashNotFound"), vec![], PaymentProblem::Rejected),
            (Value::Null, vec![], PaymentProblem::Rejected),
        ] {
            assert_eq!(refused(failure.clone(), &logs), problem, "{failure} {logs:?}");
        }
        assert_eq!(failed(json!("InsufficientFundsForFee")), PaymentProblem::NotEnoughSolForFees);
        assert_eq!(failed(custom(6000)), PaymentProblem::Rejected);
    }

    #[test]
    fn every_error_has_a_problem() {
        let signature = || "5xSig".to_string();
        for (error, problem) in [
            (
                WalletError::OutcomeUnknown { signature: signature(), detail: "slow".into() },
                PaymentProblem::StillConfirming { signature: signature() },
            ),
            (WalletError::Expired { signature: signature() }, PaymentProblem::Dropped { signature: signature() }),
            (
                WalletError::TooLittleForNewWallet { signature: signature(), least: 890_880 },
                PaymentProblem::TooLittleForNewWallet { lamports: 890_880 },
            ),
            (WalletError::NothingToWithdraw, PaymentProblem::NotEnoughSolForFees),
            (WalletError::NotEnoughForFee, PaymentProblem::NotEnoughSolForFees),
            (WalletError::UnwrapCannotRepaySponsor, PaymentProblem::NotEnoughSolForFees),
            (WalletError::WrappedSolChanged, PaymentProblem::WrappedSolChanged),
            (WalletError::DecimalsChanged, PaymentProblem::DecimalsChanged),
            (WalletError::Rpc(RpcError::timed_out()), PaymentProblem::Unknown),
        ] {
            assert_eq!(error.problem(), problem, "{error}");
        }
    }

    #[test]
    fn errors_name_their_transaction() {
        let signature = || "sig".to_string();
        let failure = TransactionFailure(json!("x"));
        for (error, unknown) in [
            (WalletError::Refused { signature: signature(), reason: Box::new(RpcError::timed_out()) }, false),
            (WalletError::Failed { signature: signature(), failure }, false),
            (WalletError::TooLittleForNewWallet { signature: signature(), least: 1 }, false),
            (WalletError::Expired { signature: signature() }, false),
            (WalletError::NotSaved { signature: signature(), reason: String::new() }, false),
            (WalletError::OutcomeUnknown { signature: signature(), detail: String::new() }, true),
        ] {
            assert_eq!((error.signature(), error.is_outcome_unknown()), (Some("sig"), unknown), "{error}");
        }
        assert_eq!(WalletError::ZeroAmount.signature(), None);
    }

    #[test]
    fn texts_are_the_ones_that_users_know() {
        let signature = || "5xSig".to_string();
        for (problem, text) in [
            (
                PaymentProblem::StillConfirming { signature: signature() },
                "⏳ Still confirming\nThe network is slow, so this may still go through.\nSignature: 5xSig\nCheck it on Solscan before you retry.",
            ),
            (
                PaymentProblem::Dropped { signature: signature() },
                "⛔ Transaction dropped\nThe network dropped it before it was confirmed.\nSignature: 5xSig\nTry again to send a fresh transaction.",
            ),
            (
                PaymentProblem::MissingSol { lamports: 1_500_000 },
                "💰 Not enough SOL\nThis needs about 0.0015 SOL more. Top up with /deposit and try again.",
            ),
            (
                PaymentProblem::NotEnoughSolForFees,
                "💰 Not enough SOL for fees\nKeep at least 0.00004 SOL in your wallet, or top up with /deposit.",
            ),
            (
                PaymentProblem::NotEnoughSolForRent,
                "💰 Not enough SOL\nOpening a token account needs a small deposit. Keep at least 0.0004 SOL in your wallet and try again.",
            ),
            (
                PaymentProblem::AccountMissing,
                "🏗️ Account setup needed\nKeep at least 0.00004 SOL in your wallet to cover the setup fee.",
            ),
            (
                PaymentProblem::NotEnoughTokens,
                "💰 Not enough tokens\nCheck your balance with /balance and top up before trying again.",
            ),
        ] {
            assert_eq!(problem.text(&fees()), text);
        }
        let others = [
            (PaymentProblem::WrappedSolChanged, "⚠️ WSOL balance changed\n"),
            (PaymentProblem::DecimalsChanged, "⚠️ Token decimals changed\n"),
            (PaymentProblem::AmountTooSmall, "⚠️ Amount too small\nIncrease"),
            (
                PaymentProblem::TooLittleForNewWallet { lamports: 890_880 },
                "⚠️ Amount too small\nThe wallet that gets it has no SOL yet. Send at least 0.000891 SOL.",
            ),
            (PaymentProblem::ZeroPercentage, "⚠️ Amount too small\nThat percentage"),
            (PaymentProblem::WrappedSolLeftover, "🪙 Couldn't convert SOL\nUnwrap"),
            (PaymentProblem::WrapFailed, "🪙 Couldn't convert SOL\nTry again"),
            (PaymentProblem::Rejected, "❌ Transaction failed\n"),
            (PaymentProblem::NoRoute, "🛣️ No swap route\n"),
            (PaymentProblem::UnusableRoute, "🔗 No swap route\n"),
            (PaymentProblem::PriceMoved, "📊 Price moved\n"),
            (PaymentProblem::PriceImpact, "💹 Price impact too high\n"),
            (PaymentProblem::PricesUnavailable, "🌐 Swaps temporarily unavailable\n"),
            (PaymentProblem::NoPrice, "📋 No price available\n"),
            (PaymentProblem::NotTradable, "🚫 Token can't be swapped\n"),
            (PaymentProblem::SameToken, "🔄 Same token\n"),
            (PaymentProblem::Unknown, "❌ Something went wrong\n"),
        ];
        for (problem, start) in others {
            assert!(problem.text(&fees()).starts_with(start), "{problem:?}");
        }
    }

    #[test]
    fn button_alerts_fit() {
        assert_eq!(callback_text("short"), "short");
        let exact = "a".repeat(180);
        assert_eq!(callback_text(&exact), exact);
        assert_eq!(callback_text(&"a".repeat(181)), format!("{}...", "a".repeat(177)));
        // An emoji takes two units.
        assert_eq!(callback_text(&"💰".repeat(91)), format!("{}...", "💰".repeat(88)));
        // It ends at a word, unless the last word is long.
        let words = "word ".repeat(40);
        assert_eq!(callback_text(&words), format!("{}...", "word ".repeat(35).trim_end()));
        let long_word = format!("{} {}", "a".repeat(120), "b".repeat(100));
        assert_eq!(callback_text(&long_word), format!("{} {}...", "a".repeat(120), "b".repeat(56)));
        let shorter_word = format!("{} {}", "a".repeat(127), "b".repeat(100));
        assert_eq!(callback_text(&shorter_word), format!("{}...", "a".repeat(127)));
        let short_words = format!("{} {}", "a".repeat(126), "b".repeat(100));
        assert_eq!(callback_text(&short_words), format!("{} {}...", "a".repeat(126), "b".repeat(50)));
        // A warning keeps its first sentence.
        let rest = "b".repeat(200);
        for start in ["❌ No", "⚠️ Hm", "Error: x", "Failed: x", "Invalid: x"] {
            assert_eq!(callback_text(&format!("{start}. {rest}")), format!("{start}."));
        }
        assert_eq!(callback_text(&format!("Info. {rest}")), format!("Info. {}...", "b".repeat(171)));
        let long_sentence = format!("❌ {}. {rest}", "c".repeat(180));
        assert_eq!(callback_text(&long_sentence), format!("❌ {}...", "c".repeat(175)));
        let full_sentence = format!("Error: {}", "c".repeat(170));
        assert_eq!(callback_text(&format!("{full_sentence}. {rest}")), format!("{full_sentence}..."));
        let no_sentence = format!("❌ {}", "c".repeat(200));
        assert_eq!(callback_text(&no_sentence), callback_text(&long_sentence));
    }
}
