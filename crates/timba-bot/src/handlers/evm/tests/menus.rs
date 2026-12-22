//! The menus for a new game, when messages get lost or come late.

use std::time::Duration;

use alloy_primitives::U256;
use serde_json::{json, Value};

use crate::handlers::evm;
use crate::handlers::evm::testing::{evm, message, message_of, TestEvm, Trouble, FIRST, GROUP};
use crate::router::route;
use crate::store::evm::ActionPhase::New;
use crate::telegram::LINE_LIMIT;

const CUSTOM: usize = 4;
const CANCEL: usize = 5;
const MENU: (i64, i64) = (GROUP, FIRST);

/// The first menu of a coinflip of user 7 in the group.
async fn opened() -> TestEvm {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf").await;
    test
}

fn setup(test: &TestEvm) -> Value {
    serde_json::from_str(&test.evm().store.setup("1").unwrap().unwrap()).unwrap()
}

fn button(generation: u64, index: usize) -> String {
    format!("evs:1:{generation}:{index}")
}

/// A reply of user 7 to a message.
async fn answer(test: &TestEvm, update: u64, question: i64, text: &str) -> bool {
    let mut reply = message(update, 7, GROUP, text);
    reply["reply_to_message"] = message_of(question, 99, GROUP, "?");
    evm::message(&test.ctx(json!({ "update_id": update, "message": reply }))).await.unwrap()
}

/// Telegram does not take the next edit of a text, and no repetition of it.
fn lose_edit(test: &TestEvm) {
    for _ in 0..4 {
        test.tg.refuse("editMessageText", 500, "Internal Server Error");
    }
}

#[tokio::test(start_paused = true)]
async fn a_lost_edit_is_repeated_and_not_done_twice() {
    let test = opened().await;
    lose_edit(&test);
    test.press(2, 7, MENU, &button(1, 1)).await;
    let failed = "Unable to continue. Check the amount, players and wallet balance.";
    assert_eq!(test.last("answerCallbackQuery"), failed);
    assert_eq!((&setup(&test)["generation"], &setup(&test)["pendingPreviousGeneration"]), (&json!(2), &json!(1)));
    // The user still sees the first menu. Any of its buttons shows the current one.
    test.press(3, 7, MENU, &button(1, 3)).await;
    assert_eq!(test.last("answerCallbackQuery"), "");
    let shown = setup(&test);
    assert_eq!(
        (&shown["amount"], &shown["screen"], &shown["generation"]),
        (&json!("0.2"), &json!("players"), &json!(2))
    );
    assert_eq!(shown.get("pendingPreviousGeneration"), None);
    test.press(4, 7, MENU, &button(1, 3)).await;
    assert_eq!(test.last("answerCallbackQuery"), "This setup is unavailable.");
}

#[tokio::test(start_paused = true)]
async fn a_press_on_the_new_menu_proves_that_it_arrived() {
    let test = opened().await;
    lose_edit(&test);
    test.press(2, 7, MENU, &button(1, 0)).await;
    test.press(3, 7, MENU, &button(2, 0)).await;
    assert_eq!(setup(&test)["screen"], "confirm");
    test.press(4, 7, MENU, &button(1, 0)).await;
    assert_eq!(test.last("answerCallbackQuery"), "This setup is unavailable.");
}

#[tokio::test(start_paused = true)]
async fn an_edit_that_changed_nothing_worked() {
    let test = opened().await;
    test.tg.refuse("editMessageText", 400, "Bad Request: message is not modified");
    test.press(2, 7, MENU, &button(1, 0)).await;
    assert_eq!(test.last("answerCallbackQuery"), "");
    assert_eq!(setup(&test).get("pendingPreviousGeneration"), None);
}

#[tokio::test(start_paused = true)]
async fn a_command_that_arrives_again_shows_its_menu() {
    let test = evm();
    lose_edit(&test);
    test.say(1, 7, GROUP, "/ecf").await;
    assert_eq!(setup(&test)["pendingPreviousGeneration"], 0);
    let edits = test.texts("editMessageText").len();
    test.say(1, 7, GROUP, "/ecf").await;
    assert_eq!(setup(&test).get("pendingPreviousGeneration"), None);
    test.say(1, 7, GROUP, "/ecf").await;
    assert_eq!(test.texts("editMessageText").len(), edits + 1, "the menu is there already");
    assert_eq!(setup(&test)["message"], FIRST);
    // A cancelled menu stays cancelled.
    lose_edit(&test);
    test.press(2, 7, MENU, &button(1, CANCEL)).await;
    assert_eq!(setup(&test)["done"], true);
    test.say(1, 7, GROUP, "/ecf").await;
    test.sql("evm.sqlite", "UPDATE setups SET body = json_set(body, '$.pendingPreviousGeneration', 0)");
    let edits = test.texts("editMessageText").len();
    test.say(1, 7, GROUP, "/ecf").await;
    assert_eq!(test.texts("editMessageText").len(), edits);
}

#[tokio::test(start_paused = true)]
async fn a_menu_belongs_to_its_creator_and_message() {
    let test = opened().await;
    for (user, at, data) in [
        (8, MENU, button(1, 0)),
        (7, (GROUP, FIRST + 1), button(1, 0)),
        (7, (7, FIRST), button(1, 0)),
        (7, MENU, button(2, 0)),
        (7, MENU, "evs:1:x:0".into()),
        (7, MENU, "evs:9:1:0".into()),
    ] {
        test.press(2, user, at, &data).await;
        assert_eq!(test.last("answerCallbackQuery"), "This setup is unavailable.", "{user} {at:?} {data}");
    }
    for index in ["99", "x", "-1"] {
        test.press(3, 7, MENU, &format!("evs:1:1:{index}")).await;
        let failed = "Unable to continue. Check the amount, players and wallet balance.";
        assert_eq!(test.last("answerCallbackQuery"), failed);
    }
    assert_eq!(setup(&test)["generation"], 1);
}

#[tokio::test(start_paused = true)]
async fn a_message_that_waited_too_long_changes_no_setup() {
    let test = opened().await;
    test.press(2, 7, MENU, &button(1, CUSTOM)).await;
    let answers = |from: u64, to: i64| {
        let mut answer = message(10, from, GROUP, "5");
        answer["reply_to_message"] = message_of(to, 99, GROUP, "?");
        test.ctx(json!({ "update_id": 10, "message": answer }))
    };
    let mut photo = message(11, 7, GROUP, "");
    photo.as_object_mut().unwrap().remove("text");
    let late = [
        (answers(7, FIRST + 1), true),
        (test.said(12, 7, GROUP, "/ecf 5 TEST"), true),
        (test.said(13, 7, GROUP, "/invite 0x12 8"), true),
        (answers(8, FIRST + 1), false),
        (answers(7, FIRST), false),
        (test.said(14, 7, GROUP, "5"), false),
        (test.ctx(json!({ "update_id": 11, "message": photo })), false),
    ];
    let (before, shown) = (setup(&test), test.tg.methods().len());
    tokio::time::advance(LINE_LIMIT + Duration::from_secs(1)).await;
    for (ctx, is_told) in &late {
        let sent = test.texts("sendMessage").len();
        route(ctx).await;
        assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
        let told = &test.texts("sendMessage")[sent..];
        assert_eq!(told.len(), usize::from(*is_told), "{told:?}");
        assert!(told.iter().all(|text| text.contains("so it skipped this")), "{told:?}");
    }
    assert_eq!((setup(&test), test.tg.methods().len()), (before, shown + 3));
    // Nobody knows what this answers. The text about it changes nothing either.
    test.sql("evm.sqlite", "DROP TABLE setups");
    route(&late[4].0).await;
    assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
    assert_eq!(test.tg.methods().len(), shown + 4);
}

#[tokio::test(start_paused = true)]
async fn typed_values_are_checked() {
    let test = opened().await;
    test.press(2, 7, MENU, &button(1, CUSTOM)).await;
    let question = FIRST + 1;
    let asked = test.tg.calls("sendMessage").pop().unwrap();
    assert_eq!(asked["reply_markup"]["force_reply"], true);
    for (update, text) in (10..).zip(["0.099999", "abc", "", "0.1000001", "$5"]) {
        assert!(answer(&test, update, question, text).await, "{text}");
        assert_eq!(test.last("sendMessage"), "Invalid value. Reply to the prompt again.");
    }
    // Somebody else, another message, and a plain message.
    let mut other = message(20, 8, GROUP, "5");
    other["reply_to_message"] = message_of(question, 99, GROUP, "?");
    assert!(!evm::message(&test.ctx(json!({ "update_id": 20, "message": other }))).await.unwrap());
    assert!(!answer(&test, 21, FIRST, "5").await);
    assert!(!test.say(22, 7, GROUP, "5").await);
    assert!(answer(&test, 23, question, " 0.10 ").await);
    assert_eq!((&setup(&test)["amount"], &setup(&test)["screen"]), (&json!("0.1"), &json!("players")));
    assert!(!answer(&test, 24, question, "5").await, "the question has its answer");
    test.press(25, 7, MENU, &button(2, place(&test, "gcp|"))).await;
    assert_eq!(test.last("sendMessage"), "Reply with the maximum number of players (up to 100).");
    for (update, text) in (30..).zip(["1", "101", "0", "-2", "5.5", "99999999999"]) {
        assert!(answer(&test, update, question + 6, text).await, "{text}");
        assert_eq!(test.last("sendMessage"), "Invalid value. Reply to the prompt again.", "{text}");
    }
    assert!(answer(&test, 40, question + 6, "100").await);
    let shown = setup(&test);
    assert_eq!(
        (&shown["players"], &shown["minPlayers"], &shown["screen"]),
        (&json!(100), &json!(2), &json!("confirm"))
    );
    assert_eq!((shown.get("prompt"), shown.get("input")), (None, None));
}

/// The place of the button with this action in the current menu.
fn place(test: &TestEvm, action: &str) -> usize {
    let actions = setup(test)["actions"].as_array().unwrap().clone();
    actions.iter().position(|other| other.as_str().unwrap().starts_with(action)).unwrap()
}

#[tokio::test(start_paused = true)]
async fn a_user_can_go_back_to_the_amounts() {
    let test = opened().await;
    test.press(2, 7, MENU, &button(1, 1)).await;
    test.press(3, 7, MENU, &button(2, place(&test, "back_to_amounts"))).await;
    assert_eq!((&setup(&test)["screen"], &setup(&test)["generation"]), (&json!("amount"), &json!(3)));
    test.press(4, 7, MENU, &button(3, 0)).await;
    assert_eq!((&setup(&test)["screen"], &setup(&test)["amount"]), (&json!("players"), &json!("0.1")));
}

#[tokio::test(start_paused = true)]
async fn a_giveaway_can_have_one_player() {
    let test = evm();
    test.say(1, 7, GROUP, "/egiveaway").await;
    test.press(2, 7, MENU, &button(1, 0)).await;
    test.press(3, 7, MENU, &button(2, place(&test, "gcp|"))).await;
    assert!(answer(&test, 4, FIRST + 1, "0").await);
    assert_eq!(setup(&test)["screen"], "players");
    assert!(answer(&test, 5, FIRST + 1, "1").await);
    let shown = setup(&test);
    assert_eq!((&shown["players"], &shown["minPlayers"]), (&json!(1), &json!(1)));
}

/// The confirm menu of a coinflip for 0.2 TEST.
async fn ready() -> TestEvm {
    let test = opened().await;
    test.press(2, 7, MENU, &button(1, 1)).await;
    test.press(3, 7, MENU, &button(2, 0)).await;
    assert_eq!(setup(&test)["screen"], "confirm");
    test
}

#[tokio::test(start_paused = true)]
async fn a_menu_makes_one_game() {
    let mut test = ready().await;
    // The menus outlive a restart.
    test.restart();
    test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    test.press(4, 7, MENU, &button(3, 0)).await;
    assert_eq!((test.last("answerCallbackQuery"), test.phase("setup:1")), (String::new(), New));
    test.press(5, 7, MENU, &button(3, 0)).await;
    assert_eq!(test.last("answerCallbackQuery"), "This setup is unavailable.");
    // The process ended before it knew that the menu had done its work.
    test.sql("evm.sqlite", "UPDATE setups SET body = json_set(body, '$.done', json('false'))");
    test.settle().await;
    test.press(6, 7, MENU, &button(3, 0)).await;
    test.settle().await;
    assert_eq!((test.chain().state.games.len(), &setup(&test)["done"]), (1, &json!(true)));
}

#[tokio::test(start_paused = true)]
async fn a_game_that_the_wallet_cannot_pay_stays_a_menu() {
    let test = ready().await;
    let failed = "Unable to continue. Check the amount, players and wallet balance.";
    let (token, owner) = (test.token, test.wallet_of(7));
    let refused = |test: &TestEvm| {
        assert_eq!(test.last("answerCallbackQuery"), failed);
        assert!(test.evm().store.action("setup:1").unwrap().is_none());
        assert_eq!(setup(test).get("done"), None);
    };
    test.chain().state.balances.insert((token, owner), U256::from(199_999));
    test.press(4, 7, MENU, &button(3, 0)).await;
    refused(&test);
    test.break_down("eth_call", Trouble::Silence);
    test.press(5, 7, MENU, &button(3, 0)).await;
    refused(&test);
    test.repair();
    test.chain().state.balances.insert((token, owner), U256::from(200_000));
    // Another action of this wallet comes first.
    test.say(6, 7, GROUP, "/ecf 0.1 TEST").await;
    test.press(7, 7, MENU, &button(3, 0)).await;
    refused(&test);
    test.settle().await;
    test.chain().state.balances.insert((token, owner), U256::from(200_000));
    test.press(8, 7, MENU, &button(3, 0)).await;
    assert_eq!((test.last("answerCallbackQuery"), test.phase("setup:1")), (String::new(), New));
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_menu_is_an_error() {
    let test = opened().await;
    test.sql("evm.sqlite", "UPDATE setups SET body = json_set(body, '$.screen', 'moon')");
    let press = json!({ "update_id": 2, "callback_query": {
        "id": "1", "from": { "id": 7, "is_bot": false, "first_name": "A" }, "chat_instance": "1", "data": "x",
        "message": message_of(FIRST, 99, GROUP, "menu"),
    }});
    let error = evm::press(&test.ctx(press), "evs:1:1:0").await.unwrap_err();
    assert_eq!(error.to_string(), "a game setup is unreadable");
}
