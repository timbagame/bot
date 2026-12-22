//! What a swap to SOL must give when no user confirms its price.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;

use super::offer::Offer;
use super::problem::SwapError;
use crate::app::App;
use crate::prices::Quote;
use crate::wallet::PaymentProblem;

/// The least part of the value of the tokens, in percent. The rest is for the fees of the swap, a
/// price that moves, and a small market.
const LEAST_VALUE: u128 = 90;
/// A rate is for so many base units, because one of them can be worth much less than a lamport.
const UNITS: u128 = 1_000_000_000_000_000_000;

/// How many lamports a token is worth by the last prices.
#[derive(Debug, Clone, Copy)]
pub struct Rate {
    /// For [`UNITS`] base units of the token.
    lamports: u128,
}

impl Rate {
    pub fn new(token: &Quote, decimals: u8, sol: &Quote) -> Self {
        let lamports = token.usd / sol.usd * 10f64.powi(9 - i32::from(decimals)) * UNITS as f64;
        // A number that is too large for the type becomes its largest value.
        Self { lamports: lamports as u128 }
    }

    pub async fn find(app: &App, mint: &Address, decimals: u8) -> Result<Self, SwapError> {
        let (sol, token) = tokio::join!(app.prices.quote(&WRAPPED_SOL_MINT), app.prices.quote(mint));
        let unknown =
            || SwapError::problem(PaymentProblem::NoPrice, format!("the price of {mint} or SOL is not known"));
        let (sol, token) = sol.zip(token).ok_or_else(unknown)?;
        Ok(Self::new(&token, decimals, &sol))
    }

    /// The base units that are worth so many lamports.
    pub fn units(self, lamports: u64) -> u64 {
        u64::try_from(u128::from(lamports) * UNITS / self.lamports.max(1)).unwrap_or(u64::MAX)
    }

    /// Checks that an offer to SOL is close to the price.
    pub fn check(self, offer: &Offer) -> Result<(), SwapError> {
        let worth = u128::from(offer.trade.amount).saturating_mul(self.lamports) / UNITS;
        let gives = offer.least_value();
        if u128::from(gives) * 100 >= worth * LEAST_VALUE {
            return Ok(());
        }
        let reason = format!("the swap gives at least {gives} lamports for tokens that are worth {worth}");
        Err(SwapError::problem(PaymentProblem::PriceImpact, reason))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tokio::time::Instant;

    use super::*;
    use crate::handlers::swaps::jupiter::Trade;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::testing::SOL;
    use crate::tokens::registry::USDC_MINT;

    fn rate(token: f64, decimals: u8, sol: f64) -> Rate {
        let quote = |usd: f64| Quote { usd, asked_at: Instant::now() };
        Rate::new(&quote(token), decimals, &quote(sol))
    }

    #[test]
    fn units_are_worth_what_the_prices_say() {
        assert_eq!(rate(1.0, 6, 100.0).units(1_000_000_000), 100_000_000);
        assert_eq!(rate(100.0, 9, 100.0).units(7), 7);
        // Many units of a cheap token, and few of an expensive one.
        assert_eq!(rate(0.000_01, 5, 100.0).units(1_000), 1_000_000);
        assert_eq!(rate(100_000.0, 8, 100.0).units(1_000_000), 100);
        assert_eq!(rate(1e-30, 9, 100.0).units(1_000), u64::MAX);
        assert_eq!(rate(f64::MAX, 0, 1e-9).units(1_000), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn an_offer_gives_nine_tenths_of_the_value() {
        let market = Market::open();
        let app = &market.test.app;
        let trade = Trade { input: USDC_MINT, output: WRAPPED_SOL_MINT, amount: 3_000_000, taker: market.owner() };
        // At $150 for one SOL.
        let rate = Rate::find(app, &USDC_MINT, 6).await.unwrap();
        for (least_out, is_close) in [(18_000_000, true), (17_999_999, false), (SOL, true), (1, false)] {
            (market.jupiter().amount_out, market.jupiter().least_out) = (SOL, least_out);
            let offer = Offer::find(app, &trade, None).await.unwrap();
            assert_eq!(rate.check(&offer).is_ok(), is_close, "{least_out}");
        }
        let offer = Offer::find(app, &trade, None).await.unwrap();
        let reason = "the swap gives at least 1 lamports for tokens that are worth 20000000";
        assert_eq!(rate.check(&offer).unwrap_err().to_string(), reason);
        assert!(self::rate(f64::MAX, 0, 1e-9).check(&offer).is_err(), "more than any amount of SOL");
    }

    #[tokio::test(start_paused = true)]
    async fn both_prices_must_be_known() {
        for mint in [USDC_MINT, WRAPPED_SOL_MINT] {
            let market = Market::open();
            market.test.http.json(&format!("/price/v3?ids={mint}"), 200, json!({}));
            let error = Rate::find(&market.test.app, &USDC_MINT, 6).await.unwrap_err();
            let reason = format!("the price of {USDC_MINT} or SOL is not known");
            assert_eq!(error, SwapError::problem(PaymentProblem::NoPrice, reason));
        }
    }
}
