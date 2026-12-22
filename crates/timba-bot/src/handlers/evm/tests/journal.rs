//! Signed transactions: restarts, trouble with the chain, and wallets that wait.

use alloy_primitives::{B256, U256};
use parity::evm::contract::{COMPLETED, OPEN};
use parity::evm::Fate;
use serde_json::{json, Value};
use timba_runtime::time::now_ms;
use timba_runtime::Shutdown;

use crate::handlers::evm::actions::data;
use crate::handlers::evm::testing::{evm, evm_with, TestEvm, Trouble, CONTRACT, GROUP, NODE, ONE};
use crate::handlers::evm::{journal, UNAVAILABLE};
use crate::http::Request;
use crate::store::evm::ActionPhase::{Approval, Done, Failed, New, Proposal, Transaction};

const CREATED: &str = "/ecf 5 TEST 3";
/// Longer than an action without a transaction may take, in milliseconds.
const TOO_LONG: i64 = 121_000;
/// How long all nodes must say that another transaction has the nonce, in milliseconds.
const REPLACED_FOR: i64 = 600_000;

fn refused(code: i64, message: &str) -> Trouble {
    Trouble::Answer(200, json!({ "id": 1, "error": { "code": code, "message": message } }))
}

/// How many transactions each user sent.
fn sent_by(test: &TestEvm, user: u64) -> usize {
    let owner = test.wallet_of(user);
    test.chain().sent.iter().filter(|transaction| transaction.from == owner).count()
}

#[tokio::test(start_paused = true)]
async fn a_restart_at_every_step_changes_nothing() {
    let mut test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    let mut phases = Vec::new();
    for _ in 0..6 {
        test.restart();
        test.sign().await;
        phases.push(test.phase("1"));
        test.chain().mine(2);
    }
    assert_eq!(phases, [Approval, New, Transaction, Done, Done, Done]);
    assert_eq!((sent_by(&test, 7), test.balance(7)), (2, 15 * ONE));
    assert_eq!(test.chain().state.games.len(), 1);
    // The approval was for the stake and nothing more.
    let owner = test.wallet_of(7);
    assert_eq!(test.chain().state.allowance(test.token, owner), U256::ZERO);
    test.restart();
    test.show().await;
    assert!(test.last("editMessageText").contains("🪙 Coinflip"));
}

#[tokio::test(start_paused = true)]
async fn a_transaction_is_stored_before_the_network_gets_it() {
    let mut test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.break_down("eth_sendRawTransaction", Trouble::Silence);
    test.sign().await;
    let stored = test.action("1");
    assert_eq!((stored.phase, test.chain().sent.len()), (Approval, 0));
    test.restart();
    test.repair();
    test.sign().await;
    assert_eq!(test.chain().sent[0].hash.to_string(), stored.hash.clone().unwrap());
    assert_eq!(test.action("1").raw, stored.raw);
    test.settle().await;
    assert_eq!((sent_by(&test, 7), test.balance(7)), (2, 15 * ONE));
}

#[tokio::test(start_paused = true)]
async fn a_forgotten_transaction_is_sent_again() {
    let test = evm();
    test.chain().fates = vec![Fate::Drop, Fate::Drop];
    test.say(1, 7, GROUP, CREATED).await;
    for _ in 0..3 {
        test.sign().await;
        test.chain().mine(2);
    }
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Approval, 1));
    test.settle().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7), test.balance(7)), (Done, 2, 15 * ONE));
}

#[tokio::test(start_paused = true)]
async fn a_wallet_waits_for_its_transaction_as_long_as_it_takes() {
    let test = evm();
    test.chain().fates = vec![Fate::Wait];
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.age("1", 10 * TOO_LONG);
    test.settle().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Approval, 1));
    let busy = "Your Anvil wallet still has a transaction awaiting confirmation.";
    test.say(2, 7, GROUP, CREATED).await;
    assert_eq!(test.last("sendMessage"), busy);
    // Another wallet does not wait for this one.
    test.say(3, 8, GROUP, CREATED).await;
    test.settle().await;
    assert_eq!((test.phase("3"), test.balance(8)), (Done, 15 * ONE));
    test.chain().release();
    test.settle().await;
    assert_eq!((test.phase("1"), test.balance(7)), (Done, 15 * ONE));
}

/// When the bot saw first that the nonce of a transaction belongs to another one.
fn replaced_at(test: &TestEvm) -> Option<i64> {
    let body: Value = serde_json::from_str(&test.action("1").body).unwrap();
    body.get("replacedAt").map(|at| at.as_i64().unwrap())
}

/// The bot saw it so long ago, in milliseconds.
fn replaced_since(test: &TestEvm, since: i64) {
    let at = now_ms() - since;
    test.sql("evm.sqlite", &format!("UPDATE actions SET body = json_set(body, '$.replacedAt', {at})"));
}

/// The path of the second node is `second`.
fn two_nodes() -> TestEvm {
    evm_with(|settings| settings["rpcUrls"] = json!([NODE, format!("{NODE}second")]))
}

/// How often the bot asked a node for this.
fn asked(test: &TestEvm, method: &str) -> usize {
    let body = |request: &Request| String::from_utf8(request.body.clone().unwrap_or_default()).unwrap();
    test.http.requests.lock().unwrap().iter().filter(|request| body(request).contains(method)).count()
}

fn no_receipt() -> Trouble {
    Trouble::Answer(200, json!({ "result": null }))
}

/// The approval of a game whose nonce another program used.
async fn replaced() -> TestEvm {
    let test = two_nodes();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    let owner = test.wallet_of(7);
    test.chain().replace(owner);
    test
}

#[tokio::test(start_paused = true)]
async fn a_transaction_ends_when_another_one_has_its_nonce() {
    let test = replaced().await;
    let asked = || asked(&test, "eth_getTransactionCount");
    let before = asked();
    test.sign().await;
    assert_eq!((asked(), replaced_at(&test)), (before, None), "it is still young");
    test.age("1", TOO_LONG);
    test.sign().await;
    assert_eq!(asked(), before + 2, "every node has to say it");
    let first = replaced_at(&test).unwrap();
    assert!((0..5_000).contains(&(now_ms() - first)));
    // A node can be behind for the receipt, so the bot looks again for some time.
    test.sign().await;
    assert_eq!((test.phase("1"), replaced_at(&test)), (Approval, Some(first)));
    replaced_since(&test, REPLACED_FOR - 5_000);
    test.sign().await;
    assert_eq!(test.phase("1"), Approval);
    replaced_since(&test, REPLACED_FOR + 1_000);
    test.sign().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7), test.balance(7)), (Failed, 1, 20 * ONE));
    test.show().await;
    assert_eq!(test.last("editMessageText"), "Game creation failed. Check your Anvil wallet balance.");
    // The wallet can play again.
    test.say(2, 7, GROUP, CREATED).await;
    test.settle().await;
    assert_eq!((test.phase("1"), test.phase("2"), test.balance(7)), (Failed, Done, 15 * ONE));
}

#[tokio::test(start_paused = true)]
async fn a_transaction_stays_while_one_node_is_not_sure() {
    let count = "eth_getTransactionCount";
    let receipt = json!({ "result": { "status": "0x1", "blockNumber": "0x65" } });
    let busy = json!({ "result": null, "error": { "code": -32000, "message": "busy" } });
    for (name, trouble, is_doubt) in [
        (count, Trouble::Answer(200, json!({ "result": "0x0" })), true),
        ("eth_getTransactionReceipt", Trouble::Answer(200, receipt), true),
        (count, Trouble::Silence, false),
        ("eth_getTransactionReceipt", Trouble::Silence, false),
        // A node of another chain knows nothing about it.
        ("eth_chainId", Trouble::Answer(200, json!({ "result": "0x1" })), false),
        // Not even an answer that there is no receipt.
        ("eth_getTransactionReceipt", Trouble::Answer(200, json!({})), false),
        ("eth_getTransactionReceipt", Trouble::Answer(200, busy), false),
    ] {
        let test = replaced().await;
        test.age("1", TOO_LONG);
        test.sign().await;
        replaced_since(&test, 2 * REPLACED_FOR);
        test.break_down(&format!("second {name}"), trouble.clone());
        test.sign().await;
        assert_eq!((test.phase("1"), test.action("1").raw.is_some()), (Approval, true), "{name} {trouble:?}");
        // A doubt starts the time again. Silence says nothing.
        assert_eq!(replaced_at(&test).is_none(), is_doubt, "{name} {trouble:?}");
        test.sign().await;
        assert_eq!((test.phase("1"), sent_by(&test, 7)), (Approval, 1));
    }
}

#[tokio::test(start_paused = true)]
async fn a_receipt_ends_every_doubt() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.chain().mine(1);
    test.age("1", TOO_LONG);
    replaced_since(&test, 2 * REPLACED_FOR);
    test.sign().await;
    assert_eq!((test.phase("1"), replaced_at(&test)), (Approval, None), "it has too few confirmations");
    test.break_down("eth_getTransactionReceipt", Trouble::Answer(200, json!({ "result": null })));
    test.sign().await;
    assert_eq!((test.phase("1"), replaced_at(&test).is_some()), (Approval, true));
    test.repair();
    test.settle().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7), test.balance(7)), (Done, 2, 15 * ONE));
}

/// The first node deleted the receipt, or it is stuck before the block of the transaction.
#[tokio::test(start_paused = true)]
async fn the_receipt_of_any_node_counts() {
    for is_stuck in [false, true] {
        let test = two_nodes();
        test.say(1, 7, GROUP, CREATED).await;
        test.sign().await;
        test.chain().mine(2);
        test.break_down(" eth_getTransactionReceipt", no_receipt());
        if is_stuck {
            let block = json!({ "result": { "number": "0x1", "timestamp": "0x1" } });
            test.break_down(" eth_getBlockByNumber", Trouble::Answer(200, block));
            // Before the approval, the contract could take nothing.
            let nothing = json!({ "result": format!("0x{}", "00".repeat(32)) });
            test.break_down(" eth_call", Trouble::Answer(200, nothing));
        }
        test.sign().await;
        assert_eq!((test.phase("1"), test.action("1").raw), (New, None), "stuck: {is_stuck}");
        test.repair();
        test.break_down(" eth_getTransactionReceipt", no_receipt());
        test.settle().await;
        assert_eq!((test.phase("1"), sent_by(&test, 7), test.balance(7)), (Done, 2, 15 * ONE));
    }
}

#[tokio::test(start_paused = true)]
async fn the_node_with_the_receipt_counts_its_confirmations() {
    let test = two_nodes();
    let bob = test.wallet_of(8);
    test.say(1, 7, 7, &format!("/ewithdraw ETH 0.25 {bob}")).await;
    test.press(2, 7, (7, 1001), "evm:w:1").await;
    test.sign().await;
    test.chain().mine(1);
    // The other node belongs to a chain with many more blocks.
    test.break_down(" eth_getBlockByNumber", Trouble::Silence);
    test.break_down("second eth_chainId", Trouble::Answer(200, json!({ "result": "0x1" })));
    test.break_down("second eth_getTransactionReceipt", no_receipt());
    let block = json!({ "result": { "number": "0xffffff", "timestamp": "0x1" } });
    test.break_down("second eth_getBlockByNumber", Trouble::Answer(200, block));
    test.sign().await;
    assert_eq!(test.phase("1"), Transaction, "one block is not enough");
    test.repair();
    test.chain().mine(1);
    test.sign().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Done, 1));
}

#[tokio::test(start_paused = true)]
async fn without_any_answer_nothing_is_sent_again() {
    let test = two_nodes();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.break_down("eth_getTransactionReceipt", Trouble::Silence);
    let sent = asked(&test, "eth_sendRawTransaction");
    test.sign().await;
    assert_eq!(asked(&test, "eth_sendRawTransaction"), sent);
    // One node says that there is no receipt.
    test.break_down("second eth_getTransactionReceipt", no_receipt());
    test.sign().await;
    assert!(asked(&test, "eth_sendRawTransaction") > sent);
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Approval, 1));
}

/// The receipt can arrive between the two looks of one turn.
#[tokio::test(start_paused = true)]
async fn a_transaction_with_a_receipt_is_not_replaced() {
    let test = two_nodes();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.chain().mine(2);
    let (owner, hash) = (test.wallet_of(7), test.action("1").hash.unwrap());
    assert!(!test.evm().chain.is_replaced(owner, 0, &hash).await.unwrap());
    test.break_down("eth_getTransactionReceipt", no_receipt());
    assert!(test.evm().chain.is_replaced(owner, 0, &hash).await.unwrap());
}

/// The nonce of the transaction is used, and for ten minutes no node has a receipt.
async fn end_without_receipt(test: &TestEvm, id: &str) {
    test.break_down("eth_getTransactionReceipt", no_receipt());
    test.age(id, TOO_LONG);
    test.sign().await;
    replaced_since(test, REPLACED_FOR + 1_000);
    test.sign().await;
    test.show().await;
}

fn unknown(test: &TestEvm, id: &str, subject: &str, advice: &str) -> String {
    let hash = test.action(id).hash.unwrap();
    format!(
        "❓ <b>Result unknown</b>\n\nThe bot found no result for your {subject} on Anvil, so it stopped looking. \
         {advice}\n\nTransaction: <code>{hash}</code>"
    )
}

/// Nodes delete old receipts, for example while the bot is off.
#[tokio::test(start_paused = true)]
async fn a_withdrawal_without_a_receipt_has_an_unknown_result() {
    let test = evm();
    let (coin, bob) = (U256::from(10).pow(U256::from(18)), test.wallet_of(8));
    test.say(1, 7, 7, &format!("/ewithdraw ETH 0.25 {bob}")).await;
    test.press(2, 7, (7, 1001), "evm:w:1").await;
    test.sign().await;
    test.chain().mine(2);
    end_without_receipt(&test, "1").await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Failed, 1));
    assert_eq!(test.chain().state.coins(&bob), coin + coin / U256::from(4));
    let told = test.tg.calls("editMessageText").pop().unwrap();
    let advice = "Check the transaction and your wallet before you withdraw again.";
    assert_eq!(told["text"], unknown(&test, "1", "withdrawal", advice));
    assert_eq!((&told["parse_mode"], &told["message_id"]), (&json!("HTML"), &json!(1001)));
}

/// The approval is confirmed, and the transaction of the game is signed.
async fn creation() -> TestEvm {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.chain().mine(2);
    test.sign().await;
    test.sign().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Transaction, 2));
    test
}

#[tokio::test(start_paused = true)]
async fn a_game_on_the_chain_needs_no_receipt() {
    let test = creation().await;
    test.chain().mine(2);
    end_without_receipt(&test, "1").await;
    assert_eq!((test.phase("1"), test.balance(7)), (Done, 15 * ONE));
    assert!(test.last("editMessageText").contains("Status: ▰▱▱ Needs 1 more player to start"));
}

#[tokio::test(start_paused = true)]
async fn a_new_game_without_a_receipt_has_an_unknown_result() {
    let test = creation().await;
    let owner = test.wallet_of(7);
    test.chain().replace(owner);
    end_without_receipt(&test, "1").await;
    assert_eq!(test.phase("1"), Failed);
    let told = test.tg.calls("editMessageText").pop().unwrap();
    let advice = "Check the game and your wallet before you create another one.";
    assert_eq!(told["text"], unknown(&test, "1", "new game", advice));
    let body: Value = serde_json::from_str(&test.action("1").body).unwrap();
    let button = &told["reply_markup"]["inline_keyboard"][0][0];
    assert_eq!(button["text"], "View game");
    assert!(button["url"].as_str().unwrap().contains(body["game"].as_str().unwrap()), "{button}");
}

#[tokio::test(start_paused = true)]
async fn a_press_without_a_receipt_has_an_unknown_result() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.settle().await;
    let id = test.game_id();
    test.press(2, 8, (GROUP, 1001), &data("j", &id)).await;
    test.sign().await;
    test.chain().mine(2);
    test.sign().await;
    test.sign().await;
    test.chain().mine(2);
    end_without_receipt(&test, "2").await;
    assert_eq!((test.phase("2"), test.balance(8)), (Failed, 15 * ONE));
    let told = test.tg.calls("sendMessage").pop().unwrap();
    let advice = "Check the game before you try again.";
    assert_eq!((&told["chat_id"], &told["text"]), (&json!(8), &json!(unknown(&test, "2", "join", advice))));
    let url = told["reply_markup"]["inline_keyboard"][0][0]["url"].as_str().unwrap();
    assert!(url.contains(&id.to_string()), "{url}");
}

/// The first node is behind for the receipt of a withdrawal that did land.
#[tokio::test(start_paused = true)]
async fn a_withdrawal_that_landed_is_never_paid_again() {
    let test = evm();
    let (coin, bob) = (U256::from(10).pow(U256::from(18)), test.wallet_of(8));
    test.say(1, 7, 7, &format!("/ewithdraw ETH 0.25 {bob}")).await;
    test.press(2, 7, (7, 1001), "evm:w:1").await;
    test.sign().await;
    test.chain().mine(2);
    test.age("1", TOO_LONG);
    test.break_down("eth_getTransactionReceipt", Trouble::Answer(200, json!({ "result": null })));
    test.sign().await;
    assert_eq!(test.phase("1"), Transaction);
    test.repair();
    test.settle().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Done, 1));
    assert_eq!(test.chain().state.coins(&bob), coin + coin / U256::from(4));
}

fn nodes_say_nonce(test: &TestEvm, nonce: &str) {
    test.break_down("eth_getTransactionCount", Trouble::Answer(200, json!({ "id": 1, "result": nonce })));
}

#[tokio::test(start_paused = true)]
async fn a_node_that_is_behind_gives_no_nonce() {
    for restarts in [false, true] {
        let mut test = evm();
        test.say(1, 7, GROUP, CREATED).await;
        test.sign().await;
        test.chain().mine(2);
        test.sign().await;
        assert_eq!((test.phase("1"), test.action("1").raw), (New, None));
        if restarts {
            test.restart();
        }
        // The approval had the nonce 0.
        nodes_say_nonce(&test, "0x0");
        test.sign().await;
        assert_eq!((test.phase("1"), sent_by(&test, 7)), (New, 1));
        // The nonce outlives the action, too.
        test.age("1", TOO_LONG);
        test.sign().await;
        test.say(2, 7, GROUP, CREATED).await;
        test.sign().await;
        assert_eq!((test.phase("1"), test.phase("2"), sent_by(&test, 7)), (Failed, New, 1));
        test.repair();
        test.settle().await;
        assert_eq!((test.phase("2"), sent_by(&test, 7), test.balance(7)), (Done, 2, 15 * ONE));
    }
}

/// The journal of the TypeScript bot has the same signed transactions.
#[tokio::test(start_paused = true)]
async fn the_signed_transactions_of_the_journal_count() {
    let mut test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.settle().await;
    let nonces: Vec<u64> = test.chain().sent.iter().map(|transaction| transaction.nonce).collect();
    assert_eq!((nonces, test.phase("1")), (vec![0, 1], Done));
    assert!(!test.action("1").body.contains("nextNonce"), "the transaction has it");
    test.restart();
    nodes_say_nonce(&test, "0x1");
    for (update, user) in [(2, 7), (3, 8)] {
        test.say(update, user, GROUP, CREATED).await;
    }
    test.sign().await;
    assert_eq!((test.phase("2"), test.phase("3")), (New, Approval), "each wallet has its own nonces");
    // Rows that nobody can read say nothing.
    test.repair();
    test.sql("evm.sqlite", "UPDATE actions SET raw = '0x02', body = 'no JSON' WHERE id = '1'");
    test.sign().await;
    assert_eq!(test.phase("2"), Approval);
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_transaction_is_not_erased() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.chain().mine(2);
    test.sql("evm.sqlite", "UPDATE actions SET raw = '0x02'");
    test.sign().await;
    assert_eq!((test.phase("1"), test.action("1").raw), (Approval, Some("0x02".into())));
}

#[tokio::test(start_paused = true)]
async fn a_transaction_can_pay_twice_the_base_fee() {
    const GWEI: u64 = 1_000_000_000;
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    let fees = |test: &TestEvm| {
        let sent = test.chain().sent.last().unwrap().clone();
        (sent.max_fee, sent.priority_fee)
    };
    assert_eq!(fees(&test), (U256::from(21 * GWEI), U256::from(GWEI)));
    // A chain without a base fee takes the whole price, so the reserve is small.
    let test = evm();
    test.chain().base_fee = None;
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    assert_eq!(fees(&test).0, U256::from(252 * GWEI / 10));
}

/// The network takes a transaction only when the wallet can pay its highest fee.
#[tokio::test(start_paused = true)]
async fn a_wallet_that_cannot_pay_the_highest_fee_signs_nothing() {
    let (amount, fee) = (U256::from(ONE), U256::from(21_000 * 21_000_000_000_u64));
    for (coins, phase) in [(amount + fee, Transaction), (amount + fee - U256::from(1), New)] {
        let test = evm();
        let (owner, bob) = (test.wallet_of(7), test.wallet_of(8));
        test.chain().state.coins.insert(owner, coins);
        test.say(1, 7, 7, &format!("/ewithdraw ETH 0.000000000001 {bob}")).await;
        test.press(2, 7, (7, 1001), "evm:w:1").await;
        test.sign().await;
        assert_eq!(test.phase("1"), phase);
        test.age("1", TOO_LONG);
        test.settle().await;
        let told = test.last("editMessageText");
        assert_eq!(told == "Withdrawal failed. Check your token and ETH balances.", phase == New, "{told}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_failed_transaction_ends_its_action() {
    for (fates, sent) in [(vec![Fate::Fail], 1), (vec![Fate::Land, Fate::Fail], 2)] {
        let test = evm();
        test.chain().fates = fates;
        test.say(1, 7, GROUP, CREATED).await;
        test.settle().await;
        assert_eq!((test.phase("1"), sent_by(&test, 7), test.balance(7)), (Failed, sent, 20 * ONE));
        assert_eq!(test.last("editMessageText"), "Game creation failed. Check your Anvil wallet balance.");
        assert!(!test.evm().store.is_busy(7).unwrap());
    }
}

#[tokio::test(start_paused = true)]
async fn an_approval_that_changed_nothing_ends_its_action() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.chain().mine(2);
    let (token, owner) = (test.token, test.wallet_of(7));
    test.chain().state.allowances.insert((token, owner), U256::from(5 * ONE - 1));
    test.sign().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Failed, 1));
}

#[tokio::test(start_paused = true)]
async fn a_transaction_counts_after_its_confirmations() {
    let test = evm_with(|settings| settings["confirmations"] = json!(3));
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    for (blocks, phase) in [(0, Approval), (1, Approval), (1, Approval), (1, New)] {
        test.chain().mine(blocks);
        test.sign().await;
        assert_eq!(test.phase("1"), phase);
    }
    // A node that is behind knows the receipt, but not its block.
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.sign().await;
    test.chain().mine(2);
    let block = json!({ "result": { "number": "0x5", "timestamp": "0x5" } });
    test.break_down("eth_getBlockByNumber", Trouble::Answer(200, block));
    test.sign().await;
    assert_eq!(test.phase("1"), Approval);
}

#[tokio::test(start_paused = true)]
async fn an_action_without_a_transaction_ends_after_two_minutes() {
    for name in [
        "eth_getTransactionCount",
        "eth_getBlockByNumber",
        "eth_estimateGas",
        "eth_gasPrice",
        "eth_chainId",
        "eth_call",
        "/evm/authorize",
    ] {
        let test = evm();
        test.chain().no_priority_method = true;
        test.say(1, 7, GROUP, CREATED).await;
        for trouble in [Trouble::Silence, Trouble::Answer(500, json!("down")), Trouble::Answer(200, json!({}))] {
            test.break_down(name, trouble);
            test.sign().await;
            assert_eq!((test.phase("1"), test.chain().sent.len()), (New, 0), "{name}");
        }
        test.age("1", TOO_LONG - 2_000);
        test.sign().await;
        assert_eq!(test.phase("1"), New, "{name}");
        test.age("1", TOO_LONG);
        test.sign().await;
        assert_eq!((test.phase("1"), test.chain().sent.len()), (Failed, 0), "{name}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_action_goes_on_when_the_trouble_ends() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    for name in ["/evm/authorize", "eth_estimateGas", "eth_getTransactionReceipt", "eth_sendRawTransaction"] {
        test.break_down(name, Trouble::Silence);
        test.settle().await;
        test.repair();
    }
    test.settle().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7), test.balance(7)), (Done, 2, 15 * ONE));
}

#[tokio::test(start_paused = true)]
async fn each_transaction_of_an_action_gets_its_own_time() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.age("1", TOO_LONG);
    test.sign().await;
    test.chain().mine(2);
    test.sign().await;
    test.break_down("eth_estimateGas", Trouble::Silence);
    test.sign().await;
    assert_eq!(test.phase("1"), New);
    test.repair();
    test.settle().await;
    assert_eq!(test.phase("1"), Done);
}

#[tokio::test(start_paused = true)]
async fn nothing_is_signed_for_nodes_of_another_chain() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.break_down("eth_chainId", Trouble::Answer(200, json!({ "result": "0x1" })));
    test.sign().await;
    assert_eq!((test.phase("1"), test.action("1").raw), (New, None));
}

#[tokio::test(start_paused = true)]
async fn the_next_node_answers_when_one_has_trouble() {
    let second = format!("{NODE}second?key=secret");
    let test = evm_with(|settings| settings["rpcUrls"] = json!([NODE, second]));
    let asked = |part: &str| test.http.requests.lock().unwrap().iter().filter(|request| request.url == part).count();
    test.say(1, 7, GROUP, CREATED).await;
    assert_eq!(asked(&second), 0);
    // Every node says that this call fails.
    for (code, message) in
        [(3, "stopped"), (-32003, "no"), (-32000, "Execution reverted: x"), (1, "gas required exceeds allowance (0)")]
    {
        test.break_down("eth_estimateGas", refused(code, message));
        test.sign().await;
        assert_eq!(asked(&second), 0, "{message}");
    }
    let other = [refused(-32000, "busy"), Trouble::Silence, Trouble::Answer(502, json!({ "result": "0x5" }))];
    for (index, trouble) in other.into_iter().enumerate() {
        test.break_down("eth_estimateGas", trouble);
        test.sign().await;
        assert_eq!(asked(&second), index + 1);
    }
    test.break_down("eth_getBalance", Trouble::Silence);
    let error = format!("{:#}", test.evm().chain.balance(CONTRACT).await.unwrap_err());
    assert!(!error.contains("secret") && !error.contains("second"), "{error}");
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_action_holds_up_only_its_own_wallet() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    test.say(2, 8, GROUP, CREATED).await;
    let stored = test.action("1").body;
    for change in ["body = 'no JSON'", "body = '{\"amount\": 5}'", "hash = '0x12'", "message = 'x'"] {
        test.sql("evm.sqlite", &format!("UPDATE actions SET {change} WHERE id = '1'"));
        test.sign().await;
        assert!(test.evm().store.is_busy(7).unwrap(), "{change}");
        let fix = format!("UPDATE actions SET body = '{stored}', hash = NULL, message = 5 WHERE id = '1'");
        test.sql("evm.sqlite", &fix);
    }
    assert_eq!((sent_by(&test, 7), sent_by(&test, 8)), (0, 1));
    test.sql("evm.sqlite", "UPDATE actions SET phase = 'transaction' WHERE id = '1'");
    test.age("1", TOO_LONG);
    test.sign().await;
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Failed, 0), "it has no transaction to wait for");
}

#[tokio::test(start_paused = true)]
async fn a_stop_leaves_the_other_actions_for_the_next_start() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    let shutdown = Shutdown::default();
    shutdown.trigger();
    journal::run(test.app.clone(), shutdown).await.unwrap();
    assert_eq!(test.phase("1"), New);
}

#[tokio::test(start_paused = true)]
async fn the_oracle_cannot_change_a_game() {
    let test = evm();
    test.say(1, 7, GROUP, CREATED).await;
    let honest = {
        // What the oracle answers to the terms of this action.
        test.break_down("eth_getTransactionCount", Trouble::Silence);
        test.sign().await;
        let requests = test.http.requests.lock().unwrap();
        let asked = requests.iter().rfind(|request| request.url.ends_with("/evm/authorize")).unwrap();
        let body = serde_json::from_slice(asked.body.as_deref().unwrap()).unwrap();
        drop(requests);
        test.chain().oracle("POST", "/evm/authorize", &body).unwrap().1
    };
    let stored = test.action("1").body;
    let without = |field: &str| {
        let mut body: Value = serde_json::from_str(&stored).unwrap();
        body.as_object_mut().unwrap().remove(field);
        body
    };
    let mut body = without("request");
    body.as_object_mut().unwrap().remove("signature");
    test.repair();
    let reset = format!("UPDATE actions SET body = '{body}'");
    for (path, value) in [
        ("/request/amount", json!("5000001")),
        ("/request/creator", json!(test.wallet_of(8))),
        ("/request/deadline", json!("1")),
        ("/request/isPrivate", json!(true)),
        ("/request/maxPlayers", json!(4)),
        ("/request/commitment", json!(B256::ZERO)),
        ("/request/commitment", json!(B256::repeat_byte(1))),
        ("/gameId", json!(B256::repeat_byte(1))),
        ("/signature", json!(format!("0x{}", "11".repeat(65)))),
        ("/signature", json!("0x12")),
    ] {
        test.sql("evm.sqlite", &reset);
        let mut answer = honest.clone();
        *answer.pointer_mut(path).unwrap() = value;
        test.break_down("/evm/authorize", Trouble::Answer(200, answer));
        test.sign().await;
        let action = test.action("1");
        assert_eq!((action.phase, action.raw), (New, None), "{path}");
        assert!(!action.body.contains("signature"), "{path}");
    }
    test.repair();
    test.settle().await;
    assert_eq!(test.phase("1"), Done);
}

#[tokio::test(start_paused = true)]
async fn a_contract_can_sign_for_the_oracle() {
    let test = evm();
    test.chain().operator_is_contract = true;
    test.say(1, 7, GROUP, CREATED).await;
    test.settle().await;
    assert_eq!((test.phase("1"), test.chain().state.games.len()), (Done, 1));
}

#[tokio::test(start_paused = true)]
async fn a_nonce_follows_the_transactions_that_a_node_knows() {
    let test = evm();
    let owner = test.wallet_of(7);
    test.chain().replace(owner);
    test.say(1, 7, GROUP, CREATED).await;
    test.settle().await;
    let nonces: Vec<u64> = test.chain().sent.iter().map(|transaction| transaction.nonce).collect();
    assert_eq!((nonces, test.phase("1")), (vec![1, 2], Done));
}

#[tokio::test(start_paused = true)]
async fn a_withdrawal_is_paid_once() {
    let mut test = evm();
    let (coin, bob) = (U256::from(10).pow(U256::from(18)), test.wallet_of(8));
    test.say(1, 7, 7, &format!("/ewithdraw ETH 0.25 {bob}")).await;
    assert_eq!(test.phase("1"), Proposal);
    test.press(2, 7, (7, 1001), "evm:w:1").await;
    test.press(3, 7, (7, 1001), "evm:w:1").await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    for _ in 0..4 {
        test.restart();
        test.sign().await;
        test.chain().mine(1);
    }
    assert_eq!((test.phase("1"), sent_by(&test, 7)), (Done, 1));
    assert_eq!(test.chain().state.coins(&bob), coin + coin / U256::from(4));
}

#[tokio::test(start_paused = true)]
async fn an_expired_game_pays_everybody_back_and_closes() {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf 5 TEST 3").await;
    test.settle().await;
    let id = test.game_id();
    let button = |action: &str| data(action, &id);
    test.press(2, 8, (GROUP, 1001), &button("j")).await;
    test.settle().await;
    assert_eq!((test.balance(8), test.chain().state.games[&id].participants.len()), (15 * ONE, 2));
    let end = test.chain().time + 3600;
    // The oracle still has some minutes to choose a winner.
    test.chain().move_to(end + 60);
    test.press(3, 7, (GROUP, 1001), &button("c")).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    test.chain().move_to(end + 302);
    test.press(4, 7, (GROUP, 1001), &button("c")).await;
    for _ in 0..12 {
        test.sign().await;
        test.chain().mine(2);
    }
    assert_eq!((test.phase("4"), test.balance(7), test.balance(8)), (Done, 20 * ONE, 20 * ONE));
    test.show().await;
    assert!(test.last("editMessageText").contains("Status: Closed"));
}

#[tokio::test(start_paused = true)]
async fn a_game_that_ended_first_needs_no_transaction() {
    let test = evm();
    test.say(1, 7, GROUP, "/egiveaway 5 TEST 3 public").await;
    test.settle().await;
    let id = test.game_id();
    assert_eq!(test.chain().state.games[&id].status, OPEN);
    test.press(2, 7, (GROUP, 1001), &data("c", &id)).await;
    let owner = test.wallet_of(7);
    test.chain().state.games[&id].participants.push(owner);
    test.chain().complete(&id).unwrap();
    assert_eq!(test.chain().state.games[&id].status, COMPLETED);
    let before = sent_by(&test, 7);
    test.settle().await;
    assert_eq!((test.phase("2"), sent_by(&test, 7)), (Done, before));
}

#[tokio::test(start_paused = true)]
async fn an_outage_is_logged_once_a_minute() {
    let test = evm();
    let evm = test.evm();
    assert_eq!(
        [100_000, 100_001, 160_000, 160_001, 160_002].map(|now| evm.may_warn(now)),
        [true, false, false, true, false]
    );
    test.say(1, 7, GROUP, CREATED).await;
    test.break_down("eth_call", Trouble::Silence);
    test.sign().await;
    assert!(!evm.may_warn(now_ms()), "the outage is in the logs");
}
