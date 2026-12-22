//! The extra swap fee, in hundredths of a percent, that pays the operator back when it pays
//! for the swap of a user without SOL.

/// Jupiter accepts at most this fee.
pub const MAX_FEE_BPS: u16 = 255;
/// Jupiter refuses a lower fee for a swap with a referral.
pub const MIN_SWAP_FEE_BPS: u16 = 100;
/// The fee of a swap that the user pays for.
pub const BASE_FEE_BPS: u16 = MIN_SWAP_FEE_BPS;
pub const MAX_EXTRA_FEE_BPS: u16 = MAX_FEE_BPS - BASE_FEE_BPS;
const LOWEST_FEE_BPS: u16 = 50;

const LAMPORTS_PER_SOL: f64 = 1e9;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SurchargeError {
    #[error("Cannot estimate referral surcharge for gas payer. Please top up SOL or try a larger trade.")]
    UnknownPrices,
    #[error("Trade is too small to cover integrator gas payer reimbursement. Add SOL or increase trade size.")]
    TradeTooSmall,
}

fn is_positive(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

/// The part of the trade, in hundredths of a percent and rounded up, that covers the deficit.
fn extra_bps(trade_usd: f64, deficit_usd: f64) -> Option<f64> {
    let known = is_positive(trade_usd) && is_positive(deficit_usd);
    known.then(|| (deficit_usd / trade_usd * 10_000.0).ceil())
}

fn total(base_bps: u16, extra: f64) -> u16 {
    // Clamped to 50..=255 first, so the cast is exact.
    (f64::from(base_bps) + extra).clamp(f64::from(LOWEST_FEE_BPS), f64::from(MAX_FEE_BPS)) as u16
}

/// The fee that covers `deficit_usd`, or why no allowed fee does.
pub fn referral_fee_bps(
    base_bps: u16,
    trade_usd: f64,
    deficit_usd: f64,
    max_extra_bps: u16,
) -> Result<u16, SurchargeError> {
    let extra = extra_bps(trade_usd, deficit_usd).ok_or(SurchargeError::UnknownPrices)?;
    if extra > f64::from(max_extra_bps) {
        return Err(SurchargeError::TradeTooSmall);
    }
    Ok(total(base_bps, extra))
}

/// A swap that the operator pays for.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SponsoredTrade {
    /// In base units of the token.
    pub amount: u64,
    pub decimals: u8,
    pub price_usd: f64,
    /// What the operator pays for the user.
    pub deficit_lamports: u64,
    pub sol_price_usd: f64,
}

impl SponsoredTrade {
    /// The fee for this trade: as much of the deficit as the highest allowed fee covers. The
    /// base fee when a price is unknown.
    pub fn fee_bps(&self, base_bps: u16) -> u16 {
        let trade_usd = self.amount as f64 / 10f64.powi(i32::from(self.decimals)) * self.price_usd;
        let deficit_usd = self.deficit_lamports as f64 / LAMPORTS_PER_SOL * self.sol_price_usd;
        total(base_bps, extra_bps(trade_usd, deficit_usd).unwrap_or(0.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fee_covers_the_deficit() {
        assert_eq!(MAX_EXTRA_FEE_BPS, 155);
        assert_eq!(referral_fee_bps(100, 100.0, 0.5, 155), Ok(150));
        assert_eq!(referral_fee_bps(100, 100.0, 0.501, 155), Ok(151), "rounded up");
        assert_eq!(referral_fee_bps(100, 100.0, 1.55, 155), Ok(255));
        assert_eq!(referral_fee_bps(100, 100.0, 1.56, 155), Err(SurchargeError::TradeTooSmall));
        assert_eq!(referral_fee_bps(200, 100.0, 1.0, 155), Ok(255), "never above the limit of Jupiter");
        assert_eq!(referral_fee_bps(0, 100.0, 0.01, 155), Ok(50));
        for (trade, deficit) in [(0.0, 1.0), (1.0, 0.0), (f64::NAN, 1.0), (1.0, f64::INFINITY), (-1.0, 1.0)] {
            assert_eq!(referral_fee_bps(100, trade, deficit, 155), Err(SurchargeError::UnknownPrices));
        }
    }

    #[test]
    fn a_sponsored_trade_pays_what_the_limit_allows() {
        let trade = SponsoredTrade {
            amount: 50_000_000,
            decimals: 6,
            price_usd: 2.0,
            deficit_lamports: 5_000_000,
            sol_price_usd: 100.0,
        };
        // 0.5 USD of 100 USD.
        assert_eq!(trade.fee_bps(100), 150);
        assert_eq!(SponsoredTrade { amount: 1, ..trade }.fee_bps(100), 255);
        assert_eq!(SponsoredTrade { sol_price_usd: 0.0, ..trade }.fee_bps(100), 100);
        assert_eq!(SponsoredTrade { price_usd: f64::NAN, ..trade }.fee_bps(20), 50);
        assert_eq!(SponsoredTrade { price_usd: f64::NAN, ..trade }.fee_bps(300), 255);
    }
}
