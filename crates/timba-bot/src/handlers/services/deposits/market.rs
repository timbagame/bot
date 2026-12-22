//! Dollars for a Lightning deposit, in whole cents, and the sats that they buy.

use timba_runtime::env::js_trim;

use crate::amounts::{self, AmountError};
use crate::format::grouped;

pub const SAT_DECIMALS: u8 = 8;
/// All Bitcoin that can ever exist.
pub const MAX_SATS: u64 = 2_100_000_000_000_000;
/// Places of a price in dollars that count. Together with [`MAX_SATS`], every product here has
/// less than 128 bits.
const PRICE_DECIMALS: u8 = 8;
const PRICE_UNITS_IN_CENT: u128 = 1_000_000;

const OFFERS_SHOWN: usize = 3;

/// The price of Bitcoin, and the limits for one deposit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Market {
    /// `price` buys `sats`. The price is in units of [`PRICE_DECIMALS`].
    price: u128,
    sats: u128,
    min_sats: u64,
    max_sats: u64,
}

impl Market {
    /// `usd` is the price of `sats`.
    pub fn new(usd: Option<&str>, sats: u64, min_sats: u64, max_sats: u64) -> Option<Self> {
        let (whole, fraction) = usd?.split_once('.').unwrap_or((usd?, ""));
        let places = fraction.len().min(PRICE_DECIMALS.into());
        let price = amounts::parse(&format!("{whole}.{}", fraction.get(..places)?), PRICE_DECIMALS).ok()?;
        (min_sats <= max_sats).then(|| Self { price: price.into(), sats: sats.into(), min_sats, max_sats })
    }

    /// The first cent that is enough for the smallest deposit.
    pub fn min_cents(&self) -> u64 {
        capped(self.value(self.min_sats).div_ceil(self.sats * PRICE_UNITS_IN_CENT))
    }

    /// The last cent that the largest deposit takes.
    pub fn max_cents(&self) -> u64 {
        capped(self.value(self.max_sats) / (self.sats * PRICE_UNITS_IN_CENT))
    }

    fn value(&self, sats: u64) -> u128 {
        u128::from(sats) * self.price
    }

    /// The sats for dollars that the user typed or chose, or why not.
    pub fn sats_for(&self, typed: &str) -> Result<u64, String> {
        let typed = js_trim(typed);
        let (min, max) = (self.min_cents(), self.max_cents());
        let cents = match amounts::parse(typed.strip_prefix('$').unwrap_or(typed), 2) {
            Ok(cents) => cents,
            Err(AmountError::TooLarge) => u64::MAX,
            Err(_) => return Err("Enter a positive USD amount, such as 20 or 20.50.".into()),
        };
        if !(min..=max).contains(&cents) {
            return Err(format!("Choose an amount between {} and {}.", dollars(min), dollars(max)));
        }
        Ok(capped((u128::from(cents) * self.sats * PRICE_UNITS_IN_CENT).div_ceil(self.price)))
    }

    /// Whole dollars to offer, from low to high.
    pub fn offers(&self) -> Vec<u64> {
        let limits = self.min_cents()..=self.max_cents();
        let lowest = limits.start().div_ceil(500) * 5;
        let mut offers = Vec::new();
        for dollars in [10, 25, 50, lowest, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000] {
            if limits.contains(&dollars.saturating_mul(100)) && !offers.contains(&dollars) {
                offers.push(dollars);
            }
        }
        offers.truncate(OFFERS_SHOWN);
        offers.sort_unstable();
        offers
    }
}

fn capped(value: u128) -> u64 {
    value.try_into().unwrap_or(u64::MAX)
}

/// `$1,234.50`
pub fn dollars(cents: u64) -> String {
    format!("${}.{:02}", grouped(cents / 100), cents % 100)
}
