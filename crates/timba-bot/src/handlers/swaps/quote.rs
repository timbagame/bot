//! What a user asks to swap, and what they get for it.

use std::time::Duration;

use timba_runtime::info;
use tokio::time::Instant;

use super::jupiter::Trade;
use super::offer::Offer;
use super::problem::SwapError;
use super::side::Side;
use super::sponsor;
use crate::amounts::{self, fee_hint, Keep, Source};
use crate::app::App;
use crate::store::swaps::{SwapFee, SwapKind, SwapPlan};
use crate::wallet::PaymentProblem;

/// How long a user can confirm a quote. Prices move, so an older one says too little.
const QUOTE_LIFE: Duration = Duration::from_secs(120);
const NOT_ENOUGH_SOL: &str = "Not enough SOL to swap this amount and pay fees";

/// A swap that a user chose, before its price is known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ask {
    pub user: u64,
    pub from: Side,
    pub to: Side,
    /// As the user gave it, such as `25%`.
    pub amount: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Deal {
    /// SOL to wrapped SOL.
    Wrap,
    /// Wrapped SOL to SOL.
    Unwrap,
    Swap(Box<Offer>),
}

/// The price of a swap, as the user reads it before they confirm.
#[derive(Debug, Clone, PartialEq)]
pub struct Quote {
    pub ask: Ask,
    /// What the user pays, in base units.
    pub amount: u64,
    pub deal: Deal,
    asked_at: Instant,
}

impl Ask {
    /// The amount in base units. The current balance covers it and what the swap itself costs.
    pub async fn size(&self, app: &App) -> Result<u64, SwapError> {
        let owner = app.wallet.address(self.user)?;
        let token = &self.from.token;
        if !token.native {
            let balance = app.wallet.token_balance(&owner, &token.mint).await?;
            let source = Source::Token { balance, decimals: token.decimals, ticker: &self.from.name() };
            return Ok(amounts::spend(&self.amount, &source)?);
        }
        let limits = &app.config.limits;
        let balance = app.wallet.fresh_sol_balance(&owner).await?;
        let fees = limits.swap_min_lamports.min(balance);
        let too_much = format!("{NOT_ENOUGH_SOL}{}", fee_hint(fees));
        let keep = Keep { fees, reserve: limits.sol_max_buffer, nothing_left: NOT_ENOUGH_SOL, too_much: &too_much };
        Ok(amounts::spend(&self.amount, &Source::Sol { balance, keep })?)
    }

    /// The price of a swap of `amount` base units.
    pub async fn quote(&self, app: &App, amount: u64) -> Result<Quote, SwapError> {
        let asked_at = Instant::now();
        let (from, to) = (&self.from.token, &self.to.token);
        let deal = match (from.native, to.native) {
            _ if from.mint != to.mint => {
                let trade = Trade { input: from.mint, output: to.mint, amount, taker: app.wallet.address(self.user)? };
                let terms = sponsor::terms(app, &trade.taker, from, to, amount).await?;
                let offer = Offer::recent(app, &trade, &terms).await?;
                if offer.is_sponsored() {
                    info!("The operator sponsors a swap of {} for user {}", self.from.name(), self.user);
                }
                Deal::Swap(Box::new(offer))
            }
            (true, false) => Deal::Wrap,
            (false, true) => Deal::Unwrap,
            _ => {
                let reason = format!("both sides are {}", from.mint);
                return Err(SwapError::problem(PaymentProblem::SameToken, reason));
            }
        };
        Ok(Quote { ask: self.clone(), amount, deal, asked_at })
    }
}

impl Quote {
    /// What the messages and the history of this swap need.
    pub fn plan(&self) -> SwapPlan {
        let kind = match self.deal {
            Deal::Wrap => SwapKind::Wrap,
            Deal::Unwrap => SwapKind::Unwrap,
            Deal::Swap(_) => SwapKind::Swap,
        };
        let (from, to) = (self.ask.from.token.clone(), self.ask.to.token.clone());
        let (amount, amount_out) = (self.amount, self.amount);
        let plan = SwapPlan { kind, from, to, amount, amount_out, fee: SwapFee::default(), sponsor: None };
        match &self.deal {
            Deal::Swap(offer) => offer.update(plan),
            _ => plan,
        }
    }

    /// Whether it is too old to confirm.
    pub fn is_expired(&self) -> bool {
        self.asked_at.elapsed() > QUOTE_LIFE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::amounts::AmountError;
    use crate::handlers::swaps::side;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::testing::SOL;
    use crate::store::swaps::SwapSponsor;

    async fn ask(market: &Market, from: &str, to: &str, amount: &str) -> Ask {
        let app = &market.test.app;
        let (from, to) = (side::read(app, from).await.unwrap(), side::read(app, to).await.unwrap());
        Ask { user: 7, from, to, amount: amount.into() }
    }

    #[tokio::test(start_paused = true)]
    async fn the_amount_leaves_sol_for_the_fees() {
        let market = Market::open();
        let size =
            async |from: &str, amount: &str| ask(&market, from, "TIMBA", amount).await.size(&market.test.app).await;
        assert_eq!(size("SOL", "max").await, Ok(2 * SOL - 10_500_000));
        assert_eq!(size("SOL", "100%").await, Ok(2 * SOL - 10_000_000));
        assert_eq!(size("SOL", "1.99").await, Ok(1_990_000_000));
        assert_eq!(size("USDC", "max").await, Ok(5_000_000));
        assert_eq!(size("USDC", "20%").await, Ok(1_000_000));
        assert_eq!(size("USDC", "5.000001").await, Err(AmountError::NotEnoughTokens.into()));
        assert_eq!(size("WSOL", "max").await, Err(AmountError::NoTokens("WSOL".into()).into()));
        let refused = |text: &str| Err(AmountError::NotEnoughSol(text.into()).into());
        let too_much = "Not enough SOL to swap this amount and pay fees (keep ~0.01 SOL for fees)";
        assert_eq!(size("SOL", "1.990000001").await, refused(too_much));
        market.fund(4_000_000);
        assert_eq!(size("SOL", "50%").await, refused("Not enough SOL to swap this amount and pay fees"));
        let too_much = "Not enough SOL to swap this amount and pay fees (keep ~0.004 SOL for fees)";
        assert_eq!(size("SOL", "0.001").await, refused(too_much));
    }

    #[tokio::test(start_paused = true)]
    async fn a_quote_knows_everything_that_the_swap_needs() {
        let market = Market::open();
        let app = &market.test.app;
        let quote = ask(&market, "USDC", "SOL", "max").await.quote(app, 5_000_000).await.unwrap();
        let plan = quote.plan();
        assert_eq!((plan.kind, plan.amount, plan.amount_out), (SwapKind::Swap, 5_000_000, 100_000_000));
        assert_eq!((plan.from.ticker.as_str(), plan.to.ticker.as_str()), ("USDC", "SOL"));
        assert_eq!((plan.fee.bps, plan.fee.amount, plan.sponsor), (Some(100), Some(77), None));

        market.fund(0);
        app.wallet.forget(&market.owner());
        let quote = ask(&market, "USDC", "SOL", "max").await.quote(app, 5_000_000).await.unwrap();
        assert_eq!(quote.plan().sponsor, Some(SwapSponsor { estimate: 5_100, repayment: 0 }));
        assert_eq!(quote.plan().fee.bps, Some(255));

        for (from, to, kind) in [("SOL", "WSOL", SwapKind::Wrap), ("WSOL", "SOL", SwapKind::Unwrap)] {
            let orders = market.requests("/order?").len();
            let plan = ask(&market, from, to, "max").await.quote(app, 5).await.unwrap().plan();
            assert_eq!((plan.kind, plan.amount, plan.amount_out, plan.fee), (kind, 5, 5, SwapFee::default()));
            assert_eq!(market.requests("/order?").len(), orders);
        }
        for same in ["USDC", "SOL", "WSOL"] {
            let error = ask(&market, same, same, "max").await.quote(app, 5).await.unwrap_err();
            assert!(matches!(error, SwapError::Problem { problem: PaymentProblem::SameToken, .. }), "{error}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_quote_can_be_confirmed_for_two_minutes() {
        let market = Market::open();
        let quote = ask(&market, "SOL", "WSOL", "max").await.quote(&market.test.app, 5).await.unwrap();
        tokio::time::advance(Duration::from_secs(120)).await;
        assert!(!quote.is_expired());
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(quote.is_expired());
    }
}
