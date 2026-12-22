//! A group that becomes a supergroup while the bot writes to it.

use super::*;
use crate::router::route;

/// The new ID of the group.
const SUPERGROUP: i64 = -1000;

/// Telegram tells the bot that the group has a new ID.
async fn move_group(table: &Table) {
    let chat = json!({ "id": GROUP, "type": "group", "title": "Group" });
    let moved = json!({ "message_id": 9, "date": 1, "chat": chat, "migrate_to_chat_id": SUPERGROUP });
    route(&table.test.ctx(json!({ "update_id": 1, "message": moved }))).await;
}

/// The next calls to these methods use the old ID of the group.
fn refuse_old_id(table: &Table, methods: &[&str]) {
    let answer = json!({
        "ok": false, "error_code": 400, "description": "Bad Request: group chat was upgraded to a supergroup chat",
        "parameters": { "migrate_to_chat_id": SUPERGROUP },
    });
    for method in methods {
        table.test.tg.answer(method, Ok(answer.clone()));
    }
}

#[tokio::test(start_paused = true)]
async fn a_new_game_comes_to_the_new_id_of_its_group() {
    // The bot hears about the new ID before it saves the game, while Telegram makes it wait, or never.
    for heard_after in [Some(0), Some(20), None] {
        let table = table();
        placeholder_works(&table);
        table.test.tg.limit("sendVideo", 30);
        refuse_old_id(&table, &["sendVideo", "sendMessage"]);
        let command = said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3");
        tokio::join!(async { coinflip(&command).await.unwrap() }, async {
            if let Some(seconds) = heard_after {
                tokio::time::sleep(Duration::from_secs(seconds)).await;
                move_group(&table).await;
            }
        });
        table.idle().await;
        recover(&table);
        round(&table).await;
        let sent = table.test.tg.calls("sendVideo");
        assert_eq!((sent.len(), &sent[0]["chat_id"]), (1, &json!(SUPERGROUP)), "{heard_after:?}");
        assert_eq!(sent[0].get("reply_parameters"), None, "the command has another number there");
        assert_eq!((table.test.tg.methods().len(), missing(&table)), (1, vec![]));
        let games = table.test.app.stores.games.active_games("7").unwrap();
        assert_eq!(games[0].chat_id, Some(SUPERGROUP));
    }
}

#[tokio::test(start_paused = true)]
async fn the_state_of_a_game_comes_to_the_new_id_of_a_group() {
    let table = table();
    let game = open_game(&table).await;
    refuse_old_id(&table, &["editMessageCaption"]);
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert_eq!(missing(&table), [SUPERGROUP]);
    recover(&table);
    round(&table).await;
    assert_eq!(only_call(&table, "2/3 players"), ("sendVideo".into(), SUPERGROUP));
    round(&table).await;
    assert!(calls(&table).is_empty() && missing(&table).is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_game_that_is_over_comes_to_the_new_id_of_its_group() {
    let table = table();
    let game = unseen_game(&table, TROUBLES[0]).await;
    finish(&table, &game).await;
    recover(&table);
    refuse_old_id(&table, &["sendVideo", "sendMessage"]);
    round(&table).await;
    recover(&table);
    round(&table).await;
    let chats: Vec<_> = calls(&table).into_iter().map(|(method, chat_id, _)| (method, chat_id)).collect();
    let expected = ["sendVideo", "editMessageMedia", "sendMessage"].map(|method| (method.to_string(), SUPERGROUP));
    assert_eq!((chats, missing(&table)), (expected.to_vec(), vec![]));
}

#[tokio::test(start_paused = true)]
async fn a_failed_creation_is_told_at_the_new_id_of_a_group() {
    let table = table();
    refuse_transaction(&table);
    placeholder_works(&table);
    // The answer for one person, the same for everybody, and then recovery.
    refuse_old_id(&table, &["sendMessage", "sendMessage", "editMessageText", "sendMessage"]);
    assert!(coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.is_err());
    table.idle().await;
    for _ in 0..2 {
        table.test.tg.take_calls();
        table.sql("UPDATE pending_game_creations SET next_attempt_at = 0");
        games::recover(table.test.app.clone()).await.unwrap();
        table.idle().await;
    }
    assert_eq!(only_call(&table, CREATION_FAILED), ("sendMessage".into(), SUPERGROUP));
    assert!(table.test.app.stores.games.all_creations().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_database_that_does_not_answer_does_not_hide_the_new_id() {
    let table = table();
    let game = open_game(&table).await;
    let faucets = rusqlite::Connection::open(table.test.dir.path().join("faucets.sqlite")).unwrap();
    faucets.execute_batch("DROP TABLE faucets").unwrap();
    refuse_old_id(&table, &["editMessageCaption"]);
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert_eq!(missing(&table), [SUPERGROUP]);
}

#[tokio::test(start_paused = true)]
async fn a_supergroup_keeps_its_settings_when_a_message_uses_the_old_id() {
    let table = table();
    let chats = &table.test.app.stores.chats;
    follow_public_games(&table, FEED);
    let token = |chat_id| crate::store::chats::ChatToken {
        chat_id,
        token_mint: "mint".into(),
        token_ticker: "ABC".into(),
        set_by_telegram_id: "7".into(),
        set_at: 1,
    };
    chats.set_default_token(&token(FEED)).unwrap();
    // The supergroup has settings of its own, but no token.
    let change = |settings: &mut crate::store::chats::GameSettings| settings.global_public_game_feed = Some(false);
    chats.update_game_settings(SUPERGROUP, 1, change).unwrap();
    placeholder_works(&table);
    let sent = json!({ "message_id": FIRST + 1, "date": 1, "chat": { "id": GROUP, "type": "supergroup" } });
    table.test.tg.answer("sendVideo", Ok(json!({ "ok": true, "result": sent })));
    refuse_old_id(&table, &["sendVideo", "sendMessage"]);
    open_game(&table).await;
    let feed = |chat_id| chats.game_settings(chat_id).unwrap()?.global_public_game_feed;
    assert_eq!((feed(FEED), feed(SUPERGROUP)), (None, Some(false)));
    let tokens = [FEED, SUPERGROUP].map(|chat_id| chats.default_token(chat_id).unwrap());
    assert_eq!(tokens, [None, Some(token(SUPERGROUP))]);
}
