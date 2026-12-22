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
    let own = Terms { fee_bps: BASE_FEE_BPS, payer: *taker, all_routers: true };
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
    // The operator gives its signature only to Jupiter itself.
    Ok(Terms { fee_bps: trade.fee_bps(BASE_FEE_BPS), payer: operator, all_routers: false })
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::swaps::testing::Market;
    use crate::wallet::WalletError;

    async fn terms_of(market: &Market, from: &str, to: &str, amount: u64) -> Result<Terms, SwapError> {
        let app = &market.test.app;
        let (from, to) = (app.tokens.find(from).await.unwrap(), app.tokens.find(to).await.unwrap());
        app.wallet.forget(&market.owner());
        terms(app, &market.owner(), &from, &to, amount).await
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_pays_only_for_swaps_to_sol_without_sol() {
        let market = Market::open();
        let own = Terms { fee_bps: 100, payer: market.owner(), all_routers: true };
        let sponsored = |fee_bps: u16| Terms { fee_bps, payer: market.operator, all_routers: false };
        assert_eq!(terms_of(&market, "USDC", "SOL", 5_000_000).await, Ok(own));
        market.fund(10_000_000);
        assert_eq!(terms_of(&market, "USDC", "SOL", 5_000_000).await, Ok(own));
        market.fund(9_999_999);
        assert_eq!(terms_of(&market, "USDC", "SOL", 5_000_000).await, Ok(sponsored(255)));
        // 0.01 SOL is $1.50 here, which is 1% of $150.
        assert_eq!(terms_of(&market, "USDC", "SOL", 150_000_000).await, Ok(sponsored(200)));
        assert_eq!(terms_of(&market, "TIMBA", "SOL", 150_000_000_000).await, Ok(sponsored(150)));
        for output in ["WSOL", "TIMBA"] {
            assert_eq!(terms_of(&market, "USDC", output, 5_000_000).await, Ok(own), "{output}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_larger_limit_counts() {
        let market = Market::open_with(|config| config.limits.sol_max_buffer = 20_000_000);
        for (lamports, payer) in [(20_000_000, market.owner()), (19_999_999, market.operator)] {
            market.fund(lamports);
            assert_eq!(terms_of(&market, "USDC", "SOL", 5_000_000).await.unwrap().payer, payer);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn without_prices_the_fee_is_the_usual_one() {
        let market = Market::open();
        market.fund(0);
        market.test.http.json("/price/v3", 200, serde_json::json!({}));
        assert_eq!(terms_of(&market, "USDC", "SOL", 5_000_000).await.unwrap().fee_bps, 100);
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_keeps_a_reserve() {
        let market = Market::open();
        let app = &market.test.app;
        // 0.01 SOL, the rent of two token accounts, 0.002 SOL for priority, the cost and its margin.
        let reserve = 10_000_000 + 2 * 2_039_280 + 2_000_000;
        for (cost, needed) in [
            (0, reserve),
            (1, reserve + 1 + 400_000),
            (1_600_000, reserve + 1_600_000 + 400_000),
            (4_000_000, reserve + 5_000_000),
        ] {
            market.test.chain.fund(&market.operator, needed);
            assert_eq!(check_operator(app, cost).await, Ok(()), "{cost}");
            market.test.chain.fund(&market.operator, needed - 1);
            let error = check_operator(app, cost).await.unwrap_err();
            let reason = format!("the operator has {} lamports and needs {needed} to sponsor a swap", needed - 1);
            assert_eq!(error, SwapError::problem(PaymentProblem::NotEnoughSolForFees, reason));
        }
        market.fund(0);
        market.test.chain.fund(&market.operator, reserve - 1);
        assert!(terms_of(&market, "USDC", "SOL", 5_000_000).await.is_err());

        let market = Market::open_with(|config| config.limits.swap_min_lamports = 500_000);
        let reserve = 500_000 + 2 * 2_039_280 + 200_000;
        for (lamports, works) in [(reserve, true), (reserve - 1, false)] {
            market.test.chain.fund(&market.operator, lamports);
            assert_eq!(check_operator(&market.test.app, 0).await.is_ok(), works);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_missing_operator_or_answer_is_an_error() {
        let test = crate::testing::test_app();
        let error = check_operator(&test.app, 0).await.unwrap_err();
        assert!(matches!(error, SwapError::Wallet(WalletError::OperatorKey(_))), "{error}");
        let market = Market::open();
        market.test.chain.rpc.on(|_, method, _| {
            let answer = || Err(timba_runtime::solana::rpc::RpcError::json_rpc(-32_005, "Node is behind"));
            (method == "getMinimumBalanceForRentExemption").then(answer)
        });
        assert!(check_operator(&market.test.app, 0).await.is_err());
    }

    #[test]
    fn only_the_extra_fee_pays_back() {
        assert_eq!(recovered(255, 100_000_000), 1_550_000);
        assert_eq!(recovered(101, 9_999), 0);
        assert_eq!(recovered(101, 10_000), 1);
        assert_eq!((recovered(100, u64::MAX), recovered(50, u64::MAX)), (0, 0));
        assert_eq!(recovered(255, u64::MAX), 285_924_533_142_498_050);
    }
}
