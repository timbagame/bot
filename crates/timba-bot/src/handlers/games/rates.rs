//! What players won and lost, in dollars.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use futures::{stream, StreamExt};
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_runtime::warn;

use crate::app::App;
use crate::games::parse_address;

const READ_AT_ONCE: usize = 8;

/// The price and the decimals of tokens, by the names that the statistics use.
#[derive(Debug, Default)]
pub struct Rates(HashMap<String, (f64, u8)>);

impl Rates {
    /// Leaves out tokens without a price.
    pub async fn read<'a>(app: &App, tokens: impl Iterator<Item = &'a String>) -> Self {
        let unique: BTreeSet<String> = tokens.cloned().collect();
        let rates = stream::iter(unique).map(|token| rate(app, token));
        Self(rates.buffer_unordered(READ_AT_ONCE).filter_map(std::future::ready).collect().await)
    }

    /// The value of base units of many tokens, for a list or a rank and never for a payment.
    pub fn dollars(&self, amounts: &BTreeMap<String, i128>) -> f64 {
        let value = |(token, units): (&String, &i128)| {
            let (price, decimals) = self.0.get(token)?;
            Some(*units as f64 / 10_f64.powi((*decimals).into()) * price)
        };
        amounts.iter().filter_map(value).sum()
    }
}

async fn rate(app: &App, token: String) -> Option<(String, (f64, u8))> {
    // Old games have no mint, because they were for SOL.
    let mint = if token == "SOL" { WRAPPED_SOL_MINT } else { parse_address(&token)? };
    let known = app.tokens.by_address(&mint).await;
    let decimals = known.map_err(|problem| warn!("Statistics leave out {mint}: {}", problem.html())).ok()?.decimals;
    Some((token, (app.prices.quote(&mint).await?.usd, decimals)))
}

#[cfg(test)]
mod tests {
    use timba_protocol::Address;

    use super::super::testing::app_with_prices;
    use super::*;
    use crate::tokens::registry::USDC_MINT;

    #[tokio::test]
    async fn tokens_without_a_price_count_nothing() {
        let test = app_with_prices();
        let (usdc, unknown) = (USDC_MINT.to_base58(), Address([3; 32]).to_base58());
        let amounts = BTreeMap::from([
            (usdc.clone(), 2_500_000),
            ("SOL".to_string(), 1_000_000_000),
            (unknown, 9),
            ("not a mint".to_string(), 9),
        ]);
        let rates = Rates::read(&test.app, amounts.keys()).await;
        assert_eq!(rates.dollars(&amounts), 2.5);
        assert_eq!(rates.dollars(&BTreeMap::from([(usdc, -1_000_000)])), -1.0);
        let sol = Rates(HashMap::from([("SOL".to_string(), (150.0, 9))]));
        assert_eq!(sol.dollars(&amounts), 150.0);
        assert_eq!(Rates::default().dollars(&amounts), 0.0);
    }
}
