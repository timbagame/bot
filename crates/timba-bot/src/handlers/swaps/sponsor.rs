//! Swaps to SOL for users without SOL. The operator pays the network, and a higher fee of the
//! swap pays it back.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::solana::token::TOKEN_ACCOUNT_BYTES;

use super::jupiter::Terms;
use super::problem::SwapError;
use crate::app::App;
use crate::tokens::Token;
use crate::wallet::surcharge::{SponsoredTrade, BASE_FEE_BPS};
use crate::wallet::PaymentProblem;

/// Kept for priority fees that rise between the quote and the swap.
const MIN_PRIORITY_RESERVE: u64 = 200_000;
/// Added to the cost that Jupiter names, or a quarter of the cost when that is more.
const MIN_COST_MARGIN: u64 = 400_000;

/// The fee of a user's swap, and who pays the network: the user, or the operator when a user
/// with too little SOL swaps to SOL.
pub(super) async fn terms(
    app: &App,
    taker: &Address,
    from: &Token,
    to: &Token,
    amount: u64,
) -> Result<Terms, SwapError> {
    let own = Terms { fee_bps: BASE_FEE_BPS, payer: *taker };
    let limits = &app.config.limits;
    if !to.native || app.wallet.sol_balance(taker).await? >= limits.sol_max_buffer.max(limits.swap_min_lamports) {
        return Ok(own);
    }
    let operator = app.wallet.operator()?.address();
    check_operator(app, 0).await?;
    let (sol, token) = tokio::join!(app.prices.quote(&WRAPPED_SOL_MINT), app.prices.quote(&from.mint));
    let price = |quote: Option<crate::prices::Quote>| quote.map_or(0.0, |quote| quote.usd);
    let trade = SponsoredTrade {
        amount,
        decimals: from.decimals,
        price_usd: price(token),
        deficit_lamports: limits.swap_min_lamports,
        sol_price_usd: price(sol),
    };
    Ok(Terms { fee_bps: trade.fee_bps(BASE_FEE_BPS), payer: operator })
}

/// Checks that the operator can pay `cost` lamports for a swap and keeps its reserve.
pub(super) async fn check_operator(app: &App, cost: u64) -> Result<(), SwapError> {
    let operator = app.wallet.operator()?.address();
    let rent = app.wallet.rpc().get_minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_BYTES);
    let (balance, rent) = tokio::join!(app.wallet.fresh_sol_balance(&operator), rent);
    let (balance, rent) = (balance?, rent.map_err(crate::wallet::WalletError::from)?);
    let least = app.config.limits.swap_min_lamports;
    let margin = if cost > 0 { (cost / 4).max(MIN_COST_MARGIN) } else { 0 };
    let parts = [least, rent, rent, (least / 5).max(MIN_PRIORITY_RESERVE), cost, margin];
    let needed = parts.into_iter().fold(0, u64::saturating_add);
    if balance < needed {
        let reason = format!("the operator has {balance} lamports and needs {needed} to sponsor a swap");
        return Err(SwapError::problem(PaymentProblem::NotEnoughSolForFees, reason));
    }
    Ok(())
}

/// The lamports that the operator gets back from the part of the fee above the usual one, when a
/// swap gives `lamports`.
pub(super) fn recovered(fee_bps: u16, lamports: u64) -> u64 {
    let extra = u128::from(fee_bps.saturating_sub(BASE_FEE_BPS));
    // The share is below one, so it fits.
    (u128::from(lamports) * extra / 10_000) as u64
}
