//! Withdrawals: what a proposal needs, and who can confirm it.

use alloy_primitives::U256;
use serde_json::json;

use crate::handlers::evm::testing::{evm, TestEvm, Trouble, GROUP, ONE};
use crate::handlers::evm::UNAVAILABLE;
use crate::store::evm::ActionPhase::{Failed, New, Proposal};
use crate::store::evm::Network;

const USAGE: &str = "Use /withdraw ADDRESS AMOUNT TOKEN in private chat.";
/// The first message of the bot in the private chat of user 7.
const PROPOSAL: (i64, i64) = (7, 1001);

/// A proposal of 5 TEST to user 8.
async fn proposed() -> TestEvm {
    let test = evm();
    let text = format!("/ewithdraw TEST 5 {}", test.wallet_of(8));
    test.say(1, 7, 7, &text).await;
    test
}

fn buttons(test: &TestEvm) -> Vec<String> {
    let shown = test.tg.calls("editMessageReplyMarkup").pop().unwrap();
    let rows = shown["reply_markup"]["inline_keyboard"].as_array().unwrap().clone();
    let buttons = rows.iter().flat_map(|row| row.as_array().unwrap());
    buttons.map(|button| button["callback_data"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(start_paused = true)]
async fn a_proposal_that_is_wrong_gets_the_usage() {
    let test = evm();
    let bob = test.wallet_of(8).to_string();
    let (lower, upper) = (bob.to_lowercase(), format!("0x{}", bob[2..].to_uppercase()));
    // One letter has the wrong case, so one digit may be wrong as well.
    let typo = bob.replacen(|letter: char| letter.is_ascii_uppercase(), "a", 1);
    let wrong = [
        "/ewithdraw".to_string(),
        "/ewithdraw TEST".into(),
        "/ewithdraw TEST 5".into(),
        "/ewithdraw TEST 5 0x12".into(),
        format!("/ewithdraw TEST 5 {typo}"),
        format!("/ewithdraw NOPE 5 {bob}"),
        format!("/ewithdraw TEST 0 {bob}"),
        format!("/ewithdraw TEST .5 {bob}"),
        format!("/ewithdraw TEST 5. {bob}"),
        format!("/ewithdraw TEST 5.1.2 {bob}"),
        format!("/ewithdraw TEST 1e3 {bob}"),
        format!("/ewithdraw TEST -5 {bob}"),
        format!("/ewithdraw TEST 0.0000001 {bob}"),
        format!("/ewithdraw ETH 0.0000000000000000001 {bob}"),
        format!("/ewithdraw ETH {} {bob}", U256::MAX),
    ];
    for (update, text) in (1..).zip(&wrong) {
        test.say(update, 7, 7, text).await;
        assert_eq!(test.last("sendMessage"), USAGE, "{text}");
        assert!(test.evm().store.action(&update.to_string()).unwrap().is_none());
    }
    for (update, address) in (50..).zip([&bob, &lower, &upper]) {
        test.say(update, 7, 7, &format!("/ewithdraw TEST 5 {address}")).await;
        let shown = format!("Withdraw 5 TEST on Anvil to {bob}? Network fees are paid from this wallet's ETH balance.");
        assert_eq!(test.last("sendMessage"), shown);
    }
    test.break_down("/evm/config", Trouble::Silence);
    test.say(60, 7, 7, &format!("/ewithdraw TEST 5 {bob}")).await;
    assert_eq!(test.last("sendMessage"), USAGE);
}

#[tokio::test(start_paused = true)]
async fn a_withdrawal_belongs_in_a_private_chat() {
    let test = evm();
    let text = format!("/ewithdraw TEST 5 {}", test.wallet_of(8));
    assert!(test.say(1, 7, GROUP, &text).await);
    test.press(2, 7, (GROUP, 5), "evm_wallet_withdraw").await;
    assert_eq!(test.tg.methods(), ["answerCallbackQuery"]);
}

#[tokio::test(start_paused = true)]
async fn only_its_user_can_confirm_a_proposal() {
    let test = proposed().await;
    assert_eq!(buttons(&test), ["evm:w:1", "evm:x:1"]);
    for (user, chat, data) in
        [(8, 7, "evm:w:1"), (8, 7, "evm:x:1"), (7, 8, "evm:w:1"), (7, 7, "evm:w:2"), (7, 7, "evm:w:")]
    {
        test.press(2, user, (chat, 1001), data).await;
        assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
        assert_eq!(test.phase("1"), Proposal);
    }
    test.press(3, 7, PROPOSAL, "evm:w:1").await;
    assert_eq!((test.phase("1"), buttons(&test)), (New, vec![]));
    test.settle().await;
    assert_eq!((test.balance(7), test.balance(8)), (15 * ONE, 25 * ONE));
}

#[tokio::test(start_paused = true)]
async fn a_proposal_ends_after_five_minutes() {
    let test = proposed().await;
    test.age("1", 298_000);
    test.press(2, 7, PROPOSAL, "evm:w:1").await;
    assert_eq!(test.phase("1"), New);
    // The time to sign begins with the confirmation.
    test.break_down("eth_estimateGas", Trouble::Silence);
    test.sign().await;
    assert_eq!(test.phase("1"), New);
    let test = proposed().await;
    test.age("1", 301_000);
    test.press(2, 7, PROPOSAL, "evm:w:1").await;
    assert_eq!(test.phase("1"), Failed);
    test.show().await;
    assert_eq!(test.last("editMessageText"), "Withdrawal failed. Check your token and ETH balances.");
}

#[tokio::test(start_paused = true)]
async fn a_busy_wallet_withdraws_later() {
    let test = proposed().await;
    let bob = test.wallet_of(8);
    test.say(2, 7, GROUP, "/ecf 1 TEST").await;
    test.press(3, 7, PROPOSAL, "evm:w:1").await;
    assert_eq!((test.last("answerCallbackQuery").as_str(), test.phase("1")), (UNAVAILABLE, Proposal));
    test.say(4, 7, 7, &format!("/ewithdraw TEST 5 {bob}")).await;
    assert_eq!(test.last("sendMessage"), "Your Anvil wallet still has a transaction awaiting confirmation.");
    test.settle().await;
    test.press(5, 7, PROPOSAL, "evm:w:1").await;
    assert_eq!(test.phase("1"), New);
}

#[tokio::test(start_paused = true)]
async fn a_proposal_that_arrives_twice_is_one() {
    let test = proposed().await;
    let text = format!("/ewithdraw TEST 5 {}", test.wallet_of(8));
    test.say(1, 7, 7, &text).await;
    assert_eq!(test.texts("sendMessage").len(), 1);
    let shown = test.tg.calls("editMessageReplyMarkup");
    assert_eq!((shown.len(), &shown[0]), (2, &shown[1]), "the buttons are there");
    test.press(2, 7, PROPOSAL, "evm:x:1").await;
    test.say(1, 7, 7, &text).await;
    assert_eq!(buttons(&test), Vec::<String>::new());
    assert_eq!(test.phase("1"), Failed);
}

#[tokio::test(start_paused = true)]
async fn a_proposal_without_buttons_says_so() {
    let test = evm();
    test.tg.refuse("editMessageReplyMarkup", 400, "Bad Request: message to edit not found");
    test.say(1, 7, 7, &format!("/ewithdraw TEST 5 {}", test.wallet_of(8))).await;
    assert_eq!((test.last("sendMessage").as_str(), test.phase("1")), (USAGE, Proposal));
}

#[tokio::test(start_paused = true)]
async fn a_confirmation_counts_also_when_the_buttons_stay() {
    let test = proposed().await;
    test.tg.refuse("editMessageReplyMarkup", 400, "Bad Request: message to edit not found");
    test.press(2, 7, PROPOSAL, "evm:w:1").await;
    assert_eq!((test.last("answerCallbackQuery").as_str(), test.phase("1")), ("", New));
    // Buttons that are gone already are no trouble.
    let test = proposed().await;
    test.tg.refuse("editMessageReplyMarkup", 400, "Bad Request: message is not modified");
    test.say(1, 7, 7, &format!("/ewithdraw TEST 5 {}", test.wallet_of(8))).await;
    assert_eq!(test.texts("sendMessage").len(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_proposal_pays_nothing() {
    let test = proposed().await;
    test.sql("evm.sqlite", "UPDATE actions SET body = '5'");
    let press = json!({ "update_id": 2, "callback_query": {
        "id": "1", "from": { "id": 7, "is_bot": false, "first_name": "A" }, "chat_instance": "1", "data": "x",
        "message": crate::handlers::evm::testing::message_of(1001, 99, 7, "menu"),
    }});
    assert!(crate::handlers::evm::press(&test.ctx(press), "evm:w:1").await.is_err());
    assert_eq!(test.phase("1"), Proposal);
}

#[tokio::test(start_paused = true)]
async fn an_incomplete_withdrawal_signs_nothing() {
    let test = proposed().await;
    test.press(2, 7, PROPOSAL, "evm:w:1").await;
    for field in ["amount", "recipient", "token"] {
        let before = test.action("1").body;
        test.sql("evm.sqlite", &format!("UPDATE actions SET body = json_remove(body, '$.{field}')"));
        test.sign().await;
        assert_eq!((test.phase("1"), test.chain().sent.len()), (New, 0), "{field}");
        test.sql("evm.sqlite", &format!("UPDATE actions SET body = '{before}'"));
    }
}

#[tokio::test(start_paused = true)]
async fn the_token_of_a_withdrawal_decides_its_chain() {
    let test = evm();
    let bob = test.wallet_of(8);
    test.chain().add_token("USDC", 6, U256::from(1));
    // The router has this command first, with the address in front.
    for (update, text, is_here) in [
        (1, format!("/withdraw {bob} 5 TEST"), true),
        (2, format!("/wh {bob} 0.5 eth"), true),
        (3, format!("/withdraw {bob} 5 SOL"), false),
        (4, format!("/withdraw {bob} 5 USDC"), false),
        (5, format!("/withdraw {bob} 5 NOPE"), false),
        (6, format!("/withdraw {bob} 5"), false),
        (7, "/withdraw".into(), false),
    ] {
        assert_eq!(test.say(update, 7, 7, &text).await, is_here, "{text}");
    }
    test.evm().store.set_network(7, Network::Evm).unwrap();
    for (update, text, is_here) in [
        (11, format!("/withdraw {bob} 5 USDC"), true),
        (12, format!("/withdraw {bob} 5 SOL"), false),
        (13, format!("/withdraw {bob} 0.5"), true),
        (14, format!("/withdraw {bob} 5 NOPE"), true),
    ] {
        assert_eq!(test.say(update, 7, 7, &text).await, is_here, "{text}");
    }
    let shown = test.texts("sendMessage");
    assert!(shown[shown.len() - 2].starts_with("Withdraw 0.5 ETH on Anvil to 0x"), "{shown:?}");
    // The first answer for a command stays.
    test.evm().store.set_network(7, Network::Solana).unwrap();
    assert!(test.say(13, 7, 7, &format!("/withdraw {bob} 0.5")).await);
    // Without the oracle only the coin of the chain is known.
    test.break_down("/evm/config", Trouble::Silence);
    assert!(test.say(20, 7, 7, &format!("/withdraw {bob} 0.5 ETH")).await);
    assert_eq!(test.last("sendMessage"), USAGE);
}
