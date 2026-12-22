//! `/withdraw <address> <amount> [token]`.

use timba_protocol::Address;
use timba_runtime::env::js_trim;

use super::command::{self, amount, check_funds, refuse, transfer};
use super::pay::{self, Order, Receipt, Transfer};
use crate::format;
use crate::telegram::{Ctx, Outgoing};

const USAGE: &str = "Usage: /withdraw &lt;address&gt; &lt;amount&gt; [TOKEN|USD] (or use $ for USD, e.g. /withdraw &lt;address&gt; $10 WBTC)";
const BAD_ADDRESS: &str = "Invalid wallet address. Please provide a valid Solana address.";
const ONLY_SOL: &str = "Use a numeric amount when withdrawing SPL tokens. `all` is only supported for SOL.";
const NO_SOL: &str = "Your wallet has no SOL available to withdraw.";

pub(super) async fn command(ctx: &Ctx) -> anyhow::Result<()> {
    let owner = ctx.require_user()?;
    let Some(action) = pay::command_action(ctx)? else { return Ok(()) };
    let words = ctx.words();
    let [_, address, typed, ..] = words.as_slice() else { return refuse(ctx, USAGE).await };
    let Ok(to) = Address::parse(address) else { return refuse(ctx, BAD_ADDRESS).await };

    let wants_all = ["all", "max"].iter().any(|all| js_trim(typed).eq_ignore_ascii_case(all));
    let (transfer, description, receipt): (Transfer, String, Receipt) = if wants_all {
        let token = words.get(3).map_or("", |token| js_trim(token));
        if !token.is_empty() && !token.eq_ignore_ascii_case("SOL") {
            return refuse(ctx, ONLY_SOL).await;
        }
        let wallet = &ctx.app.wallet;
        if wallet.fresh_sol_balance(&wallet.address(owner)?).await? == 0 {
            return refuse(ctx, NO_SOL).await;
        }
        let receipt = |lamports, link: &str| {
            format!("✅ <b>Withdrawal sent</b>\n\n{} SOL is on its way.\n\n{link}", format::amount(lamports, 9))
        };
        (Transfer::AllSol { to }, "SOL withdrawal".into(), Box::new(receipt))
    } else {
        let Some(amount) = amount(ctx, &words, 2).await? else { return Ok(()) };
        let Some(warnings) = check_funds(ctx, owner, &amount).await? else { return Ok(()) };
        let description = format!("Withdrawal of {}", amount.text());
        let done = format!("✅ {} sent{warnings}", format::escape_html(&description));
        (transfer(to, &amount), description, Box::new(move |_, link| format!("{done}\n\n{link}")))
    };
    let waiting = Outgoing::text(format!("⏳ {description}…"));
    command::pay(ctx, Order { action, owner, transfer, waiting, in_menu: false, receipt, tip: None }).await
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;
    use timba_runtime::solana::rpc::RpcError;
    use tokio::time::timeout;

    use super::super::testing::{fund, fund_extended, unnamed, usual, SOL, TIMBA};
    use super::*;
    use crate::telegram::{poll, LINE_LIMIT};
    use crate::testing::{test_app, TestApp};
    use crate::wallet::testing::message;

    /// The texts that `/withdraw` sends, and then the result.
    async fn texts(test: &TestApp, words: &str) -> Vec<String> {
        let before = test.tg.methods().len();
        command(&test.message(&format!("/withdraw {words}"), true)).await.unwrap();
        let calls = ["sendMessage", "editMessageText"].map(|method| test.tg.calls(method));
        let new = test.tg.methods().len() - before;
        let texts: Vec<String> = calls.concat().iter().map(|call| call["text"].as_str().unwrap().into()).collect();
        assert!(new <= 2);
        texts[texts.len() - new..].to_vec()
    }

    #[tokio::test(start_paused = true)]
    async fn sol_goes_to_an_address() {
        let test = test_app();
        usual(&test);
        let to = unnamed(9);
        let texts = texts(&test, &format!("{to} 0.5 SOL")).await;
        assert_eq!(texts[0], "⏳ Withdrawal of 0.5 SOL…");
        let done = format!("✅ Withdrawal of 0.5 SOL sent\n\n<a href=\"{}", "https://solscan.io/tx/");
        assert!(texts[1].starts_with(&done), "{}", texts[1]);
        let paid = message(&test.chain.payments()[0]);
        assert!(paid.static_keys.contains(&to));
        let claim = test.app.stores.payments.get("command:-100:5").unwrap().unwrap();
        assert!(claim.finished);
    }

    #[tokio::test(start_paused = true)]
    async fn a_paid_command_that_comes_again_changes_nothing() {
        for words in ["1 SOL", "all"] {
            let test = test_app();
            fund(&test, 2 * SOL, &[]);
            let words = format!("{} {words}", unnamed(9));
            assert_eq!(texts(&test, &words).await.len(), 2);
            fund(&test, 0, &[]);
            assert_eq!(texts(&test, &words).await, Vec::<String>::new());
            assert_eq!(test.chain.payments().len(), 1);
        }
    }

    /// How often the user read that the bot skipped something.
    fn skipped(test: &TestApp) -> usize {
        let sent = test.tg.calls("sendMessage");
        sent.iter().filter(|call| call["text"].as_str().unwrap().contains("so it skipped this")).count()
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_that_waited_too_long_pays_nothing() {
        for (wait, payments) in [(LINE_LIMIT / 2, 3), (LINE_LIMIT + Duration::from_secs(1), 0)] {
            let test = test_app();
            fund(&test, 9 * SOL, &[]);
            let update = |id: i64| {
                let text = format!("/withdraw {} 1 SOL", unnamed(9));
                json!({ "update_id": id, "message": crate::testing::message(id, &text, false) })
            };
            test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": [update(5), update(6), update(7)] })));
            test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": [] })));
            test.tg.hang("getUpdates");
            let earlier = test.app.order.enqueue("7");
            let polling = poll::run(&test.app, &test.app.shutdown);
            assert!(timeout(wait, polling).await.is_err());
            drop(earlier);
            assert!(test.app.tasks.wait_idle(Duration::from_secs(60)).await);
            assert_eq!(test.chain.payments().len(), payments);
            assert_eq!((test.tg.calls("sendMessage").len(), skipped(&test)), (3, 3 - payments));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_that_waits_when_a_stop_starts_is_skipped_or_paid_after_it() {
        for is_confirmed in [true, false] {
            let mut test = test_app();
            fund(&test, 9 * SOL, &[]);
            let text = format!("/withdraw {} 1 SOL", unnamed(9));
            let command = json!({ "update_id": 5, "message": crate::testing::message(5, &text, false) });
            let send = |test: &TestApp| test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": [command] })));
            send(&test);
            test.tg.hang("getUpdates");
            if !is_confirmed {
                test.tg.refuse("getUpdates", 502, "Bad Gateway");
            }
            let earlier = test.app.order.enqueue("7");
            let stop = async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                test.app.shutdown.trigger();
            };
            let (done, ()) = tokio::join!(poll::run(&test.app, &test.app.shutdown), stop);
            done.unwrap();
            assert!(test.app.tasks.wait_idle(Duration::from_secs(60)).await);
            drop(earlier);
            assert_eq!((test.chain.payments().len(), skipped(&test)), (0, usize::from(is_confirmed)));

            test.restart();
            if !is_confirmed {
                send(&test);
            }
            test.tg.hang("getUpdates");
            assert!(timeout(Duration::from_secs(20), poll::run(&test.app, &test.app.shutdown)).await.is_err());
            assert!(test.app.tasks.wait_idle(Duration::from_secs(60)).await);
            let expected = (usize::from(!is_confirmed), usize::from(is_confirmed));
            assert_eq!((test.chain.payments().len(), skipped(&test)), expected);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn all_sol_leaves_only_the_fee() {
        for all in ["all", "MAX", "Max sol"] {
            let test = test_app();
            fund(&test, 2 * SOL, &[]);
            let texts = texts(&test, &format!("{} {all}", unnamed(9))).await;
            assert_eq!(texts[0], "⏳ SOL withdrawal…");
            assert!(texts[1].starts_with("✅ <b>Withdrawal sent</b>\n\n1.9"), "{}", texts[1]);
            assert!(texts[1].contains(" SOL is on its way.\n\n<a href="));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_that_cannot_pay_says_why() {
        let test = test_app();
        let to = unnamed(9).to_base58();
        for (words, answer) in [
            ("", USAGE),
            (to.as_str(), USAGE),
            ("nobody 1", BAD_ADDRESS),
            (&format!("{to} all TIMBA"), ONLY_SOL),
            (&format!("{to} all"), NO_SOL),
            (&format!("{to} 0"), "Please provide a valid amount greater than 0."),
            (&format!("{to} 1 SOL"), "❌ Not enough SOL. Deposit more with /deposit or lower the amount."),
        ] {
            assert_eq!(texts(&test, words).await, [answer], "{words}");
        }
        assert!(test.chain.sent().is_empty());
        assert_eq!(test.app.stores.payments.open_actions().unwrap(), [""; 0]);
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_paid_where_the_bot_cannot_write() {
        let test = test_app();
        fund(&test, SOL, &[]);
        for _ in ["⏳", "an answer for one user", "an answer for all"] {
            test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked from the supergroup chat");
        }
        let text = format!("/withdraw {} 0.5 SOL", unnamed(9));
        command(&test.message(&text, true)).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage").len(), 3);
        assert!(test.chain.sent().is_empty());
        assert_eq!(test.app.stores.payments.open_actions().unwrap(), [""; 0]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_cannot_start_says_so() {
        let test = test_app();
        fund(&test, SOL, &[]);
        let words = format!("{} 0.5 SOL", unnamed(9));
        let problem = "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.";
        test.chain.rpc.push("getBalance", Err(RpcError::json_rpc(-32000, "down")));
        assert_eq!(texts(&test, &words).await, [problem]);
        test.tg.refuse("sendMessage", 400, "Bad Request: something else");
        command(&test.message(&format!("/withdraw {words}"), true)).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage").pop().unwrap()["text"], problem);
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_shows_its_warnings_with_the_result() {
        let test = test_app();
        let delegate = 12;
        fund_extended(&test, TIMBA, 5_000_000, delegate, &[1; 32]);
        fund(&test, SOL, &[]);
        let words = format!("{} 5 {TIMBA}", unnamed(9));
        let texts = texts(&test, &words).await;
        assert_eq!(texts[0], "⏳ Withdrawal of 5 TIMBA…");
        let warning = "This token has a permanent delegate that can transfer or burn balances.";
        let done = format!("✅ Withdrawal of 5 TIMBA sent\n\n⚠️ {warning}\n\n<a href=");
        assert!(texts[1].starts_with(&done), "{}", texts[1]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_that_cannot_be_sent_stops_before_the_payment() {
        let test = test_app();
        let hook = 14;
        let program = |byte| [[0; 32], [byte; 32]].concat();
        fund_extended(&test, TIMBA, 10_000_000, hook, &program(1));
        fund(&test, SOL, &[]);
        let words = format!("{} 5 {TIMBA}", unnamed(9));
        let reason = "❌ Transfers for this token use a hook that the wallet does not support.";
        assert_eq!(texts(&test, &words).await, [reason]);
        assert!(test.chain.sent().is_empty());
        // An empty hook does nothing.
        fund_extended(&test, TIMBA, 10_000_000, hook, &program(0));
        assert!(texts(&test, &words).await[1].starts_with("✅ Withdrawal of 5 TIMBA sent\n\n<a href="));
    }
}
