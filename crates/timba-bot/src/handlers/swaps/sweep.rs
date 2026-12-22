//! The income of the operator. It collects the fees of the games and of the swaps, and turns
//! tokens into SOL when the operator has little SOL for the network.

mod game_fees;
mod referral;

use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use indexmap::IndexSet;
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::solana::rpc::TransactionInfo;
use timba_runtime::solana::Keypair;
use timba_runtime::{error, info, time, warn};

use super::jupiter::Trade;
use super::offer::Offer;
use super::problem::SwapError;
use super::rate::Rate;
use crate::app::App;
use crate::format::amount_number;
use crate::prices::Quote;
use crate::wallet::Unwrap;

/// Fewer dollars are not worth a transaction.
const LEAST_USD: f64 = 5.0;
/// An RPC can need a moment before it knows a transaction that it confirmed.
const LOOKUPS: [Duration; 4] = [Duration::ZERO, Duration::from_secs(1), Duration::from_secs(2), Duration::from_secs(4)];

/// Collects all fees, and swaps the tokens of the operator when its SOL is worth too little.
pub async fn sweep_fees(app: Arc<App>) -> anyhow::Result<()> {
    let app = &*app;
    // From before this run, so that the check compares two independent answers.
    let last_price = app.prices.last(&WRAPPED_SOL_MINT);
    let mints = swept_mints(app).await;
    if app.config.contract_version.capabilities().game_token_account {
        for mint in app.while_running(&mints) {
            if let Err(error) = game_fees::collect(app, mint).await {
                error!("❌ The fees of the games with {mint} are not collected: {error:#}");
            }
        }
    }
    if let Err(error) = referral::claim(app).await {
        error!("❌ The fees of the swaps are not collected: {error:#}");
    }
    // Without a price to trust, the operator keeps its tokens.
    match sol_price(app, last_price).await {
        Ok(price) if needs_sol(app, &price).await? => swap_all(app, &mints, &price).await?,
        Ok(_) => {}
        Err(reason) => warn!("⚠️ The tokens of the operator are not swapped: {reason}"),
    }
    Ok(())
}

/// `sweep-to-sol`: swaps every token of the operator that is worth enough, however much SOL it has.
pub async fn sweep_everything(app: &App) -> anyhow::Result<()> {
    let last_price = app.prices.last(&WRAPPED_SOL_MINT);
    let mints = swept_mints(app).await;
    match sol_price(app, last_price).await {
        Ok(price) => swap_all(app, &mints, &price).await,
        Err(reason) => anyhow::bail!("The tokens of the operator are not swapped: {reason}"),
    }
}

/// The tokens of games. With newer contracts the oracle knows more of them.
async fn swept_mints(app: &App) -> IndexSet<Address> {
    let mut mints: IndexSet<Address> = app.tokens.for_games().into_iter().map(|(mint, _)| mint).collect();
    if app.config.contract_version.capabilities().oracle_token_policy {
        match app.games.oracle.token_policies().await {
            Ok(policies) => mints.extend(policies.iter().filter_map(|policy| policy.mint.parse::<Address>().ok())),
            Err(problem) => warn!("Only the usual tokens are swept: {problem}"),
        }
    }
    mints
}

/// What tokens are worth in dollars, or 0 when nobody knows their price.
async fn usd(app: &App, mint: &Address, units: u64, decimals: u8) -> f64 {
    amount_number(units, decimals) * app.prices.quote(mint).await.map_or(0.0, |quote| quote.usd)
}

/// Whether the SOL of the operator is worth less than the limit.
async fn needs_sol(app: &App, price: &Quote) -> anyhow::Result<bool> {
    let operator = app.wallet.operator()?.address();
    let usd = amount_number(app.wallet.fresh_sol_balance(&operator).await?, 9) * price.usd;
    let limit = app.config.fee_sweep.threshold_usd;
    info!("The SOL of the operator is worth ${usd:.2}, and the limit is ${limit}");
    Ok(usd < limit)
}

/// The price of SOL from a new answer of Jupiter that is close to the last one.
async fn sol_price(app: &App, last: Option<Quote>) -> Result<Quote, String> {
    let asked_at = tokio::time::Instant::now();
    // Without an answer, this gives a price from before.
    let new = app.prices.refresh(&[WRAPPED_SOL_MINT]).await.remove(&WRAPPED_SOL_MINT);
    let new = new.filter(|new| new.asked_at >= asked_at).ok_or("Jupiter gave no new price of SOL")?;
    let drift = last.map_or(0.0, |last| (new.usd - last.usd).abs() / last.usd);
    let most = app.config.fee_sweep.price_max_drift;
    // 0 turns this check off.
    if most > 0.0 && drift > most {
        return Err(format!("the price of SOL changed by {:.0}%", drift * 100.0));
    }
    Ok(new)
}

/// Swaps these tokens to SOL and unwraps wrapped SOL, as far as they are worth it.
async fn swap_all(app: &App, mints: &IndexSet<Address>, sol: &Quote) -> anyhow::Result<()> {
    let operator = app.wallet.operator()?;
    for mint in app.while_running(mints).filter(|mint| **mint != WRAPPED_SOL_MINT) {
        if let Err(error) = swap(app, &operator, mint, sol).await {
            error!("❌ The {mint} of the operator is not swapped: {error}");
        }
    }
    if app.shutdown.is_triggered() {
        return Ok(());
    }
    unwrap(app, &operator).await.context("The wrapped SOL of the operator is not unwrapped")
}

async fn swap(app: &App, operator: &Arc<Keypair>, mint: &Address, sol: &Quote) -> Result<(), SwapError> {
    let taker = operator.address();
    let amount = app.wallet.token_balance(&taker, mint).await?;
    if amount == 0 {
        return Ok(());
    }
    let decimals = app.wallet.token_facts(mint).await?.decimals;
    let Some(price) = app.prices.quote(mint).await else {
        info!("Not swapping {mint} of the operator without a price");
        return Ok(());
    };
    let usd = amount_number(amount, decimals) * price.usd;
    let what = format!("{} {mint} of the operator, worth ${usd:.2}", amount_number(amount, decimals));
    if usd < LEAST_USD {
        info!("Not swapping {what}");
        return Ok(());
    }
    info!("Swapping {what}");
    let trade = Trade { input: *mint, output: WRAPPED_SOL_MINT, amount, taker };
    // Nobody confirms this swap, so its price must be close to the known one.
    let offer = Rate::new(&price, decimals, sol).check(Offer::find(app, &trade, None).await?)?;
    let signed = offer.sign(app, operator, offer.least_out).await?;
    let result = offer.send(app, &signed).await;
    app.wallet.forget(&taker);
    // After an unknown result, the next run swaps only what is still there.
    result?;
    info!("✅ Swapped the fees with {}", signed.signature);
    Ok(())
}

async fn unwrap(app: &App, operator: &Arc<Keypair>) -> anyhow::Result<()> {
    let lamports = app.wallet.wrapped_sol(&operator.address()).await?;
    if lamports == 0 || usd(app, &WRAPPED_SOL_MINT, lamports, 9).await < LEAST_USD {
        return Ok(());
    }
    let everything = Unwrap { amount: None, expected_balance: None };
    let unwrapped = app.wallet.unwrap_user_sol(operator, everything).await?;
    info!("✅ Unwrapped {} SOL with {}", amount_number(unwrapped.lamports, 9), unwrapped.signature);
    Ok(())
}

/// Reads a transaction that landed, for the finance history.
async fn landed(app: &App, signature: &str) -> anyhow::Result<TransactionInfo> {
    let mut problem = None;
    for wait in LOOKUPS {
        tokio::time::sleep(wait).await;
        match app.wallet.rpc().get_transaction(signature).await {
            Ok(Some(transaction)) => return Ok(transaction),
            Ok(None) => {}
            Err(error) => problem = Some(error),
        }
    }
    let reason = problem.map_or_else(|| "no node knows it".to_string(), |error| error.to_string());
    anyhow::bail!("The transaction {signature} is not in the finance history: {reason}")
}

/// When a transaction landed, in milliseconds.
fn landed_at(transaction: &TransactionInfo) -> i64 {
    transaction.block_time.map_or_else(time::now_ms, |seconds| seconds.saturating_mul(1_000))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_protocol::address::TOKEN_PROGRAM_ID;
    use timba_protocol::contracts::{find_game_token_pda, ContractVersion, PROGRAM_ID};
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{account_of, Market, RENT};
    use super::*;
    use crate::games::testing::table_with;
    use crate::handlers::wallet::testing::{price, SOL, TIMBA};
    use crate::testing::test_app;
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::{message, refusal, status};

    /// Worth $15 at the price of the tests, which is the limit.
    const LIMIT: u64 = SOL / 10;
    const FIVE_DOLLARS: (Address, u64) = (USDC_MINT, 5_000_000);

    /// The tokens that the bot asked Jupiter to swap.
    fn swapped(market: &Market) -> Vec<&'static str> {
        let name = |url: &str| if url.contains(&USDC_MINT.to_base58()) { "USDC" } else { "TIMBA" };
        market.requests("/order?").iter().map(|request| name(&request.url)).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn little_sol_makes_the_bot_swap_what_is_worth_it() {
        let market = Market::open();
        market.stock_operator(LIMIT - 1, &[FIVE_DOLLARS, (TIMBA, 2_499_999_999)]);
        // $6 of wrapped SOL.
        market.wrap_for(&market.operator, SOL / 25);
        sweep_fees(market.test.app.clone()).await.unwrap();

        assert_eq!(swapped(&market), ["USDC"]);
        let url = &market.requests("/order?")[0].url;
        assert!(url.contains("&amount=5000000&") && url.contains(&format!("taker={}", market.operator)), "{url}");
        assert!(!url.contains("referral") && !url.contains("payer="), "the bot pays itself no fee: {url}");
        assert_eq!(market.executions(), 1);
        let [unwrap] = &market.test.chain.payments()[..] else { panic!("only the wrapped SOL is unwrapped") };
        assert_eq!(message(unwrap).static_keys[0], market.operator);
        assert!(market.test.app.stores.history.swaps(&market.operator.to_base58()).unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_operator_with_almost_no_sol_sends_its_own_transaction() {
        let market = Market::open();
        market.stock_operator(9_999_999, &[FIVE_DOLLARS]);
        let operator = market.operator;
        market.offer_build(operator, operator, (33_333_333, 33_000_000));
        sweep_fees(market.test.app.clone()).await.unwrap();

        assert_eq!((swapped(&market), market.executions()), (vec!["USDC"], 0));
        let url = &market.requests("/build?")[0].url;
        assert!(url.contains(&format!("&amount=5000000&taker={operator}&")), "{url}");
        assert!(!url.contains("payer=") && !url.contains("Fee"), "the bot pays itself no fee: {url}");
        let [payment] = &market.test.chain.payments()[..] else { panic!("one swap") };
        let sent = message(payment);
        assert_eq!((sent.static_keys[0], sent.instructions(&[]).unwrap().len()), (operator, 6));
    }

    #[tokio::test(start_paused = true)]
    async fn enough_sol_leaves_the_tokens_alone() {
        let market = Market::open();
        market.stock_operator(LIMIT, &[FIVE_DOLLARS]);
        market.wrap_for(&market.operator, SOL);
        sweep_fees(market.test.app.clone()).await.unwrap();
        assert_eq!((swapped(&market).len(), market.test.chain.payments().len()), (0, 0));

        // The command does not look at the SOL.
        sweep_everything(&market.test.app).await.unwrap();
        assert_eq!((swapped(&market), market.executions()), (vec!["USDC"], 1));
        assert_eq!(market.test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn little_wrapped_sol_stays_wrapped() {
        let market = Market::open();
        market.wrap_for(&market.operator, SOL / 30 - 1);
        sweep_everything(&market.test.app).await.unwrap();
        assert!(market.test.chain.payments().is_empty());
        market.wrap_for(&market.operator, SOL / 25);
        sweep_everything(&market.test.app).await.unwrap();
        assert_eq!(market.test.chain.payments().len(), 1);

        // $5 is enough.
        let market = Market::open();
        price(&market.test, &[(WRAPPED_SOL_MINT, 100.0)]);
        market.wrap_for(&market.operator, SOL / 20);
        sweep_everything(&market.test.app).await.unwrap();
        assert_eq!(market.test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_price_that_jumped_stops_the_swaps_of_one_run() {
        let market = Market::open();
        let app = &market.test.app;
        market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS]);
        let sol = |usd: f64| price(&market.test, &[(WRAPPED_SOL_MINT, usd), (USDC_MINT, 1.0)]);
        app.prices.quote(&WRAPPED_SOL_MINT).await.unwrap();

        // Up from $150 by more than 20%, and then down by more than 20%.
        for usd in [180.1, 144.0] {
            sol(usd);
            sweep_fees(app.clone()).await.unwrap();
            assert_eq!(market.executions(), 0, "${usd}");
        }
        // The next run compares with the price of the last one.
        sweep_fees(app.clone()).await.unwrap();
        assert_eq!(market.executions(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_check_of_the_price_has_a_limit_and_can_be_off() {
        for (most, usd, swaps) in [(0.2, 180.0, 1), (0.2, 180.1, 0), (0.0, 900.0, 1), (-1.0, 900.0, 1)] {
            let market = Market::open_with(|config| config.fee_sweep.price_max_drift = most);
            market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS]);
            market.test.app.prices.quote(&WRAPPED_SOL_MINT).await.unwrap();
            price(&market.test, &[(WRAPPED_SOL_MINT, usd), (USDC_MINT, 1.0)]);
            sweep_fees(market.test.app.clone()).await.unwrap();
            assert_eq!(market.executions(), swaps, "{most} {usd}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn without_a_new_price_of_sol_nothing_is_swapped() {
        let market = Market::open();
        market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS]);
        let app = &market.test.app;
        app.prices.quote(&WRAPPED_SOL_MINT).await.unwrap();
        tokio::time::advance(Duration::from_millis(1)).await;
        market.test.http.json(&format!("/price/v3?ids={WRAPPED_SOL_MINT}"), 503, json!({}));
        assert!(app.prices.quote(&WRAPPED_SOL_MINT).await.is_some(), "the last price is still current");
        sweep_fees(app.clone()).await.unwrap();
        assert_eq!(market.executions(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn the_command_needs_the_same_price_of_sol() {
        let market = Market::open();
        let app = &market.test.app;
        market.stock_operator(SOL, &[FIVE_DOLLARS]);
        market.wrap_for(&market.operator, SOL);
        app.prices.quote(&WRAPPED_SOL_MINT).await.unwrap();
        price(&market.test, &[(WRAPPED_SOL_MINT, 180.1), (USDC_MINT, 1.0)]);
        let error = sweep_everything(app).await.unwrap_err().to_string();
        assert_eq!(error, "The tokens of the operator are not swapped: the price of SOL changed by 20%");
        market.test.http.json(&format!("/price/v3?ids={WRAPPED_SOL_MINT}"), 503, json!({}));
        tokio::time::advance(Duration::from_millis(1)).await;
        let error = sweep_everything(app).await.unwrap_err().to_string();
        assert_eq!(error, "The tokens of the operator are not swapped: Jupiter gave no new price of SOL");
        assert_eq!((swapped(&market).len(), market.test.chain.payments().len()), (0, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn tokens_are_swapped_only_close_to_their_price() {
        // 5 USDC are worth 1/30 SOL. The network costs 5,100 lamports, and accounts of others more.
        for (least_out, opens, swaps) in
            [(30_005_099, 0, 0), (30_005_100, 0, 1), (31_000_000, 994_901, 0), (31_000_000, 994_900, 1)]
        {
            let market = Market::open();
            market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS]);
            (market.jupiter().amount_out, market.jupiter().least_out) = (33_000_000, least_out);
            (market.jupiter().gives, market.jupiter().opens) = (Some(least_out), opens);
            sweep_fees(market.test.app.clone()).await.unwrap();
            assert_eq!((swapped(&market), market.executions()), (vec!["USDC"], swaps));
        }
        // Nobody knows what this token is worth.
        let market = Market::open();
        market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS]);
        price(&market.test, &[(WRAPPED_SOL_MINT, 150.0)]);
        sweep_everything(&market.test.app).await.unwrap();
        assert!(swapped(&market).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_that_fails_does_not_stop_the_others() {
        let market = Market::open();
        // Jupiter refuses the order for TIMBA, which comes first.
        market.stock_operator(2 * SOL, &[FIVE_DOLLARS, (TIMBA, 10_000_000_000)]);
        market.test.http.json(&format!("inputMint={TIMBA}"), 400, json!({ "error": "Failed to get quotes" }));
        sweep_everything(&market.test.app).await.unwrap();
        assert_eq!((swapped(&market), market.executions()), (vec!["TIMBA", "USDC"], 1));

        // After a swap that fails on the chain, the same run still unwraps.
        market.jupiter().execution = (200, Some(status("confirmed", json!("AccountInUse"))));
        market.wrap_for(&market.operator, SOL);
        sweep_everything(&market.test.app).await.unwrap();
        let last = message(market.test.chain.payments().last().unwrap());
        assert_eq!((market.executions(), last.static_keys.contains(&TOKEN_PROGRAM_ID)), (2, true));
    }

    #[tokio::test(start_paused = true)]
    async fn wrapped_sol_that_cannot_be_unwrapped_is_an_error() {
        let market = Market::open();
        market.wrap_for(&market.operator, SOL);
        market
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "sendTransaction").then(|| Err(refusal(json!("AccountInUse"), &[]))));
        let error = sweep_everything(&market.test.app).await.unwrap_err();
        assert_eq!(error.to_string(), "The wrapped SOL of the operator is not unwrapped");
        let account = account_of(&market.operator, &WRAPPED_SOL_MINT);
        market.test.chain.set_account(&account, &market.operator, RENT, &[]);
        sweep_everything(&market.test.app).await.unwrap_err();
    }

    #[tokio::test(start_paused = true)]
    async fn the_oracle_names_more_tokens_for_newer_contracts() {
        let other = Address([5; 32]);
        for (version, more) in [(ContractVersion::V0_2_0, 0), (ContractVersion::V0_3_0, 1)] {
            let table = table_with(version, |_| ());
            table.chain().policies.push((other, false, 1));
            let app = &table.test.app;
            let mints = swept_mints(app).await;
            assert_eq!((mints.len(), mints.contains(&other)), (app.tokens.for_games().len() + more, more == 1));
        }
        let table = table_with(ContractVersion::V0_3_0, |_| ());
        table.test.http.json("/token-policies", 503, json!({}));
        assert_eq!(swept_mints(&table.test.app).await.len(), table.test.app.tokens.for_games().len());
    }

    #[tokio::test(start_paused = true)]
    async fn only_contracts_with_fee_accounts_are_asked_for_fees() {
        for (version, asked) in [(ContractVersion::V0_2_0, true), (ContractVersion::V0_3_0, false)] {
            let table = table_with(version, |_| ());
            sweep_fees(table.test.app.clone()).await.unwrap();
            let account = json!(find_game_token_pda(&TIMBA, &PROGRAM_ID).to_base58());
            let calls = table.test.chain.rpc.calls_for("getAccountInfo");
            assert_eq!(calls.iter().any(|(_, params)| params[0] == account), asked);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_stop_no_fees_are_collected() {
        let table = table_with(ContractVersion::V0_2_0, |_| ());
        table.test.app.shutdown.trigger();
        sweep_fees(table.test.app.clone()).await.unwrap();
        let account = json!(find_game_token_pda(&TIMBA, &PROGRAM_ID).to_base58());
        let calls = table.test.chain.rpc.calls_for("getAccountInfo");
        assert!(!calls.iter().any(|(_, params)| params[0] == account));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_ends_the_swaps_after_the_current_one() {
        let market = Market::open();
        market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS, (TIMBA, 100_000_000_000)]);
        market.wrap_for(&market.operator, SOL);
        let shutdown = market.test.app.shutdown.clone();
        market.test.http.on(move |request| {
            if request.url.contains("/order?") {
                shutdown.trigger();
            }
            None
        });
        sweep_fees(market.test.app.clone()).await.unwrap();
        assert_eq!(swapped(&market).len(), 1);
        assert!(market.test.chain.payments().is_empty(), "the wrapped SOL waits for the next run");
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_collection_does_not_stop_the_swaps() {
        let market = Market::open();
        market.stock_operator(LIMIT / 10, &[FIVE_DOLLARS]);
        let fees = json!(find_game_token_pda(&TIMBA, &PROGRAM_ID).to_base58());
        market.test.chain.rpc.on(move |_, method, params| {
            let is_about_fees = method == "getTokenAccountsByOwner" || params[0] == fees;
            is_about_fees.then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
        sweep_fees(market.test.app.clone()).await.unwrap();
        assert_eq!(market.executions(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_transaction_can_take_seconds_to_be_readable() {
        let test = test_app();
        let ask = || landed(&test.app, "signature");
        let started = tokio::time::Instant::now();
        let error = ask().await.unwrap_err().to_string();
        assert_eq!(error, "The transaction signature is not in the finance history: no node knows it");
        assert_eq!(started.elapsed(), Duration::from_secs(7));

        test.chain.set_status_after(Duration::from_secs(7), "signature", json!({ "confirmationStatus": "confirmed" }));
        assert_eq!(ask().await.unwrap().fee, Some(5_000));
        test.chain.rpc.on(|_, method, _| {
            (method == "getTransaction").then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
        assert!(ask().await.unwrap_err().to_string().contains("Node is behind"));
    }

    #[test]
    fn the_time_of_a_transaction_is_the_one_of_its_block() {
        let at = |time: Value| landed_at(&TransactionInfo::from_value(json!({ "blockTime": time })).unwrap());
        assert_eq!(at(json!(1_790_000_000)), 1_790_000_000_000);
        assert!((time::now_ms() - at(Value::Null)).abs() < 60_000);
    }
}
