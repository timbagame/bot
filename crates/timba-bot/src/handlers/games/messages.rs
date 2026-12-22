//! Sends the message of a game to a chat, and keeps it up to date.

use std::sync::Arc;

use futures::{stream, StreamExt};
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use super::board::Version;
use super::card::{is_over, media, Card, Worth};
use super::late::note;
use super::names::Named;
use crate::app::App;
use crate::game_text;
use crate::games::{GameView, Stage};
use crate::store::games::{DeliveryReservation, GameMessage};
use crate::telegram::order::Turn;
use crate::telegram::{Media, MessageRef, Outgoing, Telegram, TgError};

/// How many chats of a game get a message at the same time.
pub const CHATS_AT_ONCE: usize = 4;

/// Whether the same request will never work, or already did.
pub fn is_final(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref(),
        Some(TgError::Refused { code: 400 | 403, migrate_to_chat_id: None, .. } | TgError::Decode { .. })
    )
}

/// The message of a game in a chat. It can be lost.
pub fn message_in(app: &App, game: &Address, chat_id: i64) -> anyhow::Result<Option<GameMessage>> {
    let messages = app.stores.games.messages(&game.to_base58())?;
    Ok(messages.into_iter().find(|message| message.chat_id == chat_id))
}

fn place_to_send(game: &Address, chat_id: i64) -> String {
    format!("{game} {chat_id}")
}

/// Waits until nobody else sends the message of this game to this chat.
async fn turn_to_send(app: &App, game: &Address, chat_id: i64) -> Turn {
    let turn = app.states.games.sends.enqueue(place_to_send(game, chat_id));
    turn.ready().await;
    turn
}

/// Whether a message of this game is on its way to this chat, or waits for Telegram.
pub fn is_sending(app: &App, game: &Address, chat_id: i64) -> bool {
    app.states.games.sends.length(&place_to_send(game, chat_id)) > 0
}

/// Sends the message of a game to a chat, unless the chat has it.
pub async fn deliver(app: &App, game: &GameView, chat_id: i64, reply_to: Option<i32>) -> anyhow::Result<()> {
    let (games, address) = (&app.stores.games, game.address.to_base58());
    // A chat that has the message does not wait for a slow edit.
    if message_in(app, &game.address, chat_id)?.is_some_and(|message| !message.is_lost()) {
        return Ok(());
    }
    let _turn = turn_to_send(app, &game.address, chat_id).await;
    match games.reserve_delivery(&address, chat_id, now_ms())? {
        DeliveryReservation::Acquired => {}
        DeliveryReservation::AlreadySent(_) => return Ok(()),
        DeliveryReservation::InFlight => anyhow::bail!("The message of game {address} is on its way"),
    }
    let card = Card::draw(app, game).await;
    match send(app, &app.tg, game, &card, chat_id, reply_to).await {
        Ok(message) => games.complete_delivery(&address, message, now_ms())?,
        Err(error) => {
            games.release_delivery(&address, chat_id)?;
            return Err(error.into());
        }
    }
    Ok(())
}

/// Shows an open game in a chat that did not see its start, for example a chat that follows public
/// games. An error means that the chat misses something, which it gets later.
pub async fn introduce(app: &Arc<App>, game: &GameView, chat_id: i64, reply_to: Option<i32>) -> anyhow::Result<()> {
    let newest = || app.states.games.board.newest(&game.address);
    let before = newest();
    let game = before.as_ref().map_or(game, |version| &version.game);
    if is_over(game) {
        return Ok(());
    }
    let delivered = deliver(app, game, chat_id, reply_to).await;
    // While the message was on its way, other edits did not know about it.
    let after = newest().filter(|after| before.as_ref().is_none_or(|before| before.number != after.number));
    let Some(after) = after.filter(|_| delivered.is_ok()) else {
        note(app, &game.address, chat_id, &delivered);
        return delivered;
    };
    // Until the chat has the newer state, it misses it.
    app.stores.games.save_late_chat(&game.address.to_base58(), chat_id, now_ms())?;
    if is_over(&after.game) {
        return End::read(app, &after.game).await.show(app, chat_id).await;
    }
    let card = Card::draw(app, &after.game).await;
    edit_current(app, &after, &card, chat_id).await
}

/// Shows a new game in the chat where somebody made it, which sees it also after its end. An error
/// means that the chat gets it later.
pub async fn show_new(app: &Arc<App>, game: &GameView, chat_id: i64, request: Option<i32>) -> anyhow::Result<()> {
    let newest = app.states.games.board.newest(&game.address);
    let game = newest.as_ref().map_or(game, |version| &version.game);
    if !is_over(game) {
        return introduce(app, game, chat_id, request).await;
    }
    let delivered = deliver(app, game, chat_id, request).await;
    if delivered.is_err() {
        note(app, &game.address, chat_id, &delivered);
        return delivered;
    }
    End::read(app, game).await.show(app, chat_id).await
}

async fn send(
    app: &App,
    tg: &Telegram,
    game: &GameView,
    card: &Card,
    chat_id: i64,
    reply_to: Option<i32>,
) -> Result<GameMessage, TgError> {
    let reply = |message: Outgoing| match reply_to {
        Some(message_id) => message.reply_to(message_id),
        None => message,
    };
    let with_media = match media(app, game.kind, chat_id) {
        Some(media) => Some(tg.send(chat_id, reply(card.caption()).media(media)).await),
        None => None,
    };
    let sent = match with_media {
        Some(Err(error)) if error.is_refused() => {
            // The file is gone, or the chat allows no media.
            warn!("Sending game {} without media: {error}", game.address);
            tg.send(chat_id, reply(card.text())).await
        }
        Some(sent) => sent,
        None => tg.send(chat_id, reply(card.text())).await,
    };
    sent.map(|message| GameMessage { chat_id, message_id: message.message_id })
}

/// Shows a new state in all chats of a game, at once or after the pause since the last one.
pub fn update(app: &Arc<App>, game: GameView) {
    let address = game.address;
    // The messages keep the last state that the bot could read.
    if game.stage != Stage::Unknown && app.states.games.board.change(game) {
        drop(app.tasks.spawn("messages of a game", keep_current(app.clone(), address)));
    }
}

async fn keep_current(app: Arc<App>, game: Address) {
    while let Some(version) = app.states.games.board.next(&game).await {
        // Its own task, because one slow chat must not hold back the next state.
        drop(app.tasks.spawn("edits of a game", edit_everywhere(app.clone(), version)));
    }
}

async fn edit_everywhere(app: Arc<App>, version: Version) {
    let messages = match app.stores.games.messages(&version.game.address.to_base58()) {
        Ok(messages) => messages,
        Err(error) => return warn!("Could not find the messages of game {}: {error}", version.game.address),
    };
    let card = Card::draw(&app, &version.game).await;
    let edit = async |message: GameMessage| drop(edit_current(&app, &version, &card, message.chat_id).await);
    stream::iter(messages).for_each_concurrent(CHATS_AT_ONCE, edit).await;
}

/// Shows a state in one chat, unless a newer one is drawn. An error means that the chat gets it
/// later.
pub async fn edit_current(app: &Arc<App>, version: &Version, card: &Card, chat_id: i64) -> anyhow::Result<()> {
    let (address, number) = (version.game.address, version.number);
    let is_wanted = {
        let app = app.clone();
        move || app.states.games.board.is_drawn(&address, number)
    };
    // In the queue it would take the place of the newer one.
    if !is_wanted() {
        return Ok(());
    }
    let tg = app.tg.while_wanted(is_wanted);
    let edit = refresh(app, &tg, &version.game, card, chat_id);
    let Some(edited) = app.states.games.edits.run((address, chat_id), edit).await else { return Ok(()) };
    if matches!(&edited, Err(error) if matches!(error.downcast_ref(), Some(TgError::Unwanted { .. }))) {
        return Ok(());
    }
    // After an older state, the chat still misses the newest one, and after the last card alone, it
    // misses who won.
    let newest = app.states.games.board.newest(&address);
    let is_all = newest.is_some_and(|newest| newest.number == number && !is_over(&newest.game));
    if is_all || edited.as_ref().is_err_and(|error| !is_final(error)) {
        note(app, &address, chat_id, &edited);
    }
    edited
}

/// Edits the message of a chat, or sends it again when somebody deleted it.
async fn refresh(app: &App, tg: &Telegram, game: &GameView, card: &Card, chat_id: i64) -> anyhow::Result<()> {
    let _turn = turn_to_send(app, &game.address, chat_id).await;
    let Some(message) = message_in(app, &game.address, chat_id)? else { return Ok(()) };
    if !message.is_lost() {
        let at = MessageRef { chat_id, message_id: message.message_id };
        match edit(tg, card, at, media(app, game.kind, chat_id)).await {
            Err(error) if error.is_message_missing() => {}
            edited => return Ok(edited?),
        }
    }
    let message = send(app, tg, game, card, chat_id, None).await?;
    Ok(app.stores.games.save_message(&game.address.to_base58(), message, now_ms())?)
}

/// Edits a message in the first way that it accepts. Nobody knows whether it has media: the
/// settings of the chat can be newer than the message.
async fn edit(tg: &Telegram, card: &Card, at: MessageRef, media: Option<Media>) -> Result<(), TgError> {
    enum Way {
        Media(Media),
        Caption,
        Text,
    }
    let ways = match media {
        Some(media) if card.is_over => vec![Way::Media(media), Way::Text, Way::Caption],
        Some(_) => vec![Way::Caption, Way::Text],
        None => vec![Way::Text, Way::Caption],
    };
    let mut edited = Ok(());
    for way in ways {
        edited = match way {
            Way::Media(media) => tg.edit_media(at, &card.caption().media(media)).await,
            Way::Caption => tg.edit_caption(at, &card.caption()).await,
            Way::Text => tg.edit_text(at, &card.text()).await,
        };
        match &edited {
            Err(error) if error.is_not_modified() => return Ok(()),
            Err(error) if error.has_nothing_to_edit() || error.is_bad_media() => {}
            _ => return edited,
        }
    }
    edited
}

/// Shows the end of a game in all its chats, and then who won. An error means that a chat still
/// misses something. Repeating it sends nothing twice.
pub async fn finish(app: &App, game: &GameView) -> anyhow::Result<()> {
    app.states.games.board.draw(game.clone());
    let end = End::read(app, game).await;
    let messages = app.stores.games.messages(&game.address.to_base58())?;
    let chats = stream::iter(messages).map(|message| end.show(app, message.chat_id));
    let shown: Vec<anyhow::Result<()>> = chats.buffer_unordered(CHATS_AT_ONCE).collect().await;
    shown.into_iter().collect()
}

/// Shows the last state of a game in one chat, without telling again who won.
pub async fn redraw(app: &App, game: &GameView, chat_id: i64) -> anyhow::Result<()> {
    let card = Card::draw(app, game).await;
    let edit = refresh(app, &app.tg, game, &card, chat_id);
    // Without an answer, a newer edit took the place of this one.
    app.states.games.edits.run((game.address, chat_id), edit).await.unwrap_or(Ok(()))
}

/// What each chat gets at the end of a game.
pub struct End<'a> {
    game: &'a GameView,
    card: Card,
    result: Option<String>,
}

impl<'a> End<'a> {
    pub async fn read(app: &App, game: &'a GameView) -> Self {
        let card = Card::draw(app, game).await;
        let result = match &game.stage {
            Stage::Won { winner, prize, .. } => {
                let price = app.prices.quote(&game.token.mint).await.map(|quote| quote.usd);
                let worth = Worth::new(&game.token, *prize, price);
                let prize = if *prize > 0 { game_text::winner_prize(worth.money()) } else { String::new() };
                let winner = Named::new(app, winner);
                Some(format!("🏆 <b>{}</b> won the {}!{prize}", winner.inline().html(), game.kind.name()))
            }
            _ => None,
        };
        Self { game, card, result }
    }

    pub async fn show(&self, app: &App, chat_id: i64) -> anyhow::Result<()> {
        let address = self.game.address;
        let work = async {
            let edited = refresh(app, &app.tg, self.game, &self.card, chat_id).await;
            let told = self.tell(app, chat_id).await;
            edited.or_else(|error| self.accept(chat_id, error)).and(told.or_else(|error| self.accept(chat_id, error)))
        };
        let shown = app.states.games.edits.run((address, chat_id), work).await;
        let shown = shown.unwrap_or_else(|| Err(anyhow::anyhow!("Another edit of game {address} came first")));
        note(app, &address, chat_id, &shown);
        shown
    }

    /// Sends the result as a reply to the message of the game.
    async fn tell(&self, app: &App, chat_id: i64) -> anyhow::Result<()> {
        let (games, address) = (&app.stores.games, self.game.address.to_base58());
        let Some(result) = &self.result else { return Ok(()) };
        let _turn = turn_to_send(app, &self.game.address, chat_id).await;
        // Without a message, the edit before this has the error.
        let message = message_in(app, &self.game.address, chat_id)?.filter(|message| !message.is_lost());
        let Some(message) = message else { return Ok(()) };
        if games.has_result(&address, chat_id)? {
            return Ok(());
        }
        app.tg.send(chat_id, Outgoing::html(result).reply_to(message.message_id).no_preview()).await?;
        Ok(games.save_result(&address, message, now_ms())?)
    }

    /// Nothing more can be done for a chat that refuses the message.
    fn accept(&self, chat_id: i64, error: anyhow::Error) -> anyhow::Result<()> {
        if !is_final(&error) {
            return Err(error);
        }
        warn!("Chat {chat_id} does not see the end of game {}: {error}", self.game.address);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::{json, Value};
    use tokio::time::{sleep, Instant};

    use super::super::testing::{app, coinflip, damage, player, save, won, GAME, GROUP};
    use super::*;
    use crate::games::Player;
    use crate::store::chats::NO_MEDIA;
    use crate::testing::TestApp;

    const FEED: i64 = -200;
    const NO_TEXT: &str = "Bad Request: there is no text in the message to edit";
    const NO_CAPTION: &str = "Bad Request: there is no caption in the message to edit";
    const DELETED: &str = "Bad Request: message to edit not found";

    fn players(count: u8) -> Vec<Player> {
        (0..count).map(|id| player(id, &format!("p{id}"))).collect()
    }

    fn end() -> GameView {
        won(&players(2), &player(1, "<p1>"))
    }

    fn sent_id(test: &TestApp, chat_id: i64) -> Option<i32> {
        message_in(&test.app, &GAME, chat_id).unwrap().map(|message| message.message_id)
    }

    fn joined(call: &Value) -> &str {
        let text = call["caption"].as_str().or(call["text"].as_str()).unwrap();
        text.split(" • ").nth(2).unwrap().split(' ').next().unwrap()
    }

    fn without_media(test: &TestApp) {
        let change = |settings: &mut crate::store::chats::GameSettings| {
            settings.coinflip_video_id = Some(NO_MEDIA.into());
        };
        test.app.stores.chats.update_game_settings(GROUP, 1, change).unwrap();
    }

    async fn settle(test: &TestApp) {
        assert!(test.app.tasks.wait_idle(Duration::from_secs(3600)).await);
    }

    #[tokio::test]
    async fn a_chat_gets_the_message_once() {
        let test = app();
        let game = coinflip(&players(1));
        save(&test, &game, &[]);
        deliver(&test.app, &game, GROUP, Some(5)).await.unwrap();
        deliver(&test.app, &game, GROUP, Some(5)).await.unwrap();
        let sent = test.tg.calls("sendVideo");
        assert_eq!((sent.len(), sent_id(&test, GROUP)), (1, Some(1001)));
        assert_eq!((joined(&sent[0]), &sent[0]["reply_parameters"]), ("1/3", &json!({ "message_id": 5 })));
        assert_eq!(sent[0]["reply_markup"]["inline_keyboard"][0][0]["text"], "🎮 Join");
        test.app.stores.games.reserve_delivery(&GAME.to_base58(), FEED, now_ms()).unwrap();
        let error = deliver(&test.app, &game, FEED, None).await.unwrap_err();
        assert!(error.to_string().ends_with(" is on its way") && !is_final(&error));
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_message_comes_once() {
        let lost = || {
            let test = app();
            save(&test, &coinflip(&[]), &[]);
            let message = GameMessage { chat_id: GROUP, message_id: 0 };
            test.app.stores.games.save_message(&GAME.to_base58(), message, now_ms()).unwrap();
            test.tg.delay("sendVideo", Duration::from_secs(1));
            test
        };
        let (test, old, new, end) = (lost(), coinflip(&players(1)), coinflip(&players(2)), end());
        let (sent, shown) = tokio::join!(deliver(&test.app, &old, GROUP, None), finish(&test.app, &end));
        assert!(sent.is_ok() && shown.is_ok());
        assert_eq!(test.tg.methods(), ["sendVideo", "editMessageMedia", "sendMessage"]);
        assert_eq!(test.tg.calls("editMessageMedia")[0]["message_id"], 1001);
        assert_eq!(test.tg.calls("sendMessage")[0]["reply_parameters"], json!({ "message_id": 1001 }));

        let test = lost();
        let (shown, sent) = tokio::join!(redraw(&test.app, &new, GROUP), deliver(&test.app, &old, GROUP, None));
        assert!(shown.is_ok() && sent.is_ok());
        assert_eq!((test.tg.methods(), sent_id(&test, GROUP)), (vec!["sendVideo".to_string()], Some(1001)));
        assert_eq!(joined(&test.tg.calls("sendVideo")[0]), "2/3");
    }

    #[tokio::test(start_paused = true)]
    async fn a_chat_with_the_message_does_not_wait_for_an_edit() {
        let (test, game) = (app(), coinflip(&players(1)));
        save(&test, &game, &[GROUP]);
        test.tg.delay("editMessageCaption", Duration::from_secs(30));
        let start = Instant::now();
        let join = async {
            deliver(&test.app, &game, GROUP, None).await.unwrap();
            start.elapsed()
        };
        let (edited, waited) = tokio::join!(redraw(&test.app, &game, GROUP), join);
        assert!(edited.is_ok());
        assert_eq!((waited, start.elapsed()), (Duration::ZERO, Duration::from_secs(30)));
        assert_eq!(test.tg.methods(), ["editMessageCaption"]);
    }

    #[tokio::test]
    async fn a_message_that_was_not_sent_can_be_sent_again() {
        let test = app();
        let game = coinflip(&players(1));
        save(&test, &game, &[]);
        test.tg.limit("sendVideo", 100);
        let error = deliver(&test.app, &game, GROUP, None).await.unwrap_err();
        assert!(!is_final(&error) && sent_id(&test, GROUP).is_none());
        test.tg.refuse("sendVideo", 400, "Bad Request: not enough rights to send videos to the chat");
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked from the supergroup chat");
        assert!(is_final(&deliver(&test.app, &game, GROUP, None).await.unwrap_err()));
        test.tg.refuse("sendVideo", 400, "Bad Request: wrong file identifier/HTTP URL specified");
        deliver(&test.app, &game, GROUP, None).await.unwrap();
        assert_eq!(test.tg.methods(), ["sendVideo", "sendVideo", "sendMessage", "sendVideo", "sendMessage"]);
        assert_eq!(joined(&test.tg.calls("sendMessage")[1]), "1/3");
        assert_eq!(sent_id(&test, GROUP), Some(1001));
    }

    #[test]
    fn some_refusals_are_final() {
        let refused = |code, migrate_to_chat_id| {
            let (method, description) = ("sendMessage".to_string(), String::new());
            anyhow::Error::from(TgError::Refused { method, code, description, retry_after: None, migrate_to_chat_id })
        };
        let decode = TgError::Decode { method: "sendMessage".into(), reason: "x".into() };
        assert!(is_final(&refused(400, None)) && is_final(&refused(403, None)) && is_final(&decode.into()));
        for passing in [refused(400, Some(-300)), refused(429, None), refused(502, None), anyhow::anyhow!("disk")] {
            assert!(!is_final(&passing), "{passing}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn many_joins_become_few_edits() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP, FEED]);
        for count in 1..=3 {
            update(&test.app, coinflip(&players(count)));
            sleep(Duration::from_secs(1)).await;
        }
        assert_eq!(test.tg.calls("editMessageCaption").iter().map(joined).collect::<Vec<_>>(), ["1/3"; 2]);
        settle(&test).await;
        let edits = test.tg.calls("editMessageCaption");
        assert_eq!(edits.iter().map(joined).collect::<Vec<_>>(), ["1/3", "1/3", "3/3", "3/3"]);
        let mut places: Vec<_> =
            edits[2..].iter().map(|edit| (edit["chat_id"].clone(), edit["message_id"].clone())).collect();
        places.sort_by_key(|place| place.0.as_i64());
        assert_eq!(places, [(json!(FEED), json!(51)), (json!(GROUP), json!(50))]);
        update(&test.app, GameView { stage: Stage::Unknown, ..coinflip(&[]) });
        settle(&test).await;
        assert_eq!(test.tg.methods().len(), 4, "an unknown state changes nothing");
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_chat_does_not_hold_back_the_others() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP, FEED]);
        test.tg.limit("editMessageCaption", 30);
        update(&test.app, coinflip(&players(1)));
        sleep(Duration::from_secs(1)).await;
        update(&test.app, coinflip(&players(2)));
        sleep(Duration::from_secs(9)).await;
        let edits = |test: &TestApp| -> Vec<(i64, String)> {
            let calls = test.tg.calls("editMessageCaption");
            calls.iter().map(|edit| (edit["chat_id"].as_i64().unwrap(), joined(edit).to_string())).collect()
        };
        let first = [(FEED, "1/3".to_string()), (GROUP, "1/3".into()), (GROUP, "2/3".into())];
        assert_eq!(edits(&test), first);
        settle(&test).await;
        assert_eq!(edits(&test)[3..], [(FEED, "2/3".to_string())], "the outdated edit is not repeated");
    }

    #[tokio::test(start_paused = true)]
    async fn an_outdated_state_changes_nothing() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP]);
        let old = test.app.states.games.board.draw(coinflip(&players(1)));
        let card = Card::draw(&test.app, &old.game).await;
        test.tg.delay("editMessageCaption", Duration::from_secs(1));
        let newer = async {
            // The edits of a chat have one place for the next one, and the newest state has it.
            let new = test.app.states.games.board.draw(coinflip(&players(2)));
            let card = Card::draw(&test.app, &new.game).await;
            edit_current(&test.app, &new, &card, GROUP).await
        };
        let older = async {
            sleep(Duration::from_millis(500)).await;
            edit_current(&test.app, &old, &card, GROUP).await
        };
        let running = redraw(&test.app, &old.game, GROUP);
        let (first, second, third) = tokio::join!(running, newer, older);
        assert!(first.is_ok() && second.is_ok() && third.is_ok());
        assert_eq!(test.tg.calls("editMessageCaption").iter().map(joined).collect::<Vec<_>>(), ["1/3", "2/3"]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_edit_that_waits_makes_room_for_a_newer_one() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP]);
        test.tg.delay("editMessageCaption", Duration::from_secs(1));
        let show = async |count: u8| {
            sleep(Duration::from_millis(count.into())).await;
            let version = test.app.states.games.board.draw(coinflip(&players(count)));
            let card = Card::draw(&test.app, &version.game).await;
            edit_current(&test.app, &version, &card, GROUP).await
        };
        let (first, second, third) = tokio::join!(show(1), show(2), show(3));
        assert!(first.is_ok() && second.is_ok() && third.is_ok());
        assert_eq!(test.tg.calls("editMessageCaption").iter().map(joined).collect::<Vec<_>>(), ["1/3", "3/3"]);
        assert!(test.app.stores.games.late_chats(0).unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_card_does_not_stand_for_the_winner() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP]);
        for (game, missing) in [(coinflip(&players(1)), 0), (end(), 1)] {
            test.app.stores.games.save_late_chat(&GAME.to_base58(), GROUP, now_ms()).unwrap();
            update(&test.app, game);
            settle(&test).await;
            assert_eq!(test.app.stores.games.late_chats(0).unwrap().len(), missing);
        }
        assert_eq!(test.tg.methods(), ["editMessageCaption", "editMessageMedia"]);
        // A chat that could not get the card misses the end too.
        test.app.stores.games.forget_late_chat(&GAME.to_base58(), GROUP).unwrap();
        test.tg.refuse("editMessageMedia", 499, "odd");
        update(&test.app, end());
        settle(&test).await;
        assert_eq!(test.app.stores.games.late_chats(0).unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_edit_is_not_repeated() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP]);
        for (code, description) in [(403, "Forbidden: bot was kicked"), (499, "odd")] {
            test.tg.refuse("editMessageCaption", code, description);
            let before = test.tg.methods().len();
            update(&test.app, coinflip(&players(1)));
            settle(&test).await;
            assert_eq!(test.tg.methods().len(), before + 1, "{description}");
        }
    }

    #[tokio::test]
    async fn an_edit_finds_out_whether_the_message_has_media() {
        let test = app();
        let game = coinflip(&players(1));
        save(&test, &game, &[GROUP]);
        let edit = async |game: &GameView| {
            let (before, card) = (test.tg.methods().len(), Card::draw(&test.app, game).await);
            let edited = refresh(&test.app, &test.app.tg, game, &card, GROUP).await;
            (edited.is_ok(), test.tg.methods()[before..].to_vec())
        };
        let (caption, text, media) = ("editMessageCaption", "editMessageText", "editMessageMedia");
        test.tg.refuse(caption, 400, "Bad Request: message is not modified");
        assert_eq!(edit(&game).await, (true, vec![caption.into()]));
        test.tg.refuse(caption, 400, NO_CAPTION);
        assert_eq!(edit(&game).await, (true, vec![caption.into(), text.into()]));
        test.tg.refuse(media, 400, "Bad Request: wrong file identifier/HTTP URL specified");
        test.tg.refuse(text, 400, NO_TEXT);
        assert_eq!(edit(&end()).await, (true, vec![media.into(), text.into(), caption.into()]));
        test.tg.refuse(caption, 400, NO_CAPTION);
        test.tg.refuse(text, 400, NO_TEXT);
        assert_eq!(edit(&game).await, (false, vec![caption.into(), text.into()]));
        without_media(&test);
        assert_eq!(edit(&end()).await, (true, vec![text.into()]));
        test.tg.refuse(text, 400, NO_TEXT);
        assert_eq!(edit(&game).await, (true, vec![text.into(), caption.into()]));
        let other = GameView { address: Address([1; 32]), ..game };
        assert_eq!(edit(&other).await, (true, vec![]), "a game without a message");
    }

    #[tokio::test]
    async fn a_deleted_message_is_sent_again() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP]);
        test.tg.refuse("editMessageCaption", 400, DELETED);
        update(&test.app, coinflip(&players(1)));
        settle(&test).await;
        assert_eq!(test.tg.methods(), ["editMessageCaption", "sendVideo"]);
        assert_eq!(test.tg.calls("sendVideo")[0].get("reply_parameters"), None);
        assert_eq!(sent_id(&test, GROUP), Some(1001));
        test.tg.refuse("editMessageMedia", 400, DELETED);
        finish(&test.app, &end()).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage")[0]["reply_parameters"], json!({ "message_id": 1002 }));
    }

    #[tokio::test]
    async fn every_chat_sees_the_end_and_the_winner_once() {
        let test = app();
        save(&test, &end(), &[GROUP, FEED]);
        finish(&test.app, &end()).await.unwrap();
        finish(&test.app, &end()).await.unwrap();
        let edits = test.tg.calls("editMessageMedia");
        assert_eq!((edits.len(), edits[0].get("reply_markup")), (4, None));
        assert!(edits[0]["media"]["caption"].as_str().unwrap().contains("\n\nWinner: &lt;p1&gt;\n\n"));
        let results = test.tg.calls("sendMessage");
        assert_eq!(results.len(), 2);
        let expected = json!({
            "chat_id": GROUP, "text": "🏆 <b>&lt;p1&gt;</b> won the coinflip! Prize: <code>2.97</code> TIMBA",
            "parse_mode": "HTML", "link_preview_options": { "is_disabled": true }, "reply_parameters": { "message_id": 50 },
        });
        assert!(results.contains(&expected), "{results:?}");
    }

    #[tokio::test]
    async fn a_game_without_a_winner_or_a_prize_says_less() {
        let test = app();
        save(&test, &end(), &[GROUP]);
        finish(&test.app, &GameView { stage: Stage::Cancelled, ..end() }).await.unwrap();
        assert_eq!(test.tg.methods(), ["editMessageMedia"]);
        let stage = Stage::Won { winner: player(1, "p1"), prize: 0, signature: None };
        finish(&test.app, &GameView { stage, ..end() }).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage")[0]["text"], "🏆 <b>p1</b> won the coinflip!");
    }

    #[tokio::test]
    async fn the_end_is_repeated_until_each_chat_has_it() {
        let test = app();
        save(&test, &end(), &[GROUP]);
        test.tg.limit("editMessageMedia", 100);
        assert!(finish(&test.app, &end()).await.is_err());
        finish(&test.app, &end()).await.unwrap();
        assert_eq!(test.tg.methods(), ["editMessageMedia", "sendMessage", "editMessageMedia"]);
        let test = app();
        save(&test, &end(), &[GROUP]);
        test.tg.limit("sendMessage", 100);
        assert!(finish(&test.app, &end()).await.is_err());
        finish(&test.app, &end()).await.unwrap();
        finish(&test.app, &end()).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage").len(), 2);
    }

    #[tokio::test]
    async fn a_chat_that_refuses_the_end_does_not_ask_for_it_again() {
        let test = app();
        save(&test, &end(), &[GROUP]);
        test.tg.refuse("editMessageMedia", 403, "Forbidden: bot was kicked");
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked");
        finish(&test.app, &end()).await.unwrap();
        assert_eq!(test.tg.methods(), ["editMessageMedia", "sendMessage"]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_open_state_never_replaces_the_end() {
        let test = app();
        save(&test, &end(), &[GROUP]);
        test.tg.limit("editMessageCaption", 30);
        update(&test.app, coinflip(&players(1)));
        sleep(Duration::from_secs(1)).await;
        update(&test.app, coinflip(&players(2)));
        finish(&test.app, &end()).await.unwrap();
        update(&test.app, coinflip(&players(3)));
        settle(&test).await;
        assert_eq!(test.tg.methods(), ["editMessageCaption", "editMessageMedia", "sendMessage"]);
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_that_waits_for_another_edit_comes_again() {
        let test = app();
        save(&test, &end(), &[GROUP]);
        test.tg.delay("editMessageMedia", Duration::from_secs(1));
        let game = end();
        let end = End::read(&test.app, &game).await;
        let (first, second, third) =
            tokio::join!(end.show(&test.app, GROUP), end.show(&test.app, GROUP), end.show(&test.app, GROUP));
        assert!(first.is_ok() && second.is_err() && third.is_ok());
        assert_eq!(test.tg.calls("sendMessage").len(), 1);
    }

    #[tokio::test]
    async fn a_chat_can_turn_media_off() {
        let test = app();
        let game = coinflip(&players(1));
        save(&test, &game, &[]);
        without_media(&test);
        deliver(&test.app, &game, GROUP, None).await.unwrap();
        update(&test.app, coinflip(&players(2)));
        settle(&test).await;
        assert_eq!(test.tg.methods(), ["sendMessage", "editMessageText"]);
    }

    #[tokio::test]
    async fn an_edit_without_a_database_is_not_repeated() {
        let test = app();
        save(&test, &coinflip(&[]), &[GROUP]);
        let game = coinflip(&players(1));
        test.app.states.games.board.change(game.clone());
        let version = test.app.states.games.board.next(&GAME).await.unwrap();
        let card = Card::draw(&test.app, &game).await;
        damage(&test, "games.sqlite", "DROP TABLE game_messages");
        assert!(edit_current(&test.app, &version, &card, GROUP).await.is_err());
        assert!(test.tg.methods().is_empty());
    }
}
