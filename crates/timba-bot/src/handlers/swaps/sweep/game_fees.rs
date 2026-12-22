//! The fees of games. Contract 0.2.0 keeps them until the operator collects them.

use timba_protocol::Address;
use timba_runtime::info;

use super::{landed, landed_at, usd, LEAST_USD};
use crate::app::App;
use crate::store::history::{FinanceCategory, FinanceEvent, FinanceKind, FinanceSource};
use crate::wallet::Payment;

/// Moves the fees of the games with one token to the operator when they are worth it.
pub(super) async fn collect(app: &App, mint: &Address) -> anyhow::Result<()> {
    let program = &app.games.program;
    let fees = program.game_token(mint).await?.map_or(0, |token| token.fee_amount);
    if fees == 0 {
        return Ok(());
    }
    let usd = usd(app, mint, fees, app.wallet.token_facts(mint).await?.decimals).await;
    if usd < LEAST_USD {
        info!("Not collecting the fees of the games with {mint}, worth ${usd:.2}");
        return Ok(());
    }
    info!("Collecting the fees of the games with {mint}, worth ${usd:.2}");
    let (payer, operator) = (app.wallet.operator()?, app.wallet.oracle_operator()?);
    let seat = app.wallet.token_seat(&operator.address(), mint, &payer.address()).await?;
    let withdraw = program.withdraw_fee(mint, &operator.address(), &seat.address);
    let payment = Payment::new("Withdraw game fees", &payer, seat.create.into_iter().chain([withdraw]).collect());
    let payment = if operator.address() == payer.address() { payment } else { payment.cosigned_by(&operator) };
    let signature = app.wallet.pay(&payment).await?;

    let landed = landed(app, &signature).await?;
    // A game can end between the read and the payment.
    let got = landed.token_change(&seat.address).and_then(|change| u64::try_from(change).ok());
    let event = FinanceEvent {
        event_id: format!("program:{signature}:claim:{mint}"),
        source: FinanceSource::Sweeper,
        category: FinanceCategory::GameFee,
        kind: FinanceKind::Claimed,
        signature,
        account: None,
        mint: mint.to_base58(),
        amount_raw: got.unwrap_or(fees),
        network_fee_lamports: landed.fee,
        timestamp: landed_at(&landed),
        slot: Some(landed.slot),
    };
    Ok(app.stores.history.record_event(&event)?)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Duration;

    use parity::cast::{address_of, made_up_key};
    use serde_json::json;
    use timba_protocol::contracts::{find_game_token_pda, find_game_vault_pda, GameTokenAccount, PROGRAM_ID};
    use timba_runtime::solana::Keypair;

    use super::*;
    use crate::games::testing::{table, Chain, Fate, Table, ONE, SOL, TIMBA};
    use crate::handlers::wallet::testing::price;
    use crate::wallet::testing::{in_child, write_secret};

    /// $5 at the price of the tests.
    const ENOUGH: u64 = 2_500 * ONE;

    /// The contract holds these fees of games with TIMBA.
    fn earn(chain: &mut Chain, fees: u64) {
        let account = chain.ledger.accounts.get_mut(&find_game_token_pda(&TIMBA, &PROGRAM_ID)).unwrap();
        let mut token = GameTokenAccount::decode(&account.data).unwrap();
        token.fee_amount = fees;
        account.data = token.encode();
        chain.ledger.put_tokens(&find_game_vault_pda(&TIMBA, &PROGRAM_ID), &TIMBA, fees).unwrap();
    }

    fn table_with_fees(fees: u64) -> Table {
        let table = table();
        price(&table.test, &[(TIMBA, 0.002)]);
        earn(&mut table.chain(), fees);
        table
    }

    fn events(table: &Table) -> Vec<FinanceEvent> {
        table.test.app.stores.history.events(0, i64::MAX).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn fees_that_are_worth_it_go_to_the_operator() {
        let table = table_with_fees(ENOUGH);
        let app = &table.test.app;
        let operator = table.chain().settings.operator;
        collect(app, &TIMBA).await.unwrap();
        assert_eq!(table.tokens(&operator, &TIMBA), ENOUGH);
        let [payment] = &table.payments()[..] else { panic!("one payment") };
        let [event] = &events(&table)[..] else { panic!("one event") };
        let landed = app.wallet.rpc().get_transaction(&payment.id()).await.unwrap().unwrap();
        let expected = FinanceEvent {
            event_id: format!("program:{}:claim:{TIMBA}", payment.id()),
            source: FinanceSource::Sweeper,
            category: FinanceCategory::GameFee,
            kind: FinanceKind::Claimed,
            signature: payment.id(),
            account: None,
            mint: TIMBA.to_base58(),
            amount_raw: ENOUGH,
            network_fee_lamports: Some(landed.fee.unwrap()),
            timestamp: landed.block_time.unwrap() * 1_000,
            slot: Some(landed.slot),
        };
        assert_eq!(*event, expected);

        // Nothing is left for the next run.
        collect(app, &TIMBA).await.unwrap();
        assert_eq!((table.payments().len(), events(&table).len()), (1, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn small_fees_wait() {
        let table = table_with_fees(ENOUGH - 1);
        collect(&table.test.app, &TIMBA).await.unwrap();
        // A mint that the contract does not know has no fees.
        collect(&table.test.app, &Address([5; 32])).await.unwrap();
        assert!(table.payments().is_empty());
        // Without a price, nobody knows whether they are worth it.
        let table = table_with_fees(100 * ENOUGH);
        price(&table.test, &[]);
        collect(&table.test.app, &TIMBA).await.unwrap();
        assert!(table.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_history_has_what_the_transaction_moved() {
        let table = table_with_fees(ENOUGH);
        table.chain().fates.push_back(Fate::Late(Duration::from_secs(5)));
        let more_games_end = async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            earn(&mut table.chain(), 3 * ENOUGH);
        };
        let (collected, ()) = tokio::join!(collect(&table.test.app, &TIMBA), more_games_end);
        collected.unwrap();
        assert_eq!(events(&table)[0].amount_raw, 3 * ENOUGH);
    }

    #[tokio::test(start_paused = true)]
    async fn without_balances_the_history_has_the_fees_from_before() {
        let table = table_with_fees(ENOUGH);
        table.test.chain.rpc.on(|_, method, _| {
            let blind = json!({ "slot": 9, "blockTime": 1, "meta": { "err": null, "fee": 5_000 } });
            (method == "getTransaction").then(|| Ok(blind))
        });
        collect(&table.test.app, &TIMBA).await.unwrap();
        let event = events(&table).remove(0);
        assert_eq!((event.amount_raw, event.timestamp, event.slot), (ENOUGH, 1_000, Some(9)));
    }

    /// The operator of the bot pays, and the key of the oracle signs too.
    #[test]
    fn another_oracle_key_signs_too() {
        let dir = tempfile::tempdir().unwrap();
        let test = "handlers::swaps::sweep::game_fees::tests::another_oracle_key_signs_too";
        if in_child(test, dir.path(), &[("ORACLE_OPERATOR_KEYPAIR_PATH", "oracle")]) {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build();
            runtime.unwrap().block_on(collect_with_two_keys());
        }
    }

    async fn collect_with_two_keys() {
        let (payer, oracle) = (made_up_key("operator"), made_up_key("oracle"));
        write_secret(Path::new("oracle"), &json!(oracle.to_keypair_bytes().to_vec()).to_string());
        let table = table_with_fees(ENOUGH);
        table.test.app.wallet.set_operator(Keypair::from_bytes(&payer.to_keypair_bytes()).unwrap());
        table.chain().ledger.put_wallet(address_of(&payer), SOL);
        collect(&table.test.app, &TIMBA).await.unwrap();
        assert_eq!(table.tokens(&address_of(&oracle), &TIMBA), ENOUGH);
        assert_eq!(table.sol(&address_of(&oracle)), 10 * SOL);
        assert!(table.sol(&address_of(&payer)) < SOL);
    }
}
