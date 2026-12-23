//! The network and the token of a chat, and the wallet on this chain.

use alloy_primitives::{Address, U256};
use serde_json::json;

use crate::handlers::evm::actions::data;
use crate::handlers::evm::testing::{evm, evm_with, TestEvm, Trouble, FIRST, GROUP};
use crate::handlers::evm::{chat_network, message, ChatNetwork};
use crate::handlers::services;
use crate::store::chats::ChatToken;
use crate::store::evm::Network;
use crate::store::Keep;
use crate::testing::ERROR_SHOWN;
use crate::tokens::registry::USDC_MINT;

fn member(test: &TestEvm, status: &str) {
    test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": status, "user": {} } })));
}

#[tokio::test(start_paused = true)]
async fn only_admins_change_the_network_of_a_group() {
    let test = evm();
    let network = || test.evm().store.network(GROUP).unwrap();
    let at = (GROUP, 5);
    member(&test, "member");
    test.press(1, 7, at, "game_network:evm").await;
    assert_eq!(test.last("answerCallbackQuery"), "Only group admins can change the network.");
    member(&test, "member");
    test.press(2, 7, at, "game_network_token").await;
    assert_eq!(test.last("answerCallbackQuery"), "Only group admins can change the token.");
    assert_eq!((network(), test.texts("sendMessage").len()), (Network::Solana, 0));
    member(&test, "administrator");
    test.press(3, 7, at, "game_network:evm").await;
    assert_eq!(network(), Network::Evm);
    assert!(test.last("sendMessage").starts_with("Network: Anvil\n"));
    member(&test, "creator");
    test.press(4, 7, at, "game_network:solana").await;
    assert_eq!(network(), Network::Solana);
    member(&test, "creator");
    test.press(5, 7, at, "game_network:other").await;
    assert_eq!(network(), Network::Solana);
}

#[tokio::test(start_paused = true)]
async fn a_chat_chooses_its_token() {
    let test = evm();
    let other = test.chain().add_token("OTHER", 0, U256::from(1));
    let at = (7, 5);
    assert_eq!(chat_network(&test.app, 7), None);
    test.press(1, 7, at, &format!("game_token:{other:#x}")).await;
    assert!(test.last("sendMessage").starts_with("Default token on Anvil: OTHER\n"));
    // The choice of a token is also the choice of its chain.
    let chosen = ChatNetwork { name: "Anvil".into(), token: Some(other.to_string()) };
    assert_eq!(chat_network(&test.app, 7), Some(chosen));
    let trouble = "Token settings are temporarily unavailable.";
    test.press(2, 7, at, &format!("game_token:{:#x}", test.wallet_of(7))).await;
    assert_eq!(test.last("answerCallbackQuery"), trouble);
    test.break_down("/evm/config", Trouble::Silence);
    test.press(3, 7, at, "game_network_token").await;
    assert_eq!(test.last("answerCallbackQuery"), trouble);
    test.repair();
    test.sql("evm.sqlite", "PRAGMA ignore_check_constraints = 1; UPDATE network_preferences SET chain = 'moon'");
    assert_eq!(chat_network(&test.app, 7), None, "an unreadable choice is no choice");
}

#[tokio::test(start_paused = true)]
async fn a_press_without_a_chat_changes_nothing() {
    let test = evm();
    let press = json!({ "update_id": 1, "callback_query": {
        "id": "1", "from": { "id": 7, "is_bot": false, "first_name": "A" }, "chat_instance": "1",
        "data": "game_network:evm", "inline_message_id": "5",
    }});
    for data in ["game_network:evm", "game_network_token"] {
        crate::handlers::evm::press(&test.ctx(press.clone()), data).await.unwrap();
    }
    assert_eq!(test.tg.methods(), Vec::<String>::new());
}

#[tokio::test(start_paused = true)]
async fn a_group_keeps_its_network_as_a_supergroup() {
    let test = evm();
    test.evm().store.set_network(GROUP, Network::Evm).unwrap();
    services::migrate_chat(&test.test.app, GROUP, -200, 1, Keep::Old).unwrap();
    assert_eq!(test.evm().store.network(-200).unwrap(), Network::Evm);
}

#[tokio::test(start_paused = true)]
async fn a_wallet_shows_up_to_eight_balances() {
    let test = evm();
    for index in 0..9 {
        test.chain().add_token(&format!("T{index}"), 0, U256::from(1));
    }
    test.say(1, 7, 7, "/evm").await;
    let text = test.last("sendMessage");
    assert_eq!(text.lines().filter(|line| line.contains(": <code>")).count(), 8);
    assert!(text.contains("ETH: <code>1</code>\nTEST: <code>20</code>\nT0: <code>0</code>"), "{text}");
    test.say(2, 7, GROUP, "/evm").await;
    assert_eq!(test.last("sendMessage"), "Open a private chat with me and use /balance to view your wallet.");
}

/// A message with a picture has room for 1024 units, and a menu can become one.
#[tokio::test(start_paused = true)]
async fn a_balance_that_does_not_fit_is_left_out() {
    // One letter less in the name of the network makes room for the last balance.
    for (letters, balances, length) in [(24, 8, 1_024), (25, 7, 0)] {
        let test = evm_with(|settings| settings["name"] = json!("N".repeat(letters)));
        let owner = test.wallet_of(7);
        let huge = U256::MAX - U256::from(10).pow(U256::from(75));
        {
            let mut chain = test.chain();
            chain.tokens.clear();
            chain.state.coins.insert(owner, huge);
            for index in 0..8 {
                let token = chain.add_token(&format!("SYMBOL_WITH_16_{index}"), 36, U256::from(1));
                chain.state.give(token, owner, huge);
            }
        }
        test.say(1, 7, 7, "/evm").await;
        let text = test.last("sendMessage");
        assert_eq!(text.lines().filter(|line| line.contains(": <code>")).count(), balances, "{text}");
        assert!(length == 0 || text.encode_utf16().count() == length, "{}", text.encode_utf16().count());
    }
}

#[tokio::test(start_paused = true)]
async fn a_wallet_that_cannot_be_read_says_so() {
    for name in ["/evm/config", "eth_getBalance", "eth_call", "eth_chainId"] {
        let test = evm();
        test.break_down(name, Trouble::Silence);
        test.say(1, 7, 7, "/evm").await;
        assert_eq!(test.last("sendMessage"), "Anvil wallet is temporarily unavailable.", "{name}");
    }
    let test = evm_with(|settings| settings["name"] = json!("Base-2"));
    test.break_down("eth_getBalance", Trouble::Answer(200, json!({ "result": 5 })));
    test.say(1, 7, 7, "/evm").await;
    assert_eq!(test.last("sendMessage"), "Base-2 wallet is temporarily unavailable.");
}

#[tokio::test(start_paused = true)]
async fn a_ticker_of_two_chains_needs_a_choice() {
    let test = evm();
    let usdc = test.chain().add_token("USDC", 6, U256::from(1));
    let owner = test.wallet_of(7);
    test.chain().state.give(usdc, owner, U256::from(9_000_000));
    let question = "Choose the token for this game:";
    test.say(1, 7, GROUP, "/cf 1 usdc 3 private").await;
    assert_eq!(test.last("sendMessage"), question);
    // The question comes again for a command that comes again, with one answer for both.
    test.say(1, 7, GROUP, "/cf 1 usdc 3 private").await;
    test.press(2, 7, (GROUP, 1001), "game_choice:1:evm").await;
    test.press(3, 7, (GROUP, 1002), "game_choice:1:solana").await;
    assert_eq!(test.texts("sendMessage"), [question, question, "⏳ Creating game…"]);
    let body: serde_json::Value = serde_json::from_str(&test.action("1").body).unwrap();
    assert_eq!((&body["token"], &body["maxPlayers"]), (&json!(usdc.to_string()), &json!(3)));
    test.settle().await;
    // The default token of the chat needs no question.
    test.evm().store.set_token(GROUP, &usdc.to_string()).unwrap();
    test.evm().store.set_network(GROUP, Network::Evm).unwrap();
    test.say(4, 7, GROUP, "/ga 1 USDC").await;
    assert_eq!(test.last("sendMessage"), "⏳ Creating game…");
    // Neither does the default token on Solana.
    test.evm().store.set_network(GROUP, Network::Solana).unwrap();
    test.sql("evm.sqlite", "DELETE FROM network_tokens");
    test.say(5, 7, GROUP, "/ga 1 usdc").await;
    assert_eq!(test.last("sendMessage"), question);
}

/// An app with the token ERROR on both chains. The check before Telegram hides a whole message with
/// this word.
fn with_error() -> (TestEvm, Address) {
    let test = evm();
    let error = test.chain().add_token("ERROR", 6, U256::from(100_000));
    for user in [7, 8] {
        let owner = test.wallet_of(user);
        test.chain().state.give(error, owner, U256::from(50_000_000));
    }
    let on_solana = ChatToken {
        chat_id: GROUP,
        token_mint: USDC_MINT.to_base58(),
        token_ticker: "ERROR".into(),
        set_by_telegram_id: "7".into(),
        set_at: 1,
    };
    test.app.stores.chats.set_default_token(&on_solana).unwrap();
    test.evm().store.set_network(GROUP, Network::Evm).unwrap();
    (test, error)
}

#[tokio::test(start_paused = true)]
async fn a_token_can_have_the_name_error() {
    let (test, error) = with_error();
    // People copy the name from messages.
    test.say(1, 7, GROUP, &format!("/cf 1 {ERROR_SHOWN}")).await;
    let question = test.tg.calls("sendMessage").pop().unwrap();
    let buttons = &question["reply_markup"]["inline_keyboard"][0];
    let labels = [&buttons[0]["text"], &buttons[1]["text"]];
    assert_eq!(labels, [&format!("{ERROR_SHOWN} on Solana"), &format!("{ERROR_SHOWN} on Anvil")]);

    test.press(2, 7, (7, 5), &format!("game_token:{error:#x}")).await;
    let menu = test.tg.calls("sendMessage").pop().unwrap();
    assert_eq!(menu["text"], format!("Default token on Anvil: {ERROR_SHOWN}\nChoose a token for new games."));
    assert_eq!(menu["reply_markup"]["inline_keyboard"][1][0]["text"], ERROR_SHOWN);

    test.say(3, 7, 7, "/ecf").await;
    let menu = test.last("editMessageText");
    assert!(menu.contains(&format!("Token: <b>{ERROR_SHOWN}</b> (Anvil)")), "{menu}");
    test.press(4, 7, (7, FIRST + 2), "evs:3:1:4").await;
    assert_eq!(test.last("sendMessage"), format!("Reply with the amount in {ERROR_SHOWN}."));

    test.say(5, 7, 7, "/ecf 100").await;
    let poor = format!("Insufficient {ERROR_SHOWN}. Use /balance in private chat to fund your Anvil wallet.");
    assert_eq!(test.last("sendMessage"), poor);
}

#[tokio::test(start_paused = true)]
async fn a_withdrawal_takes_a_name_as_messages_show_it() {
    for (command, ticker) in [("withdraw", ERROR_SHOWN), ("ewithdraw", ERROR_SHOWN), ("ewithdraw", "error")] {
        let (test, _) = with_error();
        let bob = test.wallet_of(8);
        let words = if command == "withdraw" { format!("{bob} 5 {ticker}") } else { format!("{ticker} 5 {bob}") };
        assert!(test.say(1, 7, 7, &format!("/{command} {words}")).await, "{command} {ticker}");
        let shown = test.last("sendMessage");
        assert!(shown.starts_with(&format!("Withdraw 5 {ERROR_SHOWN} on Anvil to {bob}? ")), "{command}: {shown}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_game_shows_a_token_with_the_name_error() {
    let (test, _) = with_error();
    test.say(1, 7, GROUP, &format!("/ecf 5 {ERROR_SHOWN} 2")).await;
    test.settle().await;
    let card = test.last("editMessageText");
    assert!(card.contains(&format!("• 5 {ERROR_SHOWN}</b>")), "{card}");
    assert!(card.contains(&format!("Prize pool: 5 {ERROR_SHOWN}\n")), "{card}");
    let id = test.game_id();
    test.press(2, 8, (GROUP, FIRST), &data("j", &id)).await;
    test.settle().await;
    test.chain().complete(&id).unwrap();
    test.show().await;
    let card = test.last("editMessageText");
    assert!(card.contains(&format!("\nPrize: 9.5 {ERROR_SHOWN}\n")), "{card}");
}

#[tokio::test(start_paused = true)]
async fn a_choice_for_solana_starts_the_game_there() {
    let test = evm();
    test.chain().add_token("USDC", 6, U256::from(1));
    for (update, text) in [(1, "/cf 1 usdc"), (2, "/ga 1 usdc")] {
        test.say(update, 7, GROUP, text).await;
        test.press(update + 10, 7, (GROUP, 1001), &format!("game_choice:{update}:solana")).await;
        assert!(test.evm().store.action(&update.to_string()).unwrap().is_none());
        // Telegram delivers the command again, and it goes the same way.
        assert_eq!(
            test.evm().store.command_network(&update.to_string(), GROUP, Some(Network::Evm)).unwrap(),
            Network::Solana
        );
    }
    let told = test.texts("sendMessage");
    assert!(told.iter().any(|text| !text.starts_with("Choose the token")), "{told:?}");
    assert!(told.iter().all(|text| !text.contains("Anvil")));
}

/// A command that arrives twice can run at once and also ask, when the default token of the chat
/// changes in between.
#[tokio::test(start_paused = true)]
async fn a_command_that_ran_on_one_chain_stays_there() {
    let test = evm();
    let usdc = test.chain().add_token("USDC", 6, U256::from(1));
    let owner = test.wallet_of(7);
    test.chain().state.give(usdc, owner, U256::from(9_000_000));
    let question = "Choose the token for this game:";
    test.say(1, 7, GROUP, "/cf 1 usdc").await;
    test.evm().store.command_network("1", GROUP, Some(Network::Solana)).unwrap();
    test.press(2, 7, (GROUP, 1001), "game_choice:1:evm").await;
    assert!(test.evm().store.action("1").unwrap().is_none(), "the game is on Solana");
    let choice = test.evm().store.token_choice("1").unwrap().unwrap();
    assert_eq!(choice.selected, Some(Network::Solana));

    test.evm().store.set_token(GROUP, &usdc.to_string()).unwrap();
    test.evm().store.set_network(GROUP, Network::Evm).unwrap();
    test.say(3, 7, GROUP, "/cf 1 USDC").await;
    assert_eq!(test.last("sendMessage"), "⏳ Creating game…");
    test.sql("evm.sqlite", "DELETE FROM network_tokens");
    test.say(3, 7, GROUP, "/cf 1 USDC").await;
    assert_eq!(test.last("sendMessage"), question);
    test.press(4, 7, (GROUP, 1003), "game_choice:3:solana").await;
    assert_eq!(test.last("sendMessage"), question, "the game is on the EVM chain already");
    test.settle().await;
    assert_eq!(test.chain().state.games.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_choice_belongs_to_its_command() {
    let test = evm();
    test.chain().add_token("USDC", 6, U256::from(1));
    test.say(1, 7, GROUP, "/cf 1 usdc").await;
    for (user, chat, data, answer) in [
        (7, GROUP, "game_choice:9:evm", "Selection unavailable."),
        (7, GROUP, "game_choice:1:moon", "Selection unavailable."),
        (8, GROUP, "game_choice:1:evm", "Only the creator can choose."),
        (7, 7, "game_choice:1:evm", "Only the creator can choose."),
    ] {
        test.press(2, user, (chat, 1001), data).await;
        assert_eq!(test.last("answerCallbackQuery"), answer);
    }
    assert_eq!(test.evm().store.pending().unwrap().len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_token_that_nobody_can_look_up_gets_a_reason() {
    let test = evm();
    let unavailable = "Token lookup is temporarily unavailable. Please try again shortly.";
    test.break_down("/evm/config", Trouble::Silence);
    test.say(1, 7, GROUP, "/cf 1 TEST").await;
    assert_eq!(test.last("sendMessage"), unavailable);
    test.say(2, 7, 7, "/withdraw 0x12 1 TEST").await;
    assert_eq!(test.last("sendMessage"), unavailable);
    // A Solana address needs no lookup on this chain.
    let mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    assert!(!test.say(3, 7, GROUP, &format!("/cf 1 {mint}")).await);
    test.say(4, 7, GROUP, &format!("/cf 1 {}", "l".repeat(40))).await;
    assert_eq!(test.last("sendMessage"), unavailable);
    test.say(5, 7, GROUP, &format!("/cf 1 {}", "z".repeat(31))).await;
    assert_eq!(test.last("sendMessage"), unavailable);
    test.repair();
    test.say(6, 7, GROUP, "/cf 1 NOPE").await;
    assert_eq!(test.last("sendMessage"), "Token unavailable. Check its symbol or address.");
}

#[tokio::test(start_paused = true)]
async fn a_message_that_loses_its_text_is_not_replayed() {
    let test = evm();
    test.chain().add_token("USDC", 6, U256::from(1));
    test.say(1, 7, GROUP, "/cf 1 usdc").await;
    for change in ["'$.update.message.text', 'cf'", "'$.update.message', json('null')", "'$.user', 'x'"] {
        let sql = format!("UPDATE token_choices SET body = json_set(body, {change})");
        test.sql("evm.sqlite", &sql);
        let press = json!({ "update_id": 2, "callback_query": {
            "id": "1", "from": { "id": 7, "is_bot": false, "first_name": "A" }, "chat_instance": "1", "data": "x",
            "message": crate::handlers::evm::testing::message_of(1001, 99, GROUP, "menu"),
        }});
        let done = crate::handlers::evm::press(&test.ctx(press), "game_choice:1:evm").await;
        assert!(done.is_err(), "{change}");
    }
    assert_eq!(test.evm().store.pending().unwrap().len(), 0);
    assert!(!message(&test.said(5, 7, GROUP, "/cf")).await.unwrap());
}
