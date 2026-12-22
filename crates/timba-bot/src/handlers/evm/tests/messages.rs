//! The messages of games and the notices about actions.

use std::time::Duration;

use alloy_primitives::{Address, U256};
use parity::evm::Fate;
use serde_json::json;
use timba_runtime::time::now_ms;
use timba_runtime::Shutdown;

use crate::handlers::evm::actions::data;
use crate::handlers::evm::testing::{before_start, evm, TestEvm, Trouble, FIRST, GROUP, ONE};
use crate::handlers::evm::{cards, start};
use crate::jobs::Jobs;
use crate::store::evm::ActionPhase::Done;

/// A game with one player and its message.
async fn game() -> TestEvm {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf 5 TEST 3").await;
    test.settle().await;
    test
}

fn edits(test: &TestEvm) -> usize {
    test.texts("editMessageText").len()
}

/// Milliseconds until the bot looks at the game again.
fn wait(test: &TestEvm) -> i64 {
    next_check(test) - now_ms()
}

fn next_check(test: &TestEvm) -> i64 {
    let database = rusqlite::Connection::open(test.dir.path().join("evm.sqlite")).unwrap();
    database.query_row("SELECT next_check FROM game_messages", [], |row| row.get(0)).unwrap()
}

#[tokio::test(start_paused = true)]
async fn a_game_that_can_change_is_checked_again_soon() {
    let test = game().await;
    assert_eq!(edits(&test), 1);
    assert!((0..=2_000).contains(&wait(&test)), "{}", wait(&test));
    test.show().await;
    assert_eq!(edits(&test), 1, "nothing changed");
    // Without a due message the bot asks nobody.
    let asked = test.http.requests.lock().unwrap().len();
    cards::run(test.app.clone(), Shutdown::default()).await.unwrap();
    assert_eq!(test.http.requests.lock().unwrap().len(), asked);
    let id = test.game_id();
    test.press(2, 8, (GROUP, FIRST), &data("j", &id)).await;
    test.settle().await;
    test.chain().results_are_late = true;
    test.chain().complete(&id).unwrap();
    test.show().await;
    assert!(test.last("editMessageText").contains("Status: Completed\nGame: "));
    assert!((0..=2_000).contains(&wait(&test)), "the winner comes later");
    test.chain().results_are_late = false;
    test.show().await;
    let winner = test.wallet_of(8);
    assert!(test.last("editMessageText").contains(&format!("\nWinner: {winner}\nPrize: 9.5 TEST\nGame: ")));
    assert!((3_590_000..=3_600_000).contains(&wait(&test)));
    let last = test.tg.calls("editMessageText").pop().unwrap();
    assert_eq!(last["reply_markup"]["inline_keyboard"].as_array().unwrap().len(), 1, "only the link stays");
}

#[tokio::test(start_paused = true)]
async fn an_answer_without_a_winner_is_no_end() {
    let test = game().await;
    let id = test.game_id();
    test.chain().complete(&id).unwrap();
    let path = format!("/evm/games/{id}");
    for event in [
        json!({ "kind": "completed" }),
        json!({ "kind": "completed", "winner": "someone", "prize": "5" }),
        json!({ "kind": "completed", "winner": test.wallet_of(8), "prize": 5 }),
        json!({ "kind": "closed", "winner": test.wallet_of(8), "prize": "5" }),
    ] {
        test.break_down(&path, Trouble::Answer(200, json!({ "events": [{ "event": event }] })));
        test.show().await;
        assert!(!test.last("editMessageText").contains("Winner"), "{event}");
        assert!((0..=2_000).contains(&wait(&test)));
    }
    for trouble in [Trouble::Silence, Trouble::Answer(200, json!({})), Trouble::Answer(404, json!({}))] {
        test.break_down(&path, trouble.clone());
        test.show().await;
        assert!((28_000..=30_000).contains(&wait(&test)), "{trouble:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn trouble_with_one_game_waits_half_a_minute() {
    let test = game().await;
    let before = edits(&test);
    test.break_down("eth_call", Trouble::Silence);
    test.show().await;
    assert!((28_000..=30_000).contains(&wait(&test)));
    test.repair();
    // The oracle took the token from its list.
    let tokens = std::mem::take(&mut test.chain().tokens);
    test.chain().add_token("OTHER", 0, U256::from(1));
    test.show().await;
    assert!((28_000..=30_000).contains(&wait(&test)));
    assert_eq!(edits(&test), before);
    test.chain().tokens = tokens;
    test.sql("evm.sqlite", "INSERT INTO game_messages VALUES ('0x12', 5, 5, '', '7', 0)");
    let owner = test.wallet_of(8);
    let id = test.game_id();
    test.chain().state.games[&id].participants.push(owner);
    test.show().await;
    assert_eq!(edits(&test), before + 1, "a message without a game does not stop the others");
}

#[tokio::test(start_paused = true)]
async fn without_the_oracle_the_messages_stay() {
    let test = game().await;
    test.break_down("/evm/config", Trouble::Silence);
    test.show().await;
    assert_eq!(next_check(&test), 0, "the next turn looks again");
}

#[tokio::test(start_paused = true)]
async fn a_message_that_telegram_does_not_change_is_left_alone() {
    let test = evm();
    test.say(1, 7, GROUP, "/ecf 5 TEST 3").await;
    test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    test.settle().await;
    test.show().await;
    assert_eq!(edits(&test), 1);
    // After an outage of Telegram the bot tries again.
    let id = test.game_id();
    let owner = test.wallet_of(8);
    test.chain().state.games[&id].participants.push(owner);
    for _ in 0..4 {
        test.tg.refuse("editMessageText", 500, "Internal Server Error");
    }
    test.show().await;
    assert!((0..=30_000).contains(&wait(&test)));
    let before = edits(&test);
    test.show().await;
    assert_eq!(edits(&test), before + 1);
    assert!(test.last("editMessageText").contains(&owner.to_string()));
}

#[tokio::test(start_paused = true)]
async fn a_message_has_the_exact_stake() {
    let test = evm();
    let (token, owner) = (test.token, test.wallet_of(7));
    test.chain().state.give(token, owner, U256::from(1_300 * ONE));
    test.say(1, 7, GROUP, "/ecf 1299.99 TEST 3").await;
    test.settle().await;
    let text = test.last("editMessageText");
    assert!(text.contains("• 1,299.99 TEST</b>") && text.contains("\nPrize pool: 1.2k TEST\n"), "{text}");
}

#[tokio::test(start_paused = true)]
async fn a_message_names_ten_players() {
    let test = game().await;
    let id = test.game_id();
    {
        let mut chain = test.chain();
        let game = &mut chain.state.games[&id];
        game.maxPlayers = 50;
        game.participants = (1..=12).map(Address::repeat_byte).collect();
    }
    test.show().await;
    let text = test.last("editMessageText");
    assert!(text.contains(&Address::repeat_byte(10).to_string()));
    assert!(!text.contains(&Address::repeat_byte(11).to_string()));
}

#[tokio::test(start_paused = true)]
async fn a_notice_reaches_the_user_once() {
    let test = game().await;
    let id = test.game_id();
    test.chain().fates = vec![Fate::Land, Fate::Fail];
    test.press(2, 8, (GROUP, FIRST), &data("j", &id)).await;
    // Telegram answers nothing useful the first time.
    test.tg.refuse("sendMessage", 500, "Internal Server Error");
    test.settle().await;
    let notice = "Your Anvil join could not complete. Use /balance to check your wallet and try the game button again.";
    let told = |test: &TestEvm| test.tg.calls("sendMessage").iter().filter(|call| call["text"] == notice).count();
    assert_eq!(told(&test), 1);
    test.show().await;
    test.show().await;
    assert_eq!(told(&test), 2);
    assert_eq!(test.tg.calls("sendMessage").pop().unwrap()["chat_id"], 8, "in the private chat of the user");
    // The user blocked the bot.
    test.chain().fates = vec![Fate::Fail];
    test.press(3, 8, (GROUP, FIRST), &data("j", &id)).await;
    test.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
    test.settle().await;
    test.show().await;
    assert_eq!(told(&test), 3);
}

#[tokio::test(start_paused = true)]
async fn a_stop_ends_the_work_on_messages() {
    let test = game().await;
    test.sql("evm.sqlite", "UPDATE game_messages SET next_check = 0");
    let shutdown = Shutdown::default();
    shutdown.trigger();
    let asked = test.http.requests.lock().unwrap().len();
    cards::run(test.app.clone(), shutdown).await.unwrap();
    assert_eq!(test.http.requests.lock().unwrap().len(), asked);
}

#[tokio::test(start_paused = true)]
async fn a_stop_does_not_wait_for_the_other_messages() {
    let test = game().await;
    let id = test.game_id();
    let row = |message: i64| format!("INSERT INTO game_messages VALUES ('{id}', {GROUP}, {message}, '', '7', 0);");
    test.sql("evm.sqlite", &format!("UPDATE game_messages SET body = '', next_check = 0; {}", row(5)));
    let before = edits(&test);
    test.tg.delay("editMessageText", Duration::from_secs(2));
    let shutdown = Shutdown::default();
    let stop = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        shutdown.trigger();
    };
    tokio::join!(cards::run(test.app.clone(), shutdown.clone()), stop).0.unwrap();
    assert_eq!(edits(&test), before + 1);
}

/// The two jobs work next to each other, every two seconds.
#[tokio::test(start_paused = true)]
async fn the_jobs_play_a_game_without_help() {
    let test = before_start(|_| ());
    let shutdown = Shutdown::default();
    let jobs = Jobs::new(test.app.tasks.clone(), shutdown.clone());
    start(&test.app, &jobs, &shutdown).unwrap();
    assert!(start(&test.app, &jobs, &shutdown).is_err(), "they run once");
    test.say(1, 7, GROUP, "/ecf 5 TEST 3").await;
    for _ in 0..8 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        test.chain().mine(2);
    }
    assert_eq!((test.phase("1"), test.balance(7)), (Done, 15 * ONE));
    assert!(test.last("editMessageText").contains("• 1/3 p"));
    shutdown.trigger();
}
