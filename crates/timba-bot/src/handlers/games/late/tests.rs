use std::time::Duration;

use serde_json::{json, Value};
use timba_protocol::contracts::ContractVersion;
use timba_runtime::time::now_ms;

use super::super::testing::GROUP;
use super::super::tests::{
    break_rpc, coinflip, game, giveaway, press_join, pressed, said, table, table_of, toasts, FIRST, SEND_TRIES,
};
use super::super::{setup_press, start};
use super::*;
use crate::games::testing::{Fate, Table};
use crate::setup::{Press, Step};
use crate::telegram::MessageRef;
use crate::testing::FakeTelegram;
use crate::wallet::testing::refusal;

mod limits;
mod moves;

/// A chat that follows all public games.
const FEED: i64 = -200;
const INTERRUPTED: &str = "❌ Game creation was interrupted. Please try again.";
const CREATION_FAILED: &str = "❌ Game creation failed. Please try again.";

/// The ways in which Telegram does not take a message now.
const TROUBLES: [fn(&FakeTelegram, &str); 3] = [
    |tg, method| tg.answer(method, Err(TgError::NoAnswer { method: method.into(), reason: "reset".into() })),
    |tg, method| tg.refuse(method, 502, "Bad Gateway"),
    |tg, method| tg.limit(method, 100),
];

/// From now on, every call to these methods has this trouble.
fn disturb(table: &Table, trouble: fn(&FakeTelegram, &str), methods: &[&str]) {
    for method in methods {
        (0..100).for_each(|_| trouble(&table.test.tg, method));
    }
}

/// Telegram takes the next message, which is the one before a new game, whatever comes after it.
fn placeholder_works(table: &Table) {
    let message = json!({ "message_id": FIRST, "date": 1, "chat": { "id": GROUP, "type": "supergroup" } });
    table.test.tg.answer("sendMessage", Ok(json!({ "ok": true, "result": message })));
}

/// Telegram works again. Forgets the calls until now.
fn recover(table: &Table) {
    table.test.tg.recover();
    table.test.tg.take_calls();
}

/// The next round after the limits of all chats.
async fn round(table: &Table) {
    table.wait(Duration::from_secs(100)).await;
    round_now(table).await;
}

async fn round_now(table: &Table) {
    catch_up(table.test.app.clone(), Shutdown::new()).await.unwrap();
    table.idle().await;
}

/// The chats that miss the state of a game.
fn missing(table: &Table) -> Vec<i64> {
    let late = table.test.app.stores.games.late_chats(0).unwrap();
    late.into_iter().map(|late| late.chat_id).collect()
}

/// The methods, the chats and the texts of the calls since the last time.
fn calls(table: &Table) -> Vec<(String, i64, String)> {
    let text = |call: &Value| {
        let text = [&call["text"], &call["caption"], &call["media"]["caption"]].into_iter().find_map(Value::as_str);
        text.unwrap_or_default().to_string()
    };
    let calls = table.test.tg.take_calls().into_iter();
    calls.map(|(method, call)| (method, call["chat_id"].as_i64().unwrap_or_default(), text(&call))).collect()
}

/// The only call since the last time. Its text must contain this one.
fn only_call(table: &Table, text: &str) -> (String, i64) {
    let [(method, chat_id, found)] = <[_; 1]>::try_from(calls(table)).unwrap();
    assert!(found.contains(text), "{found}");
    (method, chat_id)
}

/// A public coinflip of user 7 in the group, for up to 3 players.
async fn open_game(table: &Table) -> Address {
    coinflip(&said(table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    game(table)
}

fn follow_public_games(table: &Table, chat_id: i64) {
    let change = |settings: &mut crate::store::chats::GameSettings| settings.global_public_game_feed = Some(true);
    table.test.app.stores.chats.update_game_settings(chat_id, 1, change).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_chat_gets_a_missed_state_later_and_no_new_message() {
    for trouble in TROUBLES {
        for restarts in [false, true] {
            let mut table = table();
            let game = open_game(&table).await;
            disturb(&table, trouble, &["editMessageCaption", "sendVideo", "sendMessage"]);
            press_join(&table, 8, GROUP, FIRST + 1, &game).await;
            assert_eq!(missing(&table), [GROUP]);
            // Each try is one edit.
            table.test.tg.take_calls();
            round(&table).await;
            assert_eq!(only_call(&table, "2/3 players"), ("editMessageCaption".into(), GROUP));
            recover(&table);
            if restarts {
                table.test.restart();
            }
            round(&table).await;
            assert_eq!(only_call(&table, "2/3 players"), ("editMessageCaption".into(), GROUP));
            assert!(missing(&table).is_empty());
            round(&table).await;
            assert!(calls(&table).is_empty());
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_chat_that_follows_public_games_gets_a_missed_one_once() {
    for trouble in TROUBLES {
        let mut table = table();
        follow_public_games(&table, FEED);
        // The message in the group comes first.
        table.test.tg.answer(
            "sendVideo",
            Ok(json!({ "ok": true, "result": {
                "message_id": FIRST + 1, "date": 1, "chat": { "id": GROUP, "type": "supergroup" },
            }})),
        );
        disturb(&table, trouble, &["sendVideo"]);
        let game = open_game(&table).await;
        assert_eq!(missing(&table), [FEED]);
        recover(&table);
        table.test.restart();
        round(&table).await;
        assert_eq!(only_call(&table, "1/3 players"), ("sendVideo".into(), FEED));
        round(&table).await;
        assert!(calls(&table).is_empty() && missing(&table).is_empty());
        press_join(&table, 8, GROUP, FIRST + 1, &game).await;
        let edits =
            calls(&table).into_iter().filter(|(method, _, text)| method.starts_with("edit") && text.contains("2/3"));
        assert_eq!(edits.count(), 2, "the message in the other chat goes on too");
    }
}

/// Two players of another app fill the game, and the oracle picks the winner.
async fn finish(table: &Table, game: &Address) {
    for name in ["ann", "eve"] {
        table.join_outside(game, &table.stranger(name));
    }
    let (_, signature) = table.chain().settle(game).unwrap();
    let completed = games::CompletedGame { game: game.to_base58(), signature };
    drop(games::completed(&table.test.app, completed).await);
    table.idle().await;
}

#[tokio::test(start_paused = true)]
async fn a_chat_that_got_a_game_during_its_end_sees_the_end_later() {
    let table = table();
    let game = open_game(&table).await;
    let app = &table.test.app;
    let open = games::view(app, &game).await.unwrap().unwrap();
    recover(&table);
    // The first edit is for the group, and the second one for the chat that is late.
    table.test.tg.answer("editMessageMedia", Ok(json!({ "ok": true, "result": true })));
    disturb(&table, TROUBLES[2], &["editMessageMedia"]);
    table.test.tg.delay("sendVideo", Duration::from_secs(9));
    let (introduced, ()) = tokio::join!(introduce(app, &open, FEED, None), async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        finish(&table, &game).await;
    });
    assert!(introduced.is_err());
    assert_eq!(missing(&table), [FEED]);
    recover(&table);
    round(&table).await;
    let shown = calls(&table);
    assert_eq!((shown.len(), shown[0].0.as_str(), shown[0].1), (1, "editMessageMedia", FEED), "{shown:?}");
    assert!(missing(&table).is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_stop_after_the_message_of_a_game_loses_no_end() {
    // A chat that follows public games, and one where somebody opened the game from a list.
    for is_feed in [true, false] {
        let mut table = table();
        let game = open_game(&table).await;
        let app = table.test.app.clone();
        let open = games::view(&app, &game).await.unwrap().unwrap();
        if is_feed {
            miss(&table, &game, FEED, now_ms());
        }
        recover(&table);
        table.test.tg.answer("editMessageMedia", Ok(json!({ "ok": true, "result": true })));
        table.test.tg.hang("editMessageMedia");
        table.test.tg.delay("sendVideo", Duration::from_secs(9));
        let introduced = tokio::time::timeout(Duration::from_secs(60), introduce(&app, &open, FEED, None));
        let (introduced, ()) = tokio::join!(introduced, async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            finish(&table, &game).await;
        });
        assert!(introduced.is_err(), "the process ends before the chat sees the end");
        drop((app, open));
        recover(&table);
        table.test.restart();
        start(&table.test.app).unwrap();
        round(&table).await;
        let shown: Vec<_> = calls(&table).into_iter().map(|(method, chat_id, _)| (method, chat_id)).collect();
        assert_eq!(shown, ["editMessageMedia", "sendMessage"].map(|method| (method.to_string(), FEED)));
        assert!(missing(&table).is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn a_stop_during_the_end_of_a_game_loses_it_in_no_chat() {
    let mut table = table();
    let game = open_game(&table).await;
    recover(&table);
    table.test.tg.hang("editMessageMedia");
    let ended = tokio::time::timeout(Duration::from_secs(60), finish(&table, &game)).await;
    assert!(ended.is_err(), "the process ends before the chat sees the end");
    let games = rusqlite::Connection::open(table.test.dir.path().join("games.sqlite")).unwrap();
    let fee = games.query_row("SELECT completion_network_fee_lamports FROM games", [], |row| row.get(0));
    assert_eq!(fee, Ok(Some("5000".to_string())), "nobody looks at the game again");
    recover(&table);
    table.test.restart();
    start(&table.test.app).unwrap();
    round(&table).await;
    let shown: Vec<_> = calls(&table).into_iter().map(|(method, chat_id, _)| (method, chat_id)).collect();
    assert_eq!(shown, ["editMessageMedia", "sendMessage"].map(|method| (method.to_string(), GROUP)));
    assert!(missing(&table).is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_edit_from_before_the_end_does_not_stand_for_it() {
    let mut table = table();
    let game = open_game(&table).await;
    recover(&table);
    table.test.tg.delay("editMessageCaption", Duration::from_secs(90));
    table.test.tg.hang("editMessageMedia");
    join_without_an_end(&table, &game).await;
    table.join_outside(&game, &table.stranger("ann"));
    let (_, signature) = table.chain().settle(&game).unwrap();
    let completed = games::CompletedGame { game: game.to_base58(), signature };
    let ended = tokio::time::timeout(Duration::from_secs(60), games::completed(&table.test.app, completed)).await;
    assert!(ended.is_err(), "the process ends before the chat sees the end");
    assert_eq!(table.test.tg.calls("editMessageMedia").len(), 1, "the edit of the join is over");
    assert_eq!(missing(&table), [GROUP]);
    recover(&table);
    table.test.restart();
    start(&table.test.app).unwrap();
    round(&table).await;
    let methods: Vec<_> = calls(&table).into_iter().map(|(method, ..)| method).collect();
    assert_eq!((methods, missing(&table)), (vec!["editMessageMedia".into(), "sendMessage".into()], vec![]));
}

#[tokio::test(start_paused = true)]
async fn a_round_from_before_the_end_tells_who_won() {
    let table = table();
    let game = open_game(&table).await;
    recover(&table);
    // The round reads the open game, and then the chat misses who won it.
    let open = games::view(&table.test.app, &game).await.unwrap().unwrap();
    let winner = open.players[0].clone();
    let end = games::GameView { stage: Stage::Won { winner, prize: 5, signature: None }, ..open };
    table.test.app.states.games.board.draw(end);
    miss(&table, &game, GROUP, now_ms());
    round(&table).await;
    let methods: Vec<_> = calls(&table).into_iter().map(|(method, ..)| method).collect();
    assert_eq!((methods, missing(&table)), (vec!["editMessageMedia".into(), "sendMessage".into()], vec![]));
}

#[tokio::test(start_paused = true)]
async fn no_chat_waits_for_the_end_in_another_one() {
    let table = table();
    follow_public_games(&table, FEED);
    table.test.tg.limit("sendVideo", 3_000);
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    assert_eq!(missing(&table), [GROUP]);
    table.test.tg.limit("editMessageMedia", 9_000);
    let game = active_game(&table);
    finish(&table, &game).await;
    assert_eq!(missing(&table), [FEED, GROUP]);
    assert!(table.test.app.stores.games.active_games("7").unwrap().is_empty(), "the result is known");
    recover(&table);
    table.wait(Duration::from_secs(3_000)).await;
    round(&table).await;
    let shown: Vec<_> = calls(&table).into_iter().filter(|(_, chat_id, _)| *chat_id == GROUP).collect();
    assert!(shown[0].0 == "sendVideo" && shown.iter().any(|(_, _, text)| text.contains("🏆")), "{shown:?}");
}

/// The game of user 7, also when no chat has it yet.
fn active_game(table: &Table) -> Address {
    let active = table.test.app.stores.games.active_games("7").unwrap();
    games::parse_address(&active[0].game_address).unwrap()
}

/// A chat misses the state of a game since this time.
fn miss(table: &Table, game: &Address, chat_id: i64, since: i64) {
    table.test.app.stores.games.save_late_chat(&game.to_base58(), chat_id, since).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_limit_of_a_chat_ends_its_round() {
    let table = table();
    let first = open_game(&table).await;
    coinflip(&said(&table, 6, 7, GROUP, "/cf 6 TIMBA 3")).await.unwrap();
    table.idle().await;
    let second = game(&table);
    let calls_with = async |trouble: fn(&FakeTelegram, &str)| {
        miss(&table, &first, GROUP, now_ms());
        miss(&table, &second, GROUP, now_ms());
        recover(&table);
        trouble(&table.test.tg, "editMessageCaption");
        round(&table).await;
        let mut calls: Vec<_> = calls(&table).into_iter().map(|(method, chat_id, _)| (method, chat_id)).collect();
        calls.sort();
        calls
    };
    let (edit, send) = (("editMessageCaption".to_string(), GROUP), ("sendVideo".to_string(), FEED));
    miss(&table, &first, FEED, now_ms());
    assert_eq!(calls_with(TROUBLES[2]).await, [edit.clone(), send]);
    assert_eq!(missing(&table), [GROUP, GROUP], "the other chat has its game");
    // Another trouble can be about one message only.
    assert_eq!(calls_with(TROUBLES[1]).await, [edit.clone(), edit.clone()]);
    assert_eq!(missing(&table), [GROUP]);
    // Without trouble, a chat gets one message in each round.
    assert_eq!(calls_with(|_, _| ()).await, [edit]);
    assert_eq!(missing(&table), [GROUP]);
    // A game with nothing to show takes nobody's place.
    miss(&table, &Address([9; 32]), GROUP, 0);
    table.test.app.stores.games.save_late_chat("x", GROUP, 1).unwrap();
    table.test.tg.take_calls();
    round(&table).await;
    assert_eq!((calls(&table).len(), missing(&table)), (1, vec![]));
}

#[tokio::test(start_paused = true)]
async fn nobody_tries_for_ever() {
    let table = table();
    let game = open_game(&table).await;
    let day = 24 * 60 * 60 * 1000;
    for (chat_id, since) in [(GROUP, now_ms() - day + 60_000), (FEED, now_ms() - day - 1)] {
        miss(&table, &game, chat_id, since);
    }
    recover(&table);
    table.test.tg.refuse("editMessageCaption", 403, "Forbidden: bot was kicked");
    round(&table).await;
    assert_eq!(only_call(&table, "1/3 players"), ("editMessageCaption".into(), GROUP));
    assert!(missing(&table).is_empty(), "one chat refuses, and the other one waited for a day");
}

#[tokio::test(start_paused = true)]
async fn a_game_that_is_gone_or_over_needs_no_new_message() {
    let table = table();
    let game = open_game(&table).await;
    finish(&table, &game).await;
    recover(&table);
    miss(&table, &game, FEED, now_ms());
    miss(&table, &Address([9; 32]), FEED, now_ms());
    table.test.app.stores.games.save_late_chat("x", FEED, now_ms()).unwrap();
    round(&table).await;
    assert!(calls(&table).is_empty() && missing(&table).is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_game_that_nobody_can_read_stays_late() {
    let table = table();
    let game = open_game(&table).await;
    miss(&table, &game, GROUP, now_ms());
    recover(&table);
    break_rpc(&table, "getAccountInfo");
    round(&table).await;
    assert!(calls(&table).is_empty());
    assert_eq!(missing(&table), [GROUP]);
}

#[tokio::test(start_paused = true)]
async fn a_chat_gets_a_game_also_when_nobody_can_remember_it() {
    let table = table();
    let game = open_game(&table).await;
    table.sql("DROP TABLE late_game_messages");
    recover(&table);
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert!(calls(&table).iter().any(|(method, _, text)| method == "editMessageCaption" && text.contains("2/3")));
}

#[tokio::test(start_paused = true)]
async fn a_round_ends_when_the_bot_stops() {
    let table = table();
    let first = open_game(&table).await;
    coinflip(&said(&table, 6, 7, GROUP, "/cf 6 TIMBA 3")).await.unwrap();
    table.idle().await;
    let second = game(&table);
    miss(&table, &first, GROUP, now_ms());
    miss(&table, &second, GROUP, now_ms());
    recover(&table);
    let (app, stop) = (&table.test.app, Shutdown::new());
    table.test.tg.delay("editMessageCaption", Duration::from_secs(2));
    let (ended, ()) = tokio::join!(catch_up(app.clone(), stop.clone()), async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        stop.trigger();
    });
    ended.unwrap();
    assert_eq!((calls(&table).len(), missing(&table)), (1, vec![GROUP]));
    app.stores.games.save_creating_message(MENU).unwrap();
    start(app).unwrap();
    catch_up(app.clone(), stop).await.unwrap();
    assert!(calls(&table).is_empty());
    assert_eq!(app.stores.games.creating_messages().unwrap(), [MENU]);
}

/// The first message of the bot, with a menu.
const MENU: MessageRef = MessageRef { chat_id: GROUP, message_id: FIRST as i32 };

/// The data of the button that creates a giveaway with this prize.
fn confirm(amount: &str) -> String {
    let (players, timeout_seconds, min_players, is_private) = (2, 3_600, 1, false);
    let step = Step::Confirm { amount: amount.into(), players, timeout_seconds, min_players, is_private };
    Press::step(7, timba_protocol::games::GameType::Giveaway, step).data().unwrap()
}

async fn press(table: &Table, message_id: i64, amount: &str) {
    let data = confirm(amount);
    setup_press(&pressed(table, message_id, 7, GROUP, &data), &data).await.unwrap();
    table.idle().await;
}

/// The network refuses the next transaction.
fn refuse_transaction(table: &Table) {
    for _ in 0..SEND_TRIES {
        let failure = json!({ "InstructionError": [0, { "Custom": 1 }] });
        table.test.chain.rpc.push("sendTransaction", Err(refusal(failure, &[])));
    }
}

fn creating(table: &Table) -> Vec<MessageRef> {
    table.test.app.stores.games.creating_messages().unwrap()
}

#[tokio::test(start_paused = true)]
async fn a_menu_without_a_game_comes_back_after_an_outage() {
    // The first amount is too small, and the network refuses a game with the second one.
    for (amount, reason) in [("0.5", "❌ Amount below current minimum of 1 TIMBA."), ("5", "❌ Failed to create game")]
    {
        for trouble in TROUBLES {
            let table = table();
            giveaway(&said(&table, 5, 7, GROUP, "/ga")).await.unwrap();
            recover(&table);
            if amount == "5" {
                refuse_transaction(&table);
            }
            table.test.tg.answer("editMessageText", Ok(json!({ "ok": true, "result": true })));
            disturb(&table, trouble, &["editMessageText", "sendMessage"]);
            press(&table, FIRST, amount).await;
            // Whatever happens until Telegram works again, the chat gets no second message, and
            // recovery leaves the reason to the menu.
            press(&table, FIRST, amount).await;
            table.sql("UPDATE pending_game_creations SET next_attempt_at = next_attempt_at - 3600000");
            games::recover(table.test.app.clone()).await.unwrap();
            round(&table).await;
            assert_eq!(toasts(&table), ["", ""]);
            let calls = calls(&table);
            assert_eq!(calls[0].2, "⏳ Creating game…");
            let menus = calls[1..].iter().filter(|(method, _, _)| method != "answerCallbackQuery");
            assert!(menus.clone().count() >= 2);
            assert!(menus.clone().all(|(method, _, text)| method == "editMessageText" && text.contains(reason)));

            recover(&table);
            round(&table).await;
            assert_eq!(only_call(&table, "<b>Confirm Giveaway</b>").0, "editMessageText");
            round(&table).await;
            assert!(calls_are_over(&table));
            press(&table, FIRST, "5").await;
            assert_eq!((table.payments().len(), table.test.tg.calls("sendVideo").len()), (1, 1));
        }
    }
}

fn calls_are_over(table: &Table) -> bool {
    calls(table).is_empty() && creating(table).is_empty()
}

#[tokio::test(start_paused = true)]
async fn a_menu_that_somebody_deleted_comes_back_as_a_new_message() {
    let table = table();
    giveaway(&said(&table, 5, 7, GROUP, "/ga")).await.unwrap();
    recover(&table);
    let gone = |tg: &FakeTelegram| tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    (0..3).for_each(|_| gone(&table.test.tg));
    disturb(&table, TROUBLES[1], &["sendMessage"]);
    press(&table, FIRST, "0.5").await;
    assert_eq!(creating(&table), [MENU]);
    table.test.tg.recover();
    table.test.tg.take_calls();
    gone(&table.test.tg);
    round(&table).await;
    let sent = calls(&table);
    assert_eq!((sent.len(), sent[1].0.as_str()), (2, "sendMessage"));
    assert!(sent[1].2.contains("<b>Confirm Giveaway</b>"));
    press(&table, FIRST + 1, "5").await;
    assert_eq!(table.payments().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_chat_that_takes_no_menu_is_left_alone() {
    let table = table();
    giveaway(&said(&table, 5, 7, GROUP, "/ga")).await.unwrap();
    recover(&table);
    refuse_transaction(&table);
    for method in ["editMessageText", "editMessageText", "sendMessage"] {
        table.test.tg.refuse(method, 403, "Forbidden: bot was kicked");
    }
    press(&table, FIRST, "5").await;
    recover(&table);
    round(&table).await;
    assert!(calls_are_over(&table));
    assert!(table.test.app.stores.games.all_creations().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_restart_ends_a_message_whose_creation_was_not_saved() {
    let mut table = table();
    giveaway(&said(&table, 5, 7, GROUP, "/ga")).await.unwrap();
    // The bot stops while the message says that the game is on its way.
    table.test.http.json("https://oracle.example/generate-hash", 500, json!({}));
    let data = confirm("5");
    table.test.tg.hang("answerCallbackQuery");
    let ctx = pressed(&table, FIRST, 7, GROUP, &data);
    let press = setup_press(&ctx, &data);
    assert!(tokio::time::timeout(Duration::from_secs(1), press).await.is_err());
    drop(ctx);
    table.test.restart();
    start(&table.test.app).unwrap();
    for trouble in TROUBLES {
        recover(&table);
        disturb(&table, trouble, &["editMessageText"]);
        round(&table).await;
        assert_eq!(creating(&table), [MENU]);
    }
    recover(&table);
    round(&table).await;
    assert_eq!(only_call(&table, INTERRUPTED), ("editMessageText".into(), GROUP));
    round(&table).await;
    assert!(calls_are_over(&table));
}

#[tokio::test(start_paused = true)]
async fn a_restart_leaves_a_saved_creation_to_recovery() {
    let mut table = table();
    table.chain().fates.push_back(Fate::Lost);
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    assert!(creating(&table).is_empty());
    recover(&table);
    table.test.restart();
    start(&table.test.app).unwrap();
    round(&table).await;
    assert!(calls(&table).is_empty());
    // Somebody can delete a message before the start.
    table.test.app.stores.games.save_creating_message(MENU).unwrap();
    start(&table.test.app).unwrap();
    table.test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    round(&table).await;
    assert_eq!(calls(&table).len(), 1);
    round(&table).await;
    assert!(calls_are_over(&table));
}

#[tokio::test(start_paused = true)]
async fn recovery_tells_at_once_what_the_answer_to_a_command_could_not() {
    let table = table();
    refuse_transaction(&table);
    placeholder_works(&table);
    disturb(&table, TROUBLES[1], &["sendMessage"]);
    assert!(coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.is_err());
    table.idle().await;
    assert!(table.test.tg.calls("deleteMessage").is_empty(), "recovery needs the message");
    recover(&table);
    games::recover(table.test.app.clone()).await.unwrap();
    table.idle().await;
    assert_eq!(only_call(&table, CREATION_FAILED).0, "editMessageText");
    round(&table).await;
    assert!(calls_are_over(&table) && table.test.app.stores.games.all_creations().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_command_without_a_game_leaves_no_message_that_says_otherwise() {
    for restarts in [false, true] {
        let mut table = table_of(ContractVersion::V0_2_0, |config| config.limits.active_games = 0);
        placeholder_works(&table);
        disturb(&table, TROUBLES[1], &["sendMessage", "editMessageText", "deleteMessage"]);
        assert!(coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.is_err());
        table.idle().await;
        assert!(table.payments().is_empty());
        recover(&table);
        if restarts {
            table.test.restart();
            start(&table.test.app).unwrap();
        }
        round(&table).await;
        assert_eq!(only_call(&table, INTERRUPTED), ("editMessageText".into(), GROUP));
        round(&table).await;
        assert!(calls_are_over(&table));
    }
}

/// A game that user 7 makes in the group while the chat takes no message of it.
async fn unseen_game(table: &Table, trouble: fn(&FakeTelegram, &str)) -> Address {
    disturb(table, trouble, &["sendVideo"]);
    coinflip(&said(table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    assert!(table.test.app.stores.games.all_creations().unwrap().is_empty(), "nobody has to look after the game");
    assert!(table.test.tg.calls("deleteMessage").is_empty(), "the chat still waits");
    active_game(table)
}

/// The game replies to its command, and replaces the message before it.
fn assert_new_game(table: &Table) {
    let (cards, deleted) = (table.test.tg.calls("sendVideo"), table.test.tg.calls("deleteMessage"));
    assert_eq!((cards.len(), &cards[0]["reply_parameters"]["message_id"]), (1, &json!(5)));
    assert_eq!((deleted.len(), &deleted[0]["message_id"]), (1, &json!(FIRST)));
}

#[tokio::test(start_paused = true)]
async fn a_chat_gets_its_new_game_after_any_outage() {
    for trouble in TROUBLES {
        for restarts in [false, true] {
            let mut table = table();
            follow_public_games(&table, FEED);
            unseen_game(&table, trouble).await;
            round(&table).await;
            assert_eq!(missing(&table), [FEED, GROUP]);
            table.sql("UPDATE late_game_messages SET created_at = created_at - 900000000");
            recover(&table);
            if restarts {
                table.test.restart();
                start(&table.test.app).unwrap();
            }
            round(&table).await;
            assert_new_game(&table);
            assert_eq!(table.test.tg.calls("sendVideo")[0]["chat_id"], GROUP, "the other chat waits for a day");
            round(&table).await;
            assert_eq!((table.test.tg.methods().len(), missing(&table)), (2, vec![]));
        }
    }
}

#[tokio::test(start_paused = true)]
async fn an_unseen_game_goes_on_without_telegram() {
    let table = table();
    let game = unseen_game(&table, TROUBLES[1]).await;
    games::expire(table.test.app.clone(), Shutdown::new()).await.unwrap();
    // Refunds wait for payments from before the start, and the first one asks for the time.
    for seconds in [2 * 86_400, 61] {
        table.wait(Duration::from_secs(seconds)).await;
        games::expire(table.test.app.clone(), Shutdown::new()).await.unwrap();
        table.idle().await;
    }
    assert!(table.chain().game(&game).is_none(), "the stake is back");
    recover(&table);
    round(&table).await;
    assert_new_game(&table);
    assert!(table.test.tg.calls("sendVideo")[0]["caption"].as_str().unwrap().contains("Cancelled"));
    round(&table).await;
    assert!(missing(&table).is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_unseen_game_is_shown_with_its_winner() {
    for refusals in [0, 1] {
        let table = table();
        let game = unseen_game(&table, TROUBLES[0]).await;
        finish(&table, &game).await;
        recover(&table);
        (0..refusals).for_each(|_| table.test.tg.limit("sendVideo", 100));
        round(&table).await;
        assert_eq!(missing(&table).len(), refusals);
        table.test.tg.take_calls();
        for _ in 0..refusals {
            round(&table).await;
            assert_new_game(&table);
        }
        assert!(missing(&table).is_empty());
        let winners = &table.test.app.stores.games;
        assert!(winners.has_result(&game.to_base58(), GROUP).unwrap());
    }
}

#[tokio::test(start_paused = true)]
async fn a_stop_after_the_message_of_a_new_game_sends_no_second_one() {
    for is_expired in [false, true] {
        let mut table = table();
        let game = open_game(&table).await;
        // The process ends after it saved the message, and before the chat has nothing to wait for.
        let game_address = game.to_base58();
        let late = LateChat { game_address, chat_id: GROUP, is_new: true, request: Some(5), placeholder: Some(6) };
        table.test.app.stores.games.save_late_game(&late, now_ms()).unwrap();
        if is_expired {
            table.sql("UPDATE games SET expires_at = 5");
            let account = table.chain().game(&game).unwrap();
            let old = timba_protocol::contracts::GameAccount { created_at: 1, ..account };
            table.chain().ledger.accounts.get_mut(&game).unwrap().data = old.encode();
        }
        recover(&table);
        table.test.restart();
        round(&table).await;
        assert_eq!(table.test.tg.methods(), ["editMessageCaption", "deleteMessage"]);
        assert!(missing(&table).is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn a_chat_that_refuses_its_new_game_is_left_alone() {
    let table = table();
    let game = unseen_game(&table, TROUBLES[0]).await;
    finish(&table, &game).await;
    recover(&table);
    for method in ["sendVideo", "sendMessage"] {
        table.test.tg.refuse(method, 403, "Forbidden: bot was kicked");
    }
    round(&table).await;
    assert_eq!(table.test.tg.methods(), ["sendVideo", "sendMessage", "deleteMessage"]);
    assert!(missing(&table).is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_start_draws_the_open_games_again() {
    let mut table = table();
    let game = open_game(&table).await;
    recover(&table);
    // The process ends after it saved the new player, and before the chat sees them.
    table.test.tg.hang("editMessageCaption");
    join_without_an_end(&table, &game).await;
    let players = |table: &Table| table.test.app.stores.games.participant_addresses(&game.to_base58()).unwrap().len();
    assert_eq!((players(&table), missing(&table)), (2, vec![]));
    recover(&table);
    table.test.restart();
    start(&table.test.app).unwrap();
    round(&table).await;
    assert_eq!(only_call(&table, "2/3 players"), ("editMessageCaption".into(), GROUP));
    round(&table).await;
    assert!(calls(&table).is_empty() && missing(&table).is_empty());

    // After its time, a game keeps its message until the end is known.
    table.sql("UPDATE games SET expires_at = 5");
    start(&table.test.app).unwrap();
    let account = table.chain().game(&game).unwrap();
    let old = timba_protocol::contracts::GameAccount { created_at: 1, ..account };
    table.chain().ledger.accounts.get_mut(&game).unwrap().data = old.encode();
    round(&table).await;
    assert!(calls(&table).is_empty());
    assert_eq!(missing(&table), [GROUP]);
}

/// User 8 joins, and the edit of the message never ends.
async fn join_without_an_end(table: &Table, game: &Address) {
    let ctx = pressed(table, FIRST + 1, 8, GROUP, "join");
    super::super::join(&ctx, &game.to_base58()).await.unwrap();
    tokio::time::sleep(Duration::from_secs(60)).await;
}

#[tokio::test(start_paused = true)]
async fn a_start_shows_public_games_that_were_on_their_way() {
    let mut table = table();
    follow_public_games(&table, FEED);
    table.test.tg.delay("sendVideo", Duration::ZERO);
    let message = json!({ "message_id": FIRST + 1, "date": 1, "chat": { "id": GROUP, "type": "supergroup" } });
    table.test.tg.answer("sendVideo", Ok(json!({ "ok": true, "result": message })));
    table.test.tg.hang("sendVideo");
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert_eq!(missing(&table), [FEED]);
    recover(&table);
    table.test.restart();
    start(&table.test.app).unwrap();
    round(&table).await;
    let sent: Vec<_> = table.test.tg.calls("sendVideo").iter().map(|call| call["chat_id"].clone()).collect();
    assert_eq!((sent, missing(&table)), (vec![json!(FEED)], vec![]));
}
