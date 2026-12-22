//! What the chats of a game see when something happens to it.

use std::sync::Arc;
use std::time::Duration;

use futures::{stream, StreamExt};
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use super::card::is_over;
use super::late::learn;
use super::messages::{finish, introduce, is_final, show_new, update, CHATS_AT_ONCE};
use super::names::Named;
use crate::app::App;
use crate::games::{self, GameEvent, GameView, Place, Player, Stage};
use crate::store::games::{GameMessage, LateChat};
use crate::telegram::{MessageRef, Outgoing, TgError};

const CREATION_FAILED: &str = "❌ Game creation failed. Please try again.";
/// When the bot looks again at a new game that it could not read.
const LOOKS: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(5), Duration::from_secs(15)];

/// Shows something that happened to a game in its chats. Only one event of a game runs at a time,
/// and players wait for it: start pauses between edits in a task.
///
/// No game waits for Telegram: its chats get what they miss with [`catch_up`](super::catch_up), also
/// after a restart. An error is for the log, or for a caller that repeats the event. That changes
/// nothing where the message arrived.
pub async fn show(app: &Arc<App>, event: &GameEvent) -> anyhow::Result<()> {
    match event {
        GameEvent::Created { game, place } => created(app, game, place),
        GameEvent::CreationFailed { place, .. } => creation_failed(app, place).await,
        GameEvent::CreationDelayed { place, .. } => {
            delete_placeholder(app, place);
            Ok(())
        }
        GameEvent::Announced { game } => announce(app, game),
        GameEvent::Joined { game, player } => {
            update(app, game.clone());
            if game.creator.as_ref().is_none_or(|creator| creator.address != player.address) {
                drop(app.tasks.spawn("notice of a join", tell_join(app.clone(), game.clone(), player.clone())));
            }
            Ok(())
        }
        GameEvent::Refunded { game, .. } => {
            // After its time, the bot pays everybody back, and the end of the game comes next.
            if game.expires_at > now_ms() {
                update(app, game.clone());
            }
            Ok(())
        }
        GameEvent::Completed { game } | GameEvent::Cancelled { game } => finish(app, game).await,
    }
}

/// Shows a new game in its chat, also when the bot stops before that.
fn created(app: &Arc<App>, game: &GameView, place: &Place) -> anyhow::Result<()> {
    let Place { chat_id, request, placeholder } = *place;
    let late = LateChat { game_address: game.address.to_base58(), chat_id, is_new: true, request, placeholder };
    app.stores.games.save_late_game(&late, now_ms())?;
    let (bot, game) = (app.clone(), game.clone());
    let work = async move {
        if let Err(error) = show_new(&bot, &game, chat_id, request).await {
            warn!("Chat {chat_id} does not have the message of game {}: {error:#}", game.address);
        }
        if game.stage == Stage::Unknown {
            look_again(bot, game.address).await;
        }
    };
    drop(app.tasks.spawn("message of a new game", work));
    Ok(())
}

pub fn delete_placeholder(app: &App, place: &Place) {
    let Some(message_id) = place.placeholder else { return };
    let (tg, at) = (app.tg.clone(), MessageRef { chat_id: place.chat_id, message_id });
    let clean_up = async move {
        if let Err(error) = tg.delete(at).await {
            warn!("Could not delete the message before a game: {error}");
        }
    };
    drop(app.tasks.spawn("message before a game", clean_up));
}

async fn look_again(app: Arc<App>, game: Address) {
    for wait in LOOKS {
        tokio::time::sleep(wait).await;
        match games::view(&app, &game).await {
            Ok(Some(view)) if view.stage != Stage::Unknown => return update(&app, view),
            Ok(_) => {}
            Err(error) => warn!("Could not read the new game {game}: {error:#}"),
        }
    }
}

async fn creation_failed(app: &App, place: &Place) -> anyhow::Result<()> {
    let message = Outgoing::text(CREATION_FAILED);
    let edited = match place.placeholder {
        Some(message_id) => {
            app.tg.edit_text(MessageRef { chat_id: place.chat_id, message_id }, &message).await.map_err(Some)
        }
        None => Err(None),
    };
    let told = match edited {
        Ok(()) => return Ok(()),
        Err(Some(error)) if error.is_not_modified() => return Ok(()),
        Err(Some(error)) if !error.is_refused() => Err(error),
        Err(_) => {
            let reply = match place.request {
                Some(message_id) => message.reply_to(message_id),
                None => message,
            };
            app.tg.send(place.chat_id, reply).await.map(drop)
        }
    };
    match told.map_err(anyhow::Error::from) {
        Err(error) if is_final(&error) => {
            warn!("Chat {} does not know that a creation failed: {error}", place.chat_id);
            Ok(())
        }
        Err(error) => {
            learn(app, place.chat_id, &error);
            Err(error)
        }
        told => told,
    }
}

/// Shows a public game in the chats that follow all of them, also when the bot stops before that.
fn announce(app: &Arc<App>, game: &GameView) -> anyhow::Result<()> {
    let chats = app.stores.chats.public_feed_chats()?;
    let others: Vec<i64> = chats.into_iter().filter(|chat_id| Some(*chat_id) != game.chat_id).collect();
    app.stores.games.save_late_chats(&game.address.to_base58(), &others, now_ms())?;
    let (bot, game) = (app.clone(), game.clone());
    let work = async move {
        let show = async |chat_id: i64| {
            if let Err(error) = introduce(&bot, &game, chat_id, None).await {
                warn!("Chat {chat_id} gets the public game {} later: {error:#}", game.address);
            }
        };
        stream::iter(others).for_each_concurrent(CHATS_AT_ONCE, show).await;
    };
    drop(app.tasks.spawn("announcement of a game", work));
    Ok(())
}

/// Tells the chats that want to know who joined.
async fn tell_join(app: Arc<App>, game: GameView, player: Player) {
    let messages = match app.stores.games.messages(&game.address.to_base58()) {
        Ok(messages) => messages,
        Err(error) => return warn!("Could not find the messages of game {}: {error}", game.address),
    };
    let name = Named::new(&app, &player);
    let text = format!("👤 <b>{}</b> joined the {}!", name.inline().html(), game.kind.name());
    let tg = app.tg.while_wanted({
        let (app, address) = (app.clone(), game.address);
        move || !app.states.games.board.newest(&address).is_some_and(|newest| is_over(&newest.game))
    });
    let tell = async |message: GameMessage| {
        let notice = Outgoing::html(&text).reply_to(message.message_id).no_preview();
        match tg.send(message.chat_id, notice).await {
            Ok(_) | Err(TgError::Unwanted { .. }) => {}
            Err(error) => warn!("Could not tell chat {} who joined: {error}", message.chat_id),
        }
    };
    let interested =
        messages.into_iter().filter(|message| !message.is_lost() && wants_joins(&app, &game, message.chat_id));
    stream::iter(interested).for_each_concurrent(CHATS_AT_ONCE, tell).await;
}

/// Whether a chat wants a message for this join. Counts it.
fn wants_joins(app: &App, game: &GameView, chat_id: i64) -> bool {
    let settings = app.stores.chats.game_settings(chat_id).unwrap_or_else(|error| {
        warn!("Could not read the settings of a chat: {error}");
        None
    });
    let settings = settings.unwrap_or_default();
    let limit = settings.join_notifications_per_minute.unwrap_or(0) as usize;
    (Some(chat_id) == game.chat_id || settings.join_notifications_external == Some(true))
        && app.states.games.join_notices.call(chat_id, limit).is_ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tokio::time::{sleep, Instant};

    use super::super::testing::{app, coinflip, damage, player, save, stranger, won, GAME, GROUP};
    use super::*;
    use crate::store::chats::GameSettings;
    use crate::testing::TestApp;

    const FEED: i64 = -200;
    const PLACE: Place = Place { chat_id: GROUP, request: Some(5), placeholder: Some(6) };

    /// Shows an event like the games do, and waits for all that follows.
    async fn tell(test: &TestApp, event: GameEvent) -> anyhow::Result<()> {
        let app = test.app.clone();
        let shown = test.app.tasks.spawn("event", async move { show(&app, &event).await }).await.unwrap().unwrap();
        settle(test).await;
        shown
    }

    async fn settle(test: &TestApp) {
        assert!(test.app.tasks.wait_idle(Duration::from_secs(3600)).await);
    }

    fn change(test: &TestApp, chat_id: i64, change: impl FnOnce(&mut GameSettings)) {
        test.app.stores.chats.update_game_settings(chat_id, 1, change).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_game_replaces_the_placeholder_once() {
        let (test, start) = (app(), Instant::now());
        let game = coinflip(&[player(7, "@alice")]);
        save(&test, &game, &[]);
        let created = GameEvent::Created { game, place: PLACE };
        tell(&test, created.clone()).await.unwrap();
        assert_eq!(test.tg.methods(), ["sendVideo", "deleteMessage"]);
        assert_eq!(test.tg.calls("sendVideo")[0]["reply_parameters"], json!({ "message_id": 5 }));
        assert_eq!(test.tg.calls("deleteMessage"), [json!({ "chat_id": GROUP, "message_id": 6 })]);
        test.tg.refuse("deleteMessage", 400, "Bad Request: message to delete not found");
        tell(&test, created).await.unwrap();
        assert_eq!(test.tg.methods()[2..], ["deleteMessage"]);
        assert_eq!(start.elapsed(), Duration::ZERO, "the bot could read the game");
    }

    #[tokio::test]
    async fn a_new_game_does_not_wait_for_its_message() {
        let test = app();
        let game = coinflip(&[player(7, "@alice")]);
        save(&test, &game, &[]);
        let created = GameEvent::Created { game, place: PLACE };
        let late = || test.app.stores.games.late_chats(0).unwrap();
        for method in ["sendVideo", "sendMessage"] {
            test.tg.refuse(method, 403, "Forbidden: bot was kicked");
        }
        tell(&test, created.clone()).await.unwrap();
        assert_eq!(test.tg.methods(), ["sendVideo", "sendMessage", "deleteMessage"]);
        assert!(late().is_empty(), "the chat never takes it");
        test.tg.limit("sendVideo", 100);
        tell(&test, created.clone()).await.unwrap();
        assert_eq!(test.tg.methods()[3..], ["sendVideo"]);
        let (game_address, chat_id) = (GAME.to_base58(), GROUP);
        assert_eq!(late(), [LateChat { game_address, chat_id, is_new: true, request: Some(5), placeholder: Some(6) }]);
        // Without the database, the game would be lost.
        damage(&test, "games.sqlite", "DROP TABLE late_game_messages");
        test.tg.limit("sendVideo", 100);
        assert!(tell(&test, created).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn the_bot_looks_again_at_a_game_that_it_could_not_read() {
        let test = app();
        let game = GameView { stage: Stage::Unknown, ..coinflip(&[]) };
        save(&test, &game, &[]);
        let start = Instant::now();
        tell(&test, GameEvent::Created { game, place: Place { placeholder: None, ..PLACE } }).await.unwrap();
        let text = test.tg.calls("sendVideo")[0]["caption"].as_str().unwrap().to_string();
        assert!(text.starts_with("⏳ <b>Coinflip pending</b>"), "{text}");
        assert_eq!(start.elapsed().as_secs(), 1 + 5 + 15);
    }

    #[tokio::test]
    async fn a_failed_creation_is_told_where_the_game_was_expected() {
        let test = app();
        let failed = |place| GameEvent::CreationFailed { game: GAME, place };
        tell(&test, failed(PLACE)).await.unwrap();
        test.tg.refuse("editMessageText", 400, "Bad Request: message is not modified");
        tell(&test, failed(PLACE)).await.unwrap();
        let edit = json!({ "chat_id": GROUP, "message_id": 6, "text": CREATION_FAILED });
        assert_eq!(test.tg.calls("editMessageText"), [edit.clone(), edit]);
        test.tg.limit("editMessageText", 100);
        assert!(tell(&test, failed(PLACE)).await.is_err());
        assert!(test.tg.calls("sendMessage").is_empty());
        test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
        tell(&test, failed(PLACE)).await.unwrap();
        tell(&test, failed(Place { placeholder: None, request: None, ..PLACE })).await.unwrap();
        let reply = json!({ "chat_id": GROUP, "text": CREATION_FAILED, "reply_parameters": { "message_id": 5 } });
        assert_eq!(test.tg.calls("sendMessage"), [reply, json!({ "chat_id": GROUP, "text": CREATION_FAILED })]);
        test.tg.limit("sendMessage", 100);
        assert!(tell(&test, failed(Place { placeholder: None, ..PLACE })).await.is_err());
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked");
        tell(&test, failed(Place { placeholder: None, ..PLACE })).await.unwrap();
    }

    #[tokio::test]
    async fn players_change_the_message() {
        let test = app();
        let (alice, bob) = (player(7, "@alice"), player(8, "Bob"));
        save(&test, &coinflip(&[]), &[GROUP]);
        let game = coinflip(&[alice.clone(), bob.clone()]);
        tell(&test, GameEvent::Joined { game, player: bob.clone() }).await.unwrap();
        assert_eq!(test.tg.methods(), ["editMessageCaption"], "a chat asks for notices");
        let left = coinflip(&[alice]);
        tell(&test, GameEvent::Refunded { game: left.clone(), player: bob.clone() }).await.unwrap();
        assert_eq!(test.tg.methods(), ["editMessageCaption"; 2]);
        let expired = GameView { expires_at: now_ms(), ..left };
        tell(&test, GameEvent::Refunded { game: expired, player: bob.clone() }).await.unwrap();
        assert_eq!(test.tg.methods().len(), 2, "the end comes next");
        tell(&test, GameEvent::Cancelled { game: GameView { stage: Stage::Cancelled, ..coinflip(&[]) } })
            .await
            .unwrap();
        tell(&test, GameEvent::Completed { game: won(std::slice::from_ref(&bob), &bob) }).await.unwrap();
        assert_eq!(test.tg.methods()[2..], ["editMessageMedia", "editMessageMedia", "sendMessage"]);
    }

    #[tokio::test(start_paused = true)]
    async fn chats_choose_which_joins_they_hear_about() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP, FEED, -300]);
        change(&test, GROUP, |settings| settings.join_notifications_per_minute = Some(2));
        change(&test, FEED, |settings| settings.join_notifications_per_minute = Some(2));
        change(&test, -300, |settings| {
            (settings.join_notifications_per_minute, settings.join_notifications_external) = (Some(1), Some(true));
        });
        let join = async |player: Player| {
            let game = coinflip(&[self::player(7, "@alice"), player.clone()]);
            tell(&test, GameEvent::Joined { game, player }).await.unwrap();
        };
        let told = |from: usize| {
            let mut chats: Vec<_> =
                test.tg.calls("sendMessage")[from..].iter().map(|call| call["chat_id"].as_i64().unwrap()).collect();
            chats.sort_unstable();
            chats
        };
        join(player(7, "@alice")).await;
        assert!(told(0).is_empty(), "the creator is no news");
        join(player(8, "<Bob>")).await;
        assert_eq!(told(0), [-300, GROUP]);
        let notice = json!({
            "chat_id": GROUP, "text": "👤 <b>&lt;Bob&gt;</b> joined the coinflip!", "parse_mode": "HTML",
            "link_preview_options": { "is_disabled": true }, "reply_parameters": { "message_id": 50 },
        });
        assert!(test.tg.calls("sendMessage").contains(&notice));
        join(player(9, "Cid")).await;
        join(player(10, "Dan")).await;
        assert_eq!(told(2), [GROUP]);
        sleep(Duration::from_secs(60)).await;
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked");
        join(stranger(11)).await;
        assert_eq!(told(3), [-300, GROUP]);
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_hears_about_a_join_after_the_end() {
        let test = app();
        let bob = player(8, "Bob");
        save(&test, &coinflip(&[]), &[GROUP]);
        change(&test, GROUP, |settings| settings.join_notifications_per_minute = Some(9));
        test.tg.limit("sendMessage", 30);
        let game = coinflip(&[player(7, "@alice"), bob.clone()]);
        show(&test.app, &GameEvent::Joined { game, player: bob.clone() }).await.unwrap();
        sleep(Duration::from_secs(1)).await;
        tell(&test, GameEvent::Completed { game: won(std::slice::from_ref(&bob), &bob) }).await.unwrap();
        let texts: Vec<_> = test.tg.calls("sendMessage").iter().map(|call| call["text"].to_string()).collect();
        assert!(texts.len() == 2 && texts[1].contains("🏆"), "{texts:?}");
    }

    #[tokio::test]
    async fn chats_that_follow_public_games_get_them_once() {
        let test = app();
        let game = coinflip(&[player(7, "@alice")]);
        save(&test, &game, &[]);
        for chat_id in [GROUP, FEED, -300] {
            change(&test, chat_id, |settings| settings.global_public_game_feed = Some(true));
        }
        change(&test, -400, |settings| settings.global_public_game_feed = Some(false));
        test.tg.limit("sendVideo", 100);
        tell(&test, GameEvent::Announced { game: game.clone() }).await.unwrap();
        tell(&test, GameEvent::Announced { game }).await.unwrap();
        let calls = test.tg.calls("sendVideo");
        let chats: Vec<_> = calls.iter().map(|call| call["chat_id"].as_i64().unwrap()).collect();
        assert_eq!(chats, [-300, FEED, -300], "one refused the first message");
        assert_eq!(calls[0].get("reply_parameters"), None);
    }

    #[tokio::test(start_paused = true)]
    async fn an_announcement_shows_what_happened_in_the_meantime() {
        let (alice, bob) = (player(7, "@alice"), player(8, "Bob"));
        let open = coinflip(std::slice::from_ref(&alice));
        let full = coinflip(&[alice.clone(), bob.clone()]);
        let over = won(&[alice, bob.clone()], &bob);
        let gone = GameView { stage: Stage::Cancelled, ..open.clone() };
        for (news, expected) in [
            (None, vec!["sendVideo"]),
            (
                Some(GameEvent::Joined { game: full.clone(), player: bob.clone() }),
                vec!["sendVideo", "editMessageCaption"],
            ),
            (Some(GameEvent::Completed { game: over.clone() }), vec!["sendVideo", "editMessageMedia", "sendMessage"]),
            // Telegram refuses the edit for a long time.
            (Some(GameEvent::Cancelled { game: gone.clone() }), vec!["sendVideo", "editMessageMedia"]),
        ] {
            let test = app();
            if matches!(news, Some(GameEvent::Cancelled { .. })) {
                test.tg.limit("editMessageMedia", 100);
            }
            save(&test, &open, &[]);
            change(&test, FEED, |settings| settings.global_public_game_feed = Some(true));
            // The state of the start is known, and the message takes a while.
            show(&test.app, &GameEvent::Joined { game: open.clone(), player: bob.clone() }).await.unwrap();
            settle(&test).await;
            test.tg.delay("sendVideo", Duration::from_secs(9));
            show(&test.app, &GameEvent::Announced { game: open.clone() }).await.unwrap();
            sleep(Duration::from_secs(1)).await;
            if let Some(news) = news {
                show(&test.app, &news).await.unwrap();
            }
            settle(&test).await;
            assert_eq!(test.tg.methods(), expected);
        }
        let test = app();
        save(&test, &over, &[]);
        change(&test, FEED, |settings| settings.global_public_game_feed = Some(true));
        show(&test.app, &GameEvent::Completed { game: over }).await.unwrap();
        tell(&test, GameEvent::Announced { game: open }).await.unwrap();
        assert!(test.tg.methods().is_empty(), "nobody can join any more");
    }

    #[tokio::test]
    async fn a_start_forgets_messages_that_were_never_sent() {
        let test = app();
        let game = coinflip(&[]);
        save(&test, &game, &[]);
        test.app.stores.games.reserve_delivery(&GAME.to_base58(), GROUP, now_ms()).unwrap();
        super::super::start(&test.app).unwrap();
        tell(&test, GameEvent::Created { game, place: PLACE }).await.unwrap();
        assert_eq!(test.tg.calls("sendVideo").len(), 1);
    }

    #[tokio::test]
    async fn a_delayed_creation_leaves_no_placeholder() {
        let test = app();
        tell(&test, GameEvent::CreationDelayed { game: GAME, place: PLACE }).await.unwrap();
        tell(&test, GameEvent::CreationDelayed { game: GAME, place: Place { placeholder: None, ..PLACE } })
            .await
            .unwrap();
        assert_eq!(test.tg.methods(), ["deleteMessage"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_stays_unreadable_changes_nothing() {
        let test = app();
        look_again(test.app.clone(), GAME).await;
        damage(&test, "games.sqlite", "DROP TABLE games");
        look_again(test.app.clone(), GAME).await;
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn a_chat_without_readable_settings_still_gets_its_games() {
        let test = app();
        let (alice, bob) = (player(7, "@alice"), player(8, "Bob"));
        save(&test, &coinflip(&[]), &[]);
        damage(&test, "chat-settings.sqlite", "DROP TABLE chat_game_settings");
        let game = coinflip(std::slice::from_ref(&alice));
        tell(&test, GameEvent::Created { game: game.clone(), place: PLACE }).await.unwrap();
        assert!(tell(&test, GameEvent::Announced { game }).await.is_err());
        tell(&test, GameEvent::Joined { game: coinflip(&[alice, bob.clone()]), player: bob }).await.unwrap();
        assert_eq!(test.tg.methods(), ["sendVideo", "deleteMessage", "editMessageCaption"]);
    }

    #[tokio::test]
    async fn an_end_waits_for_the_database() {
        let test = app();
        let bob = player(8, "Bob");
        save(&test, &coinflip(&[]), &[GROUP]);
        damage(&test, "games.sqlite", "DROP TABLE game_messages");
        let game = coinflip(std::slice::from_ref(&bob));
        tell(&test, GameEvent::Joined { game, player: bob.clone() }).await.unwrap();
        assert!(tell(&test, GameEvent::Completed { game: won(std::slice::from_ref(&bob), &bob) }).await.is_err());
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn a_chat_without_its_message_gets_a_new_one() {
        let test = app();
        let (alice, bob) = (player(7, "@alice"), player(8, "Bob"));
        save(&test, &coinflip(&[]), &[GROUP]);
        change(&test, FEED, |settings| settings.join_notifications_per_minute = Some(9));
        test.app.stores.games.migrate_chat(GROUP, FEED, 1).unwrap();
        let game = || GameView { chat_id: Some(FEED), ..coinflip(&[alice.clone(), bob.clone()]) };
        // There is nothing yet that a notice could reply to.
        tell(&test, GameEvent::Joined { game: game(), player: bob.clone() }).await.unwrap();
        assert_eq!(test.tg.methods(), ["sendVideo"]);
        tell(&test, GameEvent::Joined { game: game(), player: bob.clone() }).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage")[0]["reply_parameters"]["message_id"], 1001);
        assert!(test.tg.calls("editMessageCaption").iter().all(|edit| edit["message_id"] == 1001));

        // The result waits until there is a message.
        test.app.stores.games.migrate_chat(FEED, -300, 1).unwrap();
        let over = GameEvent::Completed { game: won(&[alice.clone(), bob.clone()], &bob) };
        test.tg.limit("sendVideo", 100);
        assert!(tell(&test, over.clone()).await.is_err());
        assert_eq!(test.tg.calls("sendMessage").len(), 1);
        tell(&test, over).await.unwrap();
        let result = test.tg.calls("sendMessage").pop().unwrap();
        assert_eq!((&result["chat_id"], result["text"].as_str().unwrap().contains("🏆")), (&json!(-300), true));
    }
}
