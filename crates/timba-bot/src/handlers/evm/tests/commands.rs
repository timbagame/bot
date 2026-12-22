//! Which commands act on this chain, and what they need.

use alloy_primitives::{B256, U256};
use serde_json::{json, Value};
use timba_runtime::Shutdown;

use crate::handlers::evm::actions::data;
use crate::handlers::evm::testing::{
    evm, message, message_of, person, TestEvm, Trouble, FIRST, GROUP, NODE, ONE, ORACLE,
};
use crate::handlers::evm::{self, cards, journal, UNAVAILABLE};
use crate::jobs::Jobs;
use crate::router::route;
use crate::store::evm::ActionPhase::{Done, New};
use crate::store::evm::Network;
use crate::store::Keep;
use crate::testing::test_app;

const CREATED: &str = "⏳ Creating game…";
const USAGE: &str = "Use /cf AMOUNT [TOKEN] [PLAYERS] [private]. Check the token minimum and your wallet balance.";

/// The network of the group.
fn play_on(test: &TestEvm, network: Network) {
    test.evm().store.set_network(GROUP, network).unwrap();
}

#[tokio::test(start_paused = true)]
async fn without_a_configuration_nothing_happens() {
    let test = test_app();
    let files = || std::fs::read_dir(test.dir.path()).unwrap().count();
    let before = files();
    let shutdown = Shutdown::default();
    evm::start(&test.app, &Jobs::new(test.app.tasks.clone(), shutdown.clone()), &shutdown).unwrap();
    for text in ["/ecf 1", "/evm", "/cf 1 TEST", "hello"] {
        let ctx = test.ctx(json!({ "update_id": 1, "message": message(5, 7, GROUP, text) }));
        assert!(!evm::message(&ctx).await.unwrap(), "{text}");
    }
    evm::press(&test.press("game_network", false), "game_network").await.unwrap();
    assert_eq!(test.tg.methods(), ["answerCallbackQuery"], "the button stops spinning");
    assert_eq!(evm::chat_network(&test.app, GROUP), None);
    evm::migrate_chat(&test.app, GROUP, -200, Keep::Old).unwrap();
    journal::run(test.app.clone(), shutdown.clone()).await.unwrap();
    cards::run(test.app.clone(), shutdown).await.unwrap();
    assert_eq!((files(), test.http.requests.lock().unwrap().len()), (before, 0));
}

#[tokio::test(start_paused = true)]
async fn the_router_asks_the_evm_games_first() {
    let test = evm();
    route(&test.said(1, 7, GROUP, "/ecf 1 TEST")).await;
    assert_eq!(test.texts("sendMessage"), [CREATED]);
    let press = json!({ "update_id": 2, "callback_query": {
        "id": "1", "from": person(7), "chat_instance": "1", "data": "evm:j:x",
        "message": message_of(FIRST, 99, GROUP, "menu"),
    }});
    route(&test.ctx(press)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
}

#[tokio::test(start_paused = true)]
async fn the_network_of_a_chat_decides_its_commands() {
    let test = evm();
    for (update, text) in [(1, "/balance"), (2, "/start"), (3, "/invite 0x12 8"), (4, "/cf 5"), (5, "/ga 5")] {
        assert!(!test.say(update, 7, GROUP, text).await, "{text}");
    }
    assert_eq!(test.tg.methods(), Vec::<String>::new());
    play_on(&test, Network::Evm);
    test.app.tg.identify().await.unwrap();
    for (update, text) in [(11, "/balance"), (12, "/start@Timba_Bot"), (13, "/INVITE 0x12 8"), (14, "/cf 5")] {
        assert!(test.say(update, 7, GROUP, text).await, "{text}");
    }
    assert_eq!(test.texts("sendMessage").len(), 4);
    for (update, text) in [(21, "/cf@other_bot 5"), (22, "/start buy_1"), (23, "/tip 5"), (24, "cf 5"), (25, "/ evm")] {
        assert!(!test.say(update, 7, GROUP, text).await, "{text}");
    }
}

#[tokio::test(start_paused = true)]
async fn the_commands_of_this_chain_need_no_setting() {
    let test = evm();
    test.app.tg.identify().await.unwrap();
    let texts = ["/evm", "/ecf 1 TEST", "/einvite 0x12 8", "/ecf@TIMBA_bot 1"];
    for (update, text) in (1..).zip(texts) {
        assert!(test.say(update, 7, GROUP, text).await, "{text}");
    }
    assert_eq!(test.texts("sendMessage").len(), 4);
    for (update, text) in (11..).zip(["/Ecf 1", "/ecf@other_bot 1", "/ecfs 1", "say /ecf 1"]) {
        assert!(!test.say(update, 7, GROUP, text).await, "{text}");
    }
    // Telegram marks a command. A text that only looks like one is none.
    let mut plain = message(21, 7, GROUP, "/ecf 1 TEST");
    for mark in [json!(null), json!([{ "type": "bold", "offset": 0, "length": 4 }])] {
        plain["entities"] = mark;
        assert!(!evm::message(&test.ctx(json!({ "update_id": 21, "message": plain }))).await.unwrap());
    }
    plain["entities"] = json!([{ "type": "bot_command", "offset": 5, "length": 4 }]);
    assert!(!evm::message(&test.ctx(json!({ "update_id": 21, "message": plain }))).await.unwrap());
    plain["entities"] = json!([{ "type": "bot_command", "offset": 0, "length": 90 }]);
    assert!(!evm::message(&test.ctx(json!({ "update_id": 21, "message": plain }))).await.unwrap());
}

#[tokio::test(start_paused = true)]
async fn other_updates_are_not_for_this_chain() {
    let test = evm();
    let mut photo = message(5, 7, GROUP, "");
    photo.as_object_mut().unwrap().remove("text");
    photo["caption"] = json!("/ecf 1");
    assert!(!evm::message(&test.ctx(json!({ "update_id": 1, "message": photo }))).await.unwrap());
    let press = test.test.press("noop", true);
    assert!(!evm::message(&press).await.unwrap());
}

/// Telegram uses these accounts for many people at once. A channel has no sender at all.
#[tokio::test(start_paused = true)]
async fn nobody_plays_without_an_account_of_their_own() {
    let test = evm();
    play_on(&test, Network::Evm);
    let bob = test.wallet_of(8);
    let texts = ["/ecf 1 TEST", "/egiveaway 1", "/einvite 0x12 8", "/cf 1 TEST", "/ga 1", "/invite 0x12 8", "/evm"];
    let withdrawal = format!("/ewithdraw ETH 1 {bob}");
    for text in texts.into_iter().chain([withdrawal.as_str()]) {
        for change in [
            json!({ "from": { "id": 1_087_968_824, "is_bot": true, "first_name": "Group" },
                "sender_chat": { "id": GROUP, "type": "supergroup", "title": "Group" } }),
            json!({ "from": { "id": 136_817_688, "is_bot": true, "first_name": "Channel" },
                "sender_chat": { "id": -5, "type": "channel", "title": "Channel" } }),
            json!({ "from": null }),
        ] {
            let mut command = message(1, 7, GROUP, text);
            command.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
            let ctx = test.ctx(json!({ "update_id": 1, "message": command }));
            let error = evm::message(&ctx).await.unwrap_err().to_string();
            assert!(error.contains("did not say who you are"), "{text}: {error}");
        }
    }
    assert_eq!(test.evm().store.pending().unwrap().len(), 0);
    assert_eq!(test.tg.methods(), Vec::<String>::new());
}

#[tokio::test(start_paused = true)]
async fn a_command_that_arrives_twice_acts_once() {
    let test = evm();
    play_on(&test, Network::Evm);
    for _ in 0..2 {
        assert!(test.say(1, 7, GROUP, "/cf 1").await);
    }
    // The first answer stays, also after a change of the setting.
    play_on(&test, Network::Solana);
    assert!(test.say(1, 7, GROUP, "/cf 1").await);
    assert_eq!(test.texts("sendMessage"), [CREATED]);
    test.settle().await;
    assert!(test.say(1, 7, GROUP, "/cf 1").await);
    assert_eq!((test.phase("1"), test.chain().state.games.len()), (Done, 1));
    // And a command that went to Solana stays there.
    assert!(!test.say(2, 7, GROUP, "/cf 1").await);
    play_on(&test, Network::Evm);
    assert!(!test.say(2, 7, GROUP, "/cf 1").await);
}

#[tokio::test(start_paused = true)]
async fn a_challenge_needs_solana() {
    let test = evm();
    let mut command = message(1, 7, GROUP, "/ecf 1 TEST");
    command["reply_to_message"] = message_of(4, 8, GROUP, "hi");
    assert!(evm::message(&test.ctx(json!({ "update_id": 1, "message": command }))).await.unwrap());
    test.say(2, 7, GROUP, "/ecf 1 @bob").await;
    assert_eq!(test.texts("sendMessage"), vec!["Challenges only work with Solana tokens."; 2]);
    command["text"] = json!("/egiveaway 1 TEST");
    command["entities"][0]["length"] = json!(10);
    assert!(evm::message(&test.ctx(json!({ "update_id": 3, "message": command }))).await.unwrap());
    assert_eq!(test.last("sendMessage"), CREATED);
}

#[tokio::test(start_paused = true)]
async fn a_game_uses_the_default_token_and_settings_of_its_chat() {
    let test = evm();
    let other = test.chain().add_token("OTHER", 0, U256::from(1));
    test.evm().store.set_token(GROUP, &other.to_string()).unwrap();
    let owner = test.wallet_of(7);
    test.chain().state.give(other, owner, U256::from(50));
    test.say(1, 7, GROUP, "/ecf 3").await;
    let body: Value = serde_json::from_str(&test.action("1").body).unwrap();
    assert_eq!((&body["token"], &body["amount"]), (&json!(other.to_string()), &json!("3")));
    assert_eq!((&body["maxPlayers"], &body["minPlayers"], &body["isPrivate"]), (&json!(2), &json!(2), &json!(false)));
    // A token that the oracle does not list any more is no default.
    test.evm().store.set_token(8, "0x0000000000000000000000000000000000000001").unwrap();
    test.say(2, 8, 8, "/egiveaway 3 7 public").await;
    let body: Value = serde_json::from_str(&test.action("2").body).unwrap();
    assert_eq!((&body["token"], &body["amount"]), (&json!(test.token.to_string()), &json!("3000000")));
    assert_eq!((&body["maxPlayers"], &body["gameType"], &body["isPrivate"]), (&json!(7), &json!(1), &json!(false)));
}

#[tokio::test(start_paused = true)]
async fn a_game_that_is_not_possible_gets_the_usage() {
    let test = evm();
    let texts = ["/ecf 0.05 TEST", "/ecf 1 TEST 1", "/ecf 1 TEST 99999999999", "/ecf 1 NOPE", "/ecf 1e3 TEST"];
    for (update, text) in (1..).zip(texts) {
        test.say(update, 7, GROUP, text).await;
        assert_eq!(test.last("sendMessage"), USAGE, "{text}");
    }
    for name in ["/evm/config", "eth_chainId", "eth_call"] {
        test.break_down(name, Trouble::Silence);
        test.say(20, 7, GROUP, "/ecf 1 TEST").await;
        assert_eq!(test.last("sendMessage"), USAGE, "{name}");
        test.repair();
    }
    test.say(21, 7, GROUP, "/egiveaway 1 TEST 0").await;
    assert_eq!(test.last("sendMessage"), USAGE.replace("/cf", "/ga"));
    assert_eq!(test.evm().store.pending().unwrap().len(), 0);
}

#[tokio::test(start_paused = true)]
async fn the_oracle_must_work_for_this_deployment() {
    let test = evm();
    let config = test.chain().oracle("GET", "/evm/config", &json!(null)).unwrap().1;
    for (field, value) in [
        ("chainId", json!(1)),
        ("chainId", json!("31337")),
        ("address", json!(test.token)),
        ("address", json!("0x1")),
        ("version", json!("0.2.0")),
        ("version", json!(1)),
        ("tokens", json!([{ "symbol": "TEST" }])),
        ("tokens", json!(null)),
    ] {
        let mut other = config.clone();
        other[field] = value.clone();
        test.break_down("/evm/config", Trouble::Answer(200, other));
        test.say(1, 7, GROUP, "/ecf 1 TEST").await;
        assert_eq!(test.last("sendMessage"), USAGE, "{field}: {value}");
    }
    test.break_down("/evm/config", Trouble::Answer(200, json!([])));
    test.say(1, 7, GROUP, "/ecf 1 TEST").await;
    assert_eq!(test.last("sendMessage"), USAGE);
    test.repair();
    test.say(1, 7, GROUP, "/ecf 1 TEST").await;
    assert_eq!(test.last("sendMessage"), CREATED);
    let requests = test.http.requests.lock().unwrap();
    let mut oracle = requests.iter().filter(|request| request.url.starts_with(ORACLE));
    let token = ("authorization".to_string(), "Bearer oracle token".to_string());
    assert!(oracle.all(|request| request.headers.contains(&token)));
    let mut nodes = requests.iter().filter(|request| request.url.starts_with(NODE));
    assert!(nodes.all(|request| !request.headers.contains(&token)), "the token is only for the oracle");
}

#[tokio::test(start_paused = true)]
async fn an_invitation_opens_a_private_game_to_one_player() {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf 5 TEST 3 private").await;
    test.settle().await;
    let id = test.game_id();
    let refusal = "Only the creator can invite a Telegram ID to an open private game. Use /invite GAME_ID TELEGRAM_ID.";
    let wrong = [
        format!("/einvite {id}"),
        "/einvite".into(),
        format!("/einvite {} 8", "0x12"),
        format!("/einvite {id} bob"),
        format!("/einvite {id} 0"),
        // Telegram shares this account between many people.
        format!("/einvite {id} 1087968824"),
        format!("/einvite 0x{} 8", "11".repeat(32)),
    ];
    for (update, text) in (2..).zip(&wrong) {
        test.say(update, 7, GROUP, text).await;
        assert_eq!(test.last("sendMessage"), refusal, "{text}");
    }
    test.say(10, 8, GROUP, &format!("/einvite {id} 8")).await;
    assert_eq!(test.last("sendMessage"), refusal, "only the creator invites");
    let answers = [
        Trouble::Silence,
        Trouble::Answer(400, json!({ "error": "no" })),
        Trouble::Answer(200, json!({ "deadline": "5", "signature": "0x12" })),
        Trouble::Answer(200, json!({ "signature": "0x12" })),
    ];
    for trouble in answers {
        test.break_down("/evm/private-join", trouble.clone());
        test.say(11, 7, GROUP, &format!("/einvite {id} 8")).await;
        assert_eq!(test.last("sendMessage"), refusal, "{trouble:?}");
    }
    test.repair();
    test.press(12, 8, (GROUP, FIRST), &data("j", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    // A game ID means the same in capital letters.
    test.say(13, 7, GROUP, &format!("/einvite 0x{} 8", id.to_string()[2..].to_uppercase())).await;
    assert!(test.last("sendMessage").starts_with("Invitation saved for five minutes."));
    test.press(14, 8, (GROUP, FIRST), &data("j", &id)).await;
    test.settle().await;
    assert_eq!((test.phase("14"), test.chain().state.games[&id].participants.len()), (Done, 2));
}

#[tokio::test(start_paused = true)]
async fn a_player_gets_the_stake_back_when_the_time_is_over() {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf 5 TEST 3").await;
    test.settle().await;
    let (id, at) = (test.game_id(), (GROUP, FIRST));
    test.press(2, 8, at, &data("j", &id)).await;
    test.settle().await;
    assert_eq!(test.balance(8), 15 * ONE);
    test.press(3, 8, at, &data("r", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    let month_later = test.chain().time + 30 * 86_400;
    test.chain().move_to(month_later);
    // Only the creator closes a game.
    test.press(4, 8, at, &data("c", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    test.press(5, 8, at, &data("r", &id)).await;
    assert_eq!((test.last("answerCallbackQuery"), test.phase("5")), (String::new(), New));
    test.settle().await;
    assert_eq!((test.phase("5"), test.balance(8), test.balance(7)), (Done, 20 * ONE, 15 * ONE));
}

#[tokio::test(start_paused = true)]
async fn a_button_works_only_when_the_game_allows_it() {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf 5 TEST 3").await;
    test.settle().await;
    let id = test.game_id();
    let at = (GROUP, FIRST);
    let wrong = [
        "evm:j:",
        "evm:j:AAAA",
        "evm:q:7ffpUMSAxLQE3qXDW6LwlvxnMIu4B1UuKBqlUkdKMQ4",
        "evm:j:!!",
        &data("j", &id),
        &data("r", &id),
        &data("c", &id),
        &data("c", &B256::ZERO),
    ];
    for (update, button) in (2..).zip(wrong) {
        let user = 7;
        test.press(update, user, at, button).await;
        assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE, "{button}");
    }
    assert!(test.tg.calls("answerCallbackQuery").iter().all(|call| call["show_alert"] == true));
    test.press(20, 8, at, &data("j", &id)).await;
    assert_eq!((test.last("answerCallbackQuery"), test.phase("20")), (String::new(), New));
    // The wallet is busy now, and Telegram can deliver the press again.
    test.press(20, 8, at, &data("j", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), "");
    test.press(21, 8, at, &data("j", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    test.break_down("eth_call", Trouble::Silence);
    test.press(22, 9, at, &data("j", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    test.repair();
    test.sql("evm.sqlite", &format!("INSERT INTO invitations VALUES ('{id}', '9', 'broken')"));
    test.press(23, 9, at, &data("j", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE);
    test.press(24, 136_817_688, at, &data("j", &id)).await;
    assert_eq!(test.last("answerCallbackQuery"), UNAVAILABLE, "many people share this account");
}
