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

    /// What the tokens of an offer are worth, and the least that it must give for them.
    fn limits(self, offer: &Offer) -> (u128, u128) {
        let worth = u128::from(offer.trade.amount).saturating_mul(self.lamports) / UNITS;
        (worth, (worth * LEAST_VALUE).div_ceil(100))
    }

    /// Whether an offer to SOL is close to the price before all its costs.
    pub fn is_good_before_costs(self, offer: &Offer) -> bool {
        u128::from(offer.least_value()) >= self.limits(offer).1
    }

    /// Checks that an offer to SOL is close to the price, and lets it cost the taker only as much
    /// as keeps it so.
    pub fn check(self, offer: Offer) -> Result<Offer, SwapError> {
        let (worth, least) = self.limits(&offer);
        let (gives, fee) = (offer.least_out, offer.own_network_fee());
        let spare = u64::try_from(least).ok().and_then(|least| gives.checked_sub(least));
        if let Some(spare) = spare.filter(|spare| *spare >= fee) {
            return Ok(offer.limit_costs(spare));
        }
        let reason = format!("the swap gives at least {gives} lamports for {worth} and costs {fee}");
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
        for (least_out, is_close) in [(18_005_100, true), (18_005_099, false), (SOL, true), (1, false)] {
            (market.jupiter().amount_out, market.jupiter().least_out) = (SOL, least_out);
            let offer = Offer::find(app, &trade, None).await.unwrap();
            assert_eq!(rate.check(offer).is_ok(), is_close, "{least_out}");
        }
        let offer = Offer::find(app, &trade, None).await.unwrap();
        let reason = "the swap gives at least 1 lamports for 20000000 and costs 5100";
        assert_eq!(rate.check(offer.clone()).unwrap_err().to_string(), reason);
        assert!(self::rate(f64::MAX, 0, 1e-9).check(offer).is_err(), "more than any amount of SOL");
        // Nine tenths of 11 lamports are 10 whole ones.
        let few = Trade { amount: 7, ..trade };
        let rate = self::rate(2.56, 6, 1_600.0);
        for (least_out, is_close) in [(5_110, true), (5_109, false)] {
            (market.jupiter().amount_out, market.jupiter().least_out) = (SOL, least_out);
            let offer = Offer::find(app, &few, None).await.unwrap();
            assert_eq!(rate.check(offer).is_ok(), is_close, "{least_out}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_costs_of_an_offer_leave_nine_tenths_of_the_value() {
        let market = Market::open();
        market.stock_operator(2 * SOL, &[(USDC_MINT, 3_000_000)]);
        let (app, operator) = (&market.test.app, market.test.app.wallet.operator().unwrap());
        let trade = Trade { input: USDC_MINT, output: WRAPPED_SOL_MINT, amount: 3_000_000, taker: market.operator };
        let rate = Rate::find(app, &USDC_MINT, 6).await.unwrap();
        // The network fee is 5,100, and a swap may open accounts for the rest.
        for (least_out, opens, works) in [
            (18_005_100, 0, true),
            (18_005_100, 1, false),
            (19_000_000, 994_900, true),
            (19_000_000, 994_901, false),
            (SOL, 10_000_000 - 5_100, true),
            (SOL, 10_000_000 - 5_099, false),
        ] {
            (market.jupiter().amount_out, market.jupiter().least_out) = (least_out, least_out);
            market.jupiter().opens = opens;
            let offer = rate.check(Offer::find(app, &trade, None).await.unwrap()).unwrap();
            assert_eq!(offer.sign(app, &operator, least_out).await.is_ok(), works, "{least_out} {opens}");
        }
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
