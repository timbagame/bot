//! Why a swap or its quote does not work, and what the user reads about it.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;

use super::jupiter::JupiterError;
use crate::amounts::AmountError;
use crate::wallet::{FeeBudget, PaymentProblem, WalletError};

#[derive(Debug, PartialEq, thiserror::Error)]
pub enum SwapError {
    #[error(transparent)]
    Amount(#[from] AmountError),
    #[error(transparent)]
    Jupiter(#[from] JupiterError),
    #[error(transparent)]
    Wallet(#[from] WalletError),
    /// The user confirmed, and then nothing was signed.
    #[error("the swap did not start")]
    NotSent,
    /// A swap to SOL that leaves too little after its costs.
    #[error("the swap gives {gives} lamports and costs {costs}")]
    TooCostly { gives: u64, costs: u64 },
    /// A reason with a text for the user, and one for the log.
    #[error("{reason}")]
    Problem { problem: PaymentProblem, reason: String },
}

impl SwapError {
    pub fn problem(problem: PaymentProblem, reason: impl Into<String>) -> Self {
        Self::Problem { problem, reason: reason.into() }
    }

    /// Jupiter does not answer, so the same amount can work in a moment.
    pub fn is_busy(&self) -> bool {
        matches!(self, Self::Jupiter(JupiterError::Unavailable(_)))
    }

    /// The transaction of the swap may still work, or may have worked.
    pub fn is_unknown(&self) -> bool {
        matches!(self, Self::Wallet(WalletError::OutcomeUnknown { .. }))
    }

    /// The message for the user, in plain text. `input` is the token that the user pays with.
    pub fn text(&self, input: &Address, fees: &FeeBudget) -> String {
        let problem = match self {
            Self::Amount(AmountError::ZeroPercentage) => PaymentProblem::ZeroPercentage,
            Self::Amount(AmountError::NoTokens(_) | AmountError::NotEnoughTokens) => PaymentProblem::NotEnoughTokens,
            Self::Amount(error) => return format!("❌ {error}"),
            Self::NotSent => {
                return "⚠️ Swap not sent\nThis swap did not start, so nothing was swapped. You can try again.".into()
            }
            Self::Wallet(WalletError::NoWrappedSolAccount | WalletError::WrappedSolEmpty) => {
                return "❌ Unwrap failed\nYour WSOL account is already empty.".into()
            }
            Self::TooCostly { .. } => PaymentProblem::AmountTooSmall,
            Self::Jupiter(error) => jupiter_problem(error, input),
            Self::Wallet(error) => error.problem(),
            Self::Problem { problem, .. } => problem.clone(),
        };
        problem.text(fees)
    }
}

fn jupiter_problem(error: &JupiterError, input: &Address) -> PaymentProblem {
    match error {
        JupiterError::Unavailable(_) => PaymentProblem::PricesUnavailable,
        JupiterError::NoRoute => PaymentProblem::NoRoute,
        JupiterError::NotTradable => PaymentProblem::NotTradable,
        JupiterError::NotEnoughFunds if *input != WRAPPED_SOL_MINT => PaymentProblem::NotEnoughTokens,
        JupiterError::NotEnoughFunds | JupiterError::NotEnoughSol => PaymentProblem::NotEnoughSolForFees,
        JupiterError::TooSmall => PaymentProblem::AmountTooSmall,
        JupiterError::Refused(_) | JupiterError::BadAnswer(_) => PaymentProblem::NoPrice,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::FakeChain;

    #[test]
    fn every_error_has_a_text_for_the_user() {
        let fees = FakeChain::default().wallet().last_fee_budget();
        let first_line =
            |error: SwapError, input| error.text(&input, &fees).lines().next().unwrap_or_default().to_string();
        let jupiter = |error: JupiterError| first_line(error.into(), USDC_MINT);
        assert_eq!(jupiter(JupiterError::Unavailable("busy".into())), "🌐 Swaps temporarily unavailable");
        assert_eq!(jupiter(JupiterError::NoRoute), "🛣️ No swap route");
        assert_eq!(jupiter(JupiterError::NotTradable), "🚫 Token can't be swapped");
        assert_eq!(jupiter(JupiterError::NotEnoughFunds), "💰 Not enough tokens");
        assert_eq!(first_line(JupiterError::NotEnoughFunds.into(), WRAPPED_SOL_MINT), "💰 Not enough SOL for fees");
        assert_eq!(jupiter(JupiterError::NotEnoughSol), "💰 Not enough SOL for fees");
        assert_eq!(jupiter(JupiterError::TooSmall), "⚠️ Amount too small");
        assert_eq!(jupiter(JupiterError::Refused("no".into())), "📋 No price available");
        assert_eq!(jupiter(JupiterError::BadAnswer("what".into())), "📋 No price available");

        let amount = |error: AmountError| SwapError::from(error).text(&USDC_MINT, &fees);
        assert!(amount(AmountError::ZeroPercentage).contains("That percentage leaves nothing"));
        assert!(amount(AmountError::NoTokens("USDC".into())).starts_with("💰 Not enough tokens"));
        assert!(amount(AmountError::NotEnoughTokens).starts_with("💰 Not enough tokens"));
        assert_eq!(amount(AmountError::NotEnoughSol("Not enough SOL here".into())), "❌ Not enough SOL here");

        assert_eq!(first_line(WalletError::NotEnoughForFee.into(), USDC_MINT), "💰 Not enough SOL for fees");
        let empty = "❌ Unwrap failed\nYour WSOL account is already empty.";
        assert_eq!(SwapError::from(WalletError::WrappedSolEmpty).text(&USDC_MINT, &fees), empty);
        assert_eq!(SwapError::from(WalletError::NoWrappedSolAccount).text(&USDC_MINT, &fees), empty);
        assert_eq!(first_line(SwapError::NotSent, USDC_MINT), "⚠️ Swap not sent");
        let costly = SwapError::TooCostly { gives: 5, costs: 7 };
        assert_eq!(costly.to_string(), "the swap gives 5 lamports and costs 7");
        assert_eq!(first_line(costly, USDC_MINT), "⚠️ Amount too small");
        let known = SwapError::problem(PaymentProblem::SameToken, "USDC to USDC");
        assert_eq!(known.to_string(), "USDC to USDC");
        assert_eq!(first_line(known, USDC_MINT), "🔄 Same token");
    }

    #[test]
    fn only_a_missing_answer_is_worth_a_retry() {
        assert!(SwapError::from(JupiterError::Unavailable("busy".into())).is_busy());
        assert!(!SwapError::from(JupiterError::NoRoute).is_busy());
        assert!(!SwapError::from(AmountError::Zero).is_busy());
    }
}
