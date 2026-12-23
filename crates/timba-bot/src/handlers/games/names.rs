//! Names of players, as messages about games show them.

use std::time::Duration;

use futures::{stream, StreamExt};
use timba_runtime::env::js_trim;
use timba_runtime::warn;

use crate::app::App;
use crate::format::short_mint;
use crate::game_text;
use crate::games::{GameView, Player, Stage};
use crate::telegram::display::{display_name, without_mention};
use crate::telegram::harmless;

/// Longer names are cut.
const NAME_LENGTH: usize = 64;
/// In larger games, the bot asks Telegram only for the creator and the winner.
const ASKED_PLAYERS: usize = 100;
const ASKED_AT_ONCE: usize = 8;
/// A message does not wait longer for names.
const PATIENCE: Duration = Duration::from_secs(5);

/// A name that a message can show. An empty name has none.
pub fn presentable(name: &str) -> Option<String> {
    let name: String = js_trim(name).chars().take(NAME_LENGTH).collect();
    (!name.is_empty()).then(|| harmless(&name))
}

/// The name that someone had, for a list that must not notify them.
pub fn quiet(name: &str) -> String {
    presentable(name).map_or_else(|| "Player".into(), |name| without_mention(&name))
}

/// How messages name a player: by name, or with a link to the wallet.
pub struct Named {
    name: Option<String>,
    address: String,
    label: String,
}

impl Named {
    pub fn new(app: &App, player: &Player) -> Self {
        let saved = || app.stores.games.player_display_name(&player.telegram_id?.to_string()).ok()?;
        let name = player.name.clone().or_else(saved).and_then(|name| presentable(&name));
        Self { name, ..Self::wallet(player) }
    }

    /// Only the wallet.
    pub fn wallet(player: &Player) -> Self {
        let address = player.address.to_base58();
        Self { name: None, label: format!("Wallet {}", short_mint(&address)), address }
    }

    /// Somebody that no database knows.
    pub fn unknown() -> Self {
        Self { name: Some("Unknown".into()), address: String::new(), label: String::new() }
    }

    fn text<'a>(&'a self, label: Option<&'a str>) -> game_text::Player<'a> {
        match &self.name {
            Some(name) => game_text::Player::Name(name),
            None => game_text::Player::Wallet { address: &self.address, label },
        }
    }

    /// For a sentence: a wallet is its short address.
    pub fn inline(&self) -> game_text::Player<'_> {
        self.text(None)
    }

    /// For the list of players.
    pub fn listed(&self) -> game_text::Player<'_> {
        self.text(Some(&self.label))
    }
}

/// The name behind an ID in the database, for a list that must not notify anybody. Asks the chat
/// for a name that the bot does not know.
pub async fn quiet_name(app: &App, chat_id: Option<i64>, id: &str) -> String {
    let saved = || app.stores.games.player_display_name(id).ok()?.and_then(|name| presentable(&name));
    let Ok(telegram_id) = id.parse() else {
        // The ID of a wallet of another app is its address.
        return format!("Wallet {}", short_mint(id));
    };
    if let (None, Some(chat_id), Ok(address)) = (saved(), chat_id, app.wallet.address(telegram_id)) {
        ask(app, chat_id, &Player { address, telegram_id: Some(telegram_id), name: None }).await;
    }
    saved().map_or_else(|| format!("Player {id}"), |name| without_mention(&name))
}

/// Asks Telegram for the names in a game that the bot does not know, and saves them.
pub async fn look_up(app: &App, game: &GameView) {
    let Some(chat_id) = game.chat_id else { return };
    let winner = match &game.stage {
        Stage::Won { winner, .. } => Some(winner),
        _ => None,
    };
    let players = if game.players.len() <= ASKED_PLAYERS { game.players.as_slice() } else { &[] };
    let people = [game.creator.as_ref(), winner].into_iter().flatten().chain(players);
    let asking = stream::iter(people).for_each_concurrent(ASKED_AT_ONCE, |player| ask(app, chat_id, player));
    if tokio::time::timeout(PATIENCE, asking).await.is_err() {
        warn!("Telegram is slow to name the players of {}", game.address);
    }
}

async fn ask(app: &App, chat_id: i64, player: &Player) {
    let Some(telegram_id) = player.telegram_id.filter(|_| player.name.is_none()) else { return };
    let (asked, id) = (&app.states.games.asked_names, telegram_id.to_string());
    if asked.get(&telegram_id).is_some() || matches!(app.stores.games.player_display_name(&id), Ok(Some(_))) {
        return;
    }
    asked.insert(telegram_id, ());
    let name = match app.tg.chat_member(chat_id, telegram_id).await {
        Ok(user) => display_name(Some(&user), ""),
        Err(error) => return warn!("Could not find the name of a player: {error}"),
    };
    if let Err(error) = app.stores.games.save_player(&player.address.to_base58(), &id, Some(&name)) {
        warn!("Could not save the name of a player: {error}");
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_protocol::Address;

    use super::super::testing::{app, coinflip, damage, player, stranger, won, GROUP};
    use super::*;
    use crate::testing::TestApp;

    fn members(test: &TestApp, names: &[&str]) {
        for name in names {
            let user = json!({ "id": 1, "is_bot": false, "first_name": name });
            test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": "member", "user": user } })));
        }
    }

    fn asked(test: &TestApp) -> Vec<u64> {
        test.tg.calls("getChatMember").iter().map(|call| call["user_id"].as_u64().unwrap()).collect()
    }

    #[test]
    fn a_name_is_short_and_not_empty() {
        assert_eq!(presentable("  Ana <b> ").as_deref(), Some("Ana <b>"));
        assert_eq!(presentable(&"é".repeat(65)), Some("é".repeat(64)));
        assert_eq!(presentable(" "), None);
        assert_eq!(presentable(" Error ").as_deref(), Some("E\u{2060}r\u{2060}r\u{2060}o\u{2060}r"));
        assert_eq!((quiet("@ana"), quiet(" ")), ("@\u{2060}ana".into(), "Player".into()));
    }

    #[tokio::test]
    async fn a_player_has_a_name_or_a_wallet() {
        let test = app();
        let named = |player: &Player| {
            let named = Named::new(&test.app, player);
            (named.inline().html(), named.listed().html())
        };
        let same = |name: &str| (name.to_string(), name.to_string());
        assert_eq!(named(&player(8, "<Bob>")), same("&lt;Bob&gt;"));
        assert_eq!(named(&player(8, "Error")), same("E\u{2060}r\u{2060}r\u{2060}o\u{2060}r"));
        let wallet = Address([8; 32]).to_base58();
        let link = |label: &str| format!("<a href=\"https://timba.cc/players/{wallet}\">{label}</a>");
        let short = short_mint(&wallet);
        let unknown = (link(&short), link(&format!("Wallet {short}")));
        for nameless in [player(8, ""), stranger(8)] {
            assert_eq!(named(&nameless), unknown);
        }
        test.app.stores.games.save_player(&wallet, "8", Some("Saved")).unwrap();
        assert_eq!(named(&player(8, "")), same("Saved"));
        assert_eq!(Named::wallet(&player(8, "Bob")).inline().html(), unknown.0);
    }

    #[tokio::test]
    async fn asks_once_for_each_unknown_name() {
        let test = app();
        members(&test, &["Creator", "Winner"]);
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        let everybody =
            [player(7, ""), player(8, "Known"), stranger(9), player(10, ""), player(11, ""), player(12, "")];
        let game = GameView { creator: Some(player(7, "")), ..won(&everybody, &player(10, "")) };
        test.app.stores.games.save_player("wallet", "12", Some("Saved")).unwrap();
        look_up(&test.app, &game).await;
        look_up(&test.app, &game).await;
        assert_eq!(asked(&test), [7, 10, 11]);
        assert_eq!(test.tg.calls("getChatMember")[0]["chat_id"], GROUP);
        let saved = |id: &str| test.app.stores.games.player_display_name(id).unwrap();
        assert_eq!((saved("7"), saved("10"), saved("11")), (Some("Creator".into()), Some("Winner".into()), None));
        let owner = test.app.stores.games.player_telegram_id(&Address([10; 32]).to_base58()).unwrap();
        assert_eq!(owner.as_deref(), Some("10"));
    }

    #[tokio::test]
    async fn asks_only_for_the_creator_and_the_winner_of_a_large_game() {
        for (count, expected) in [(100, 102), (101, 2)] {
            let test = app();
            let players: Vec<_> = (1..=count).map(|id| player(id, "")).collect();
            let game = GameView { creator: Some(player(200, "")), ..won(&players, &player(201, "")) };
            look_up(&test.app, &game).await;
            assert_eq!(asked(&test).len(), expected);
        }
        let test = app();
        look_up(&test.app, &GameView { chat_id: None, ..coinflip(&[player(8, "")]) }).await;
        assert_eq!(asked(&test).len(), 0, "a game of another app has no chat");
    }

    #[tokio::test(start_paused = true)]
    async fn names_do_not_hold_back_a_message() {
        let test = app();
        test.tg.hang("getChatMember");
        members(&test, &["Fast"]);
        let start = tokio::time::Instant::now();
        look_up(&test.app, &coinflip(&[player(8, ""), player(9, "")])).await;
        assert_eq!(start.elapsed(), PATIENCE);
        assert_eq!(test.app.stores.games.player_display_name("9").unwrap().as_deref(), Some("Fast"));
    }

    #[tokio::test]
    async fn a_name_that_cannot_be_saved_is_left_out() {
        let test = app();
        members(&test, &["Creator"]);
        damage(&test, "games.sqlite", "DROP TABLE player_mappings");
        look_up(&test.app, &coinflip(&[player(8, "")])).await;
        assert_eq!((asked(&test), quiet_name(&test.app, None, "8").await), (vec![8], "Player 8".into()));
    }
}
