//! The message that shows a game: its text, its buttons and its media.

use frankenstein::types::InlineKeyboardMarkup;
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::contracts::GameType;
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use super::names::{self, Named};
use crate::app::App;
use crate::format::{amount, amount_number, compact, escape_html, symbol, usd};
use crate::game_text::{self, Money};
use crate::games::{ChallengedPlayer, GameView, Player, Stage};
use crate::keyboards::Keyboard;
use crate::store::chats::{MediaType, NO_MEDIA};
use crate::telegram::display::without_mention;
use crate::telegram::{contains_raw_error_details, Media, Outgoing};
use crate::tokens::Token;

const DEFAULT_VIDEO: &str = "CgACAgEAAxkBAAMDaQ0M13GXsOvS-Sbb3E_QntmacWoAAsQGAAKOMNBHC0hnpwojqy82BA";
const LISTED_PLAYERS: usize = 250;
/// What Telegram accepts, counted without tags and in UTF-16.
const CAPTION_LENGTH: usize = 1024;
const TEXT_LENGTH: usize = 4096;

/// The type of a game with its emoji.
pub fn label(kind: GameType) -> &'static str {
    match kind {
        GameType::Coinflip => "🪙 Coinflip",
        GameType::Giveaway => "🎁 Giveaway",
    }
}

/// The button that lets people into a game. Only the challenged people can accept a challenge.
pub fn join_label(game: &GameView) -> &'static str {
    if game.challenge.is_empty() {
        "🎮 Join"
    } else {
        "⚔️ Accept"
    }
}

/// Whether a game has its result.
pub fn is_over(game: &GameView) -> bool {
    matches!(game.stage, Stage::Won { .. } | Stage::Cancelled)
}

/// The ticker of a token, as games show it. Games hold SOL as wrapped SOL.
pub fn ticker(token: &Token) -> String {
    match token.mint == WRAPPED_SOL_MINT {
        true => "WSOL".into(),
        false => symbol(&token.ticker, &token.mint.to_base58()),
    }
}

/// An amount of a token with its value.
pub struct Worth {
    amount: String,
    ticker: String,
    usd: Option<String>,
}

impl Worth {
    /// `price` is the price of one token in dollars.
    pub fn new(token: &Token, units: u64, price: Option<f64>) -> Self {
        let value = price.map(|price| amount_number(units, token.decimals) * price).filter(|value| *value > 0.0);
        Self {
            amount: amount(units, token.decimals),
            ticker: ticker(token),
            usd: value.map(|value| format!("${}", usd(value))),
        }
    }

    /// Without the ticker: `0.05 ($7.5)`.
    pub fn short(&self) -> String {
        let usd = self.usd.as_ref().map(|usd| format!(" ({usd})")).unwrap_or_default();
        compact(&self.amount) + &usd
    }

    pub fn money(&self) -> Money<'_> {
        Money { amount: &self.amount, ticker: &self.ticker, usd: self.usd.as_deref() }
    }
}

/// What a chat shows with its games.
pub fn media(app: &App, kind: GameType, chat_id: i64) -> Option<Media> {
    let settings = app.stores.chats.game_settings(chat_id).unwrap_or_else(|error| {
        warn!("Could not read the media of a chat: {error}");
        None
    });
    let settings = settings.unwrap_or_default();
    let (id, media_type) = match kind {
        GameType::Coinflip => (settings.coinflip_video_id, settings.coinflip_media_type),
        GameType::Giveaway => (settings.giveaway_video_id, settings.giveaway_media_type),
    };
    match (id, media_type) {
        (None, _) => Some(Media::Video(DEFAULT_VIDEO.into())),
        (Some(id), _) if id == NO_MEDIA => None,
        (Some(id), Some(MediaType::Photo)) => Some(Media::Photo(id)),
        (Some(id), Some(MediaType::Animation)) => Some(Media::Animation(id)),
        (Some(id), _) => Some(Media::Video(id)),
    }
}

/// A game as every chat shows it. Each chat adds its own media.
pub struct Card {
    pub is_over: bool,
    caption: String,
    text: String,
    keyboard: Option<InlineKeyboardMarkup>,
}

impl Card {
    /// Reads the names and the price that the message needs.
    pub async fn draw(app: &App, game: &GameView) -> Self {
        let address = game.address.to_base58();
        let refresh = |keyboard: Keyboard| keyboard.text("🔁 Refresh", format!("refresh_{address}")).build();
        if game.stage == Stage::Unknown {
            let text = game_text::unavailable(&address, game.kind.name());
            let keyboard = Some(refresh(Keyboard::new()));
            return Self { is_over: false, caption: text.clone(), text, keyboard };
        }
        names::look_up(app, game).await;
        let price = app.prices.quote(&game.token.mint).await.map(|quote| quote.usd);
        let mut drawing = Drawing::new(app, game, price, true);
        if contains_raw_error_details(&drawing.fit(TEXT_LENGTH)) {
            // Names next to each other can also read like a technical error.
            drawing = Drawing::new(app, game, price, false);
        }
        let is_over = is_over(game);
        Self {
            is_over,
            caption: drawing.fit(CAPTION_LENGTH),
            text: drawing.fit(TEXT_LENGTH),
            keyboard: (!is_over).then(|| refresh(Keyboard::new().text(join_label(game), format!("join_{address}")))),
        }
    }

    fn message(&self, text: &str) -> Outgoing {
        let message = Outgoing::html(text);
        match &self.keyboard {
            Some(keyboard) => message.keyboard(keyboard.clone()),
            None => message,
        }
    }

    /// For a message with media.
    pub fn caption(&self) -> Outgoing {
        self.message(&self.caption)
    }

    /// For a message without media.
    pub fn text(&self) -> Outgoing {
        self.message(&self.text)
    }
}

/// The parts of the text. Only the list of players can get shorter.
struct Drawing {
    top: String,
    players: Vec<Named>,
    /// Everybody who joined, also those without a place in the list.
    listed: usize,
    bottom: String,
    is_over: bool,
}

impl Drawing {
    /// Without `named`, wallets stand in for all names.
    fn new(app: &App, game: &GameView, price: Option<f64>, named: bool) -> Self {
        let person = |player: &Player| if named { Named::new(app, player) } else { Named::wallet(player) };
        let is_challenge = !game.challenge.is_empty();
        let shown = if is_challenge { &[] } else { game.players.as_slice() };
        let bottom = match &game.stage {
            Stage::Won { winner, signature, .. } => {
                let link = |signature: &String| {
                    format!("\n\n<a href=\"https://timba.cc/games/{}\">🔗 View game</a>", escape_html(signature))
                };
                let link = signature.as_ref().map(link).unwrap_or_default();
                format!("\n\nWinner: {}{link}", person(winner).inline().html())
            }
            Stage::Cancelled => "\nStatus: Cancelled".into(),
            Stage::Open | Stage::Unknown => {
                let seconds = (game.expires_at / 1000 - now_ms() / 1000).max(0);
                format!("\nStatus: {}\n⏰ {}", status(game, named), game_text::expires_in(seconds))
            }
        };
        Self {
            top: top(app, game, price, &game.creator.as_ref().map_or_else(Named::unknown, person), named),
            players: shown.iter().take(LISTED_PLAYERS).map(person).collect(),
            listed: shown.len(),
            bottom,
            is_over: is_over(game),
        }
    }

    /// The text with as many players as fit.
    fn fit(&self, length: usize) -> String {
        let mut shown = self.players.len();
        loop {
            let text = self.compose(shown);
            if shown == 0 || visible_length(&text) <= length {
                return text;
            }
            shown -= 1;
        }
    }

    fn compose(&self, shown: usize) -> String {
        let players: Vec<_> = self.players.iter().take(shown).map(Named::listed).collect();
        let mut text = format!("{}{}", self.top, game_text::participants(&players));
        if self.is_over && text.ends_with('\n') {
            text.pop();
        }
        if self.listed > shown {
            text += &format!("\n… and {} more", self.listed - shown);
        }
        text + &self.bottom
    }
}

/// The header and the prize.
fn top(app: &App, game: &GameView, price: Option<f64>, creator: &Named, named: bool) -> String {
    let stake = Worth::new(&game.token, game.amount, price);
    let url = app.explorer().account_url(&game.address.to_base58());
    let (url, joined) = (url.as_deref(), game.players.len() as u64);
    let header = if game.challenge.is_empty() {
        let max = game.max_players.into();
        game_text::header(label(game.kind), stake.money(), url, creator.inline(), joined, max)
    } else {
        let mention = |player: &ChallengedPlayer| {
            let name = challenged_name(player, named);
            match player.telegram_id.parse() {
                Ok(telegram_id) => game_text::mention(telegram_id, &name),
                Err(_) => escape_html(&name),
            }
        };
        let challenged: Vec<_> = game.challenge.iter().map(mention).collect();
        game_text::challenge_header(stake.money(), url, creator.inline(), &challenged, is_accepted(game))
    };
    match joined > 0 || game.pot != game.amount {
        true => header + &game_text::prize_pool(Worth::new(&game.token, game.pot, price).money()),
        false => header,
    }
}

fn challenged_name(player: &ChallengedPlayer, named: bool) -> String {
    names::presentable(&player.display_name).filter(|_| named).unwrap_or_else(|| "Player".into())
}

/// Whether everybody in a challenge plays. A winner proves it.
fn is_accepted(game: &GameView) -> bool {
    matches!(game.stage, Stage::Won { .. }) || game.players.len() > game.challenge.len()
}

fn status(game: &GameView, named: bool) -> String {
    let joined = game.players.len() as u64;
    match waiting(game) {
        Some(waiting) => {
            let name = |player: &&ChallengedPlayer| escape_html(&without_mention(&challenged_name(player, named)));
            game_text::challenge_status(&waiting.iter().map(name).collect::<Vec<_>>())
        }
        None => game_text::status(joined, game.min_players.into(), game.max_players.into()),
    }
}

/// Who still has to accept a challenge. `None` for other games, and when the bot does not know the
/// owner of a wallet that joined.
fn waiting(game: &GameView) -> Option<Vec<&ChallengedPlayer>> {
    if game.challenge.is_empty() {
        return None;
    }
    if is_accepted(game) {
        return Some(Vec::new());
    }
    let has_joined = |challenged: &ChallengedPlayer| {
        let ids = game.players.iter().filter_map(|player| player.telegram_id);
        ids.map(|id| id.to_string()).any(|id| id == challenged.telegram_id)
    };
    let waiting: Vec<_> = game.challenge.iter().filter(|player| !has_joined(player)).collect();
    // The creator has a seat from the start.
    (waiting.len() == game.challenge.len() + 1 - game.players.len().max(1)).then_some(waiting)
}

/// How long Telegram thinks a text with HTML is.
fn visible_length(html: &str) -> usize {
    let (mut length, mut hidden_until) = (0, None);
    for character in html.chars() {
        match (hidden_until, character) {
            (Some(end), _) if end == character => hidden_until = None,
            (Some(_), _) => {}
            (None, '<') => hidden_until = Some('>'),
            (None, '&') => {
                hidden_until = Some(';');
                length += 1;
            }
            (None, _) => length += character.len_utf16(),
        }
    }
    length
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_protocol::Address;

    use super::super::testing::{app, challenged, coinflip, player, stranger, won, GROUP};
    use super::*;
    use crate::keyboards::buttons;
    use crate::testing::{test_app, TestApp};

    async fn text(test: &TestApp, game: &GameView) -> String {
        Card::draw(&test.app, game).await.text
    }

    fn url(game: &GameView) -> String {
        format!("<a href=\"https://solscan.io/account/{}\">🔎</a>", game.address)
    }

    #[tokio::test]
    async fn an_open_game_shows_its_players_and_its_status() {
        let test = app();
        let game = coinflip(&[player(7, "@alice"), player(8, "<Bob>")]);
        let card = Card::draw(&test.app, &game).await;
        let expected = format!(
            "<b>🪙 Coinflip {} • 1.5 TIMBA</b>\nCreator: @alice • 2/3 players\nPrize pool: 3 TIMBA\n\n1. @alice\n\
             2. &lt;Bob&gt;\n\nStatus: ▰▰▰▰▰▰▰▱▱▱ Ready, 1 spot left\n⏰ Expires in: 1h",
            url(&game)
        )
        .replace("▰▰▰▰▰▰▰▱▱▱", "▰▰▱");
        assert_eq!((&card.text, &card.caption, card.is_over), (&expected, &expected, false));
        let address = game.address;
        let row = [("🎮 Join", format!("join_{address}")), ("🔁 Refresh", format!("refresh_{address}"))];
        assert_eq!(buttons(&card.keyboard.unwrap()), [row.map(|(label, data)| (label.to_string(), data))]);
    }

    #[tokio::test]
    async fn a_game_that_is_over_shows_its_end_and_no_buttons() {
        let test = app();
        let players = [player(7, "@alice"), player(8, "Bob")];
        let game = won(&players, &players[1]);
        let card = Card::draw(&test.app, &game).await;
        let top = format!(
            "<b>🪙 Coinflip {} • 1.5 TIMBA</b>\nCreator: @alice • 2/3 players\nPrize pool: 3 TIMBA\n",
            url(&game)
        );
        let link = "\n\n<a href=\"https://timba.cc/games/sig1\">🔗 View game</a>";
        assert_eq!(card.text, format!("{top}\n1. @alice\n2. Bob\n\nWinner: Bob{link}"));
        assert!(card.is_over && card.keyboard.is_none());
        let winner = Stage::Won { winner: stranger(3), prize: 1, signature: None };
        let end = text(&test, &GameView { stage: winner, ..game.clone() }).await;
        let wallet = Address([3; 32]);
        assert!(
            end.contains(&format!("\nWinner: <a href=\"https://timba.cc/players/{wallet}\">"))
                && !end.contains("View game")
        );
        let cancelled = text(&test, &GameView { stage: Stage::Cancelled, ..game }).await;
        assert_eq!(cancelled, format!("{top}\n1. @alice\n2. Bob\nStatus: Cancelled"));
        let nobody = GameView { kind: GameType::Giveaway, pot: 1_500_000, stage: Stage::Cancelled, ..coinflip(&[]) };
        let cancelled = text(&test, &nobody).await;
        assert!(cancelled.ends_with("\nCreator: @alice • 0/3 players\nStatus: Cancelled"), "{cancelled}");
    }

    #[tokio::test]
    async fn a_giveaway_without_players_repeats_no_prize() {
        let test = app();
        let game = GameView { kind: GameType::Giveaway, pot: 1_500_000, max_players: 20, ..coinflip(&[]) };
        let expected = format!(
            "<b>🎁 Giveaway {} • 1.5 TIMBA</b>\nCreator: @alice • 0/20 players\n\
             Status: ▱▱▱▱▱▱▱▱▱▱ Needs 2 more players to start\n⏰ Expires in: 1h",
            url(&game)
        );
        assert_eq!(text(&test, &game).await, expected);
        let nobody = text(&test, &GameView { creator: None, ..game.clone() }).await;
        assert!(nobody.contains("\nCreator: Unknown • 0/20 players\n"), "{nobody}");
        let expired = text(&test, &GameView { pot: 1, expires_at: 5, ..game }).await;
        assert!(
            expired.contains("\nPrize pool: 0.000001 TIMBA\n") && expired.ends_with("⏰ Expires in: 0s"),
            "{expired}"
        );
    }

    #[tokio::test]
    async fn amounts_have_a_value_when_the_token_has_a_price() {
        let test = test_app();
        let game = coinflip(&[player(7, "@alice"), player(8, "Bob")]);
        let mint = game.token.mint.to_base58();
        test.http.json("/price", 200, json!({ mint: { "usdPrice": 2.0 } }));
        let text = text(&test, &game).await;
        assert!(text.contains("• 1.5 TIMBA ($3)</b>") && text.contains("Prize pool: 3 TIMBA ($6)\n"), "{text}");
        for (units, price) in [(0, Some(2.0)), (5, None), (5, Some(0.0))] {
            assert_eq!(Worth::new(&game.token, units, price).money().usd, None);
        }
    }

    #[tokio::test]
    async fn a_stake_is_exact_and_the_prize_pool_is_short() {
        let test = app();
        let two = coinflip(&[player(7, "@alice"), player(8, "Bob")]);
        for (amount, stake, pool) in [
            (1_299_990_000, "1,299.99", "2.5k"),
            (1_500_000_000, "1.5k", "3k"),
            (1_250_000_000_001, "1,250,000.000001", "2.5M"),
        ] {
            let game = GameView { amount, pot: 2 * amount, ..two.clone() };
            let shown = text(&test, &game).await;
            assert!(shown.contains(&format!("• {stake} TIMBA</b>")), "{shown}");
            assert!(shown.contains(&format!("Prize pool: {pool} TIMBA\n")), "{shown}");
            let challenge =
                text(&test, &GameView { amount, challenge: vec![challenged(8, "Bob")], ..two.clone() }).await;
            assert!(challenge.contains(&format!("• {stake} TIMBA</b>")), "{challenge}");
        }
    }

    #[test]
    fn a_ticker_is_short_and_sol_is_wrapped() {
        let token = |mint, ticker: &str| Token { mint, ticker: ticker.into(), decimals: 9, native: false };
        assert_eq!(ticker(&token(WRAPPED_SOL_MINT, "SOL")), "WSOL");
        assert_eq!(ticker(&token(Address([5; 32]), "A VERY LONG NAME")), "A VERY LO…");
    }

    #[tokio::test]
    async fn a_challenge_names_who_is_missing() {
        let test = app();
        let all = vec![challenged(8, "@bob"), challenged(9, "<Cid>")];
        let game = |players: &[Player]| GameView { challenge: all.clone(), ..coinflip(players) };
        let (alice, bob, cid) = (player(7, "@alice"), player(8, "@bob"), player(9, "Cid"));
        let bob_link = "<a href=\"tg://user?id=8\">@bob</a>";
        let cid_link = "<a href=\"tg://user?id=9\">&lt;Cid&gt;</a>";
        let open = game(std::slice::from_ref(&alice));
        let expected = format!(
            "<b>⚔️ Challenge {} • 1.5 TIMBA</b>\n@alice challenged {bob_link} and {cid_link}\nPrize pool: 1.5 TIMBA\n\n\
             Status: Waiting for @\u{2060}bob and &lt;Cid&gt; to accept\n⏰ Expires in: 1h",
            url(&open)
        );
        let card = Card::draw(&test.app, &open).await;
        assert_eq!(card.text, expected);
        assert_eq!(buttons(&card.keyboard.unwrap())[0][0].0, "⚔️ Accept");
        for (players, status) in [
            (vec![], "Status: Waiting for @\u{2060}bob and &lt;Cid&gt; to accept\n"),
            (vec![alice.clone(), bob.clone()], "Status: Waiting for &lt;Cid&gt; to accept\n"),
            (vec![alice.clone(), stranger(3)], "Status: ▰▰▱ Ready, 1 spot left\n"),
            (vec![alice.clone(), bob.clone(), cid.clone()], "Status: Accepted, drawing soon\n"),
        ] {
            let text = text(&test, &game(&players)).await;
            assert!(text.contains(status), "{text}");
            assert_eq!(text.contains(&format!("@alice vs {bob_link} vs {cid_link}")), players.len() == 3, "{text}");
        }
        let won = GameView { challenge: all.clone(), ..won(&[alice], &bob) };
        assert!(text(&test, &won).await.contains(" vs "), "everybody played, whatever the list says");
        let odd = GameView {
            challenge: vec![
                challenged(8, "Error"),
                ChallengedPlayer { telegram_id: "?".into(), display_name: "<Eve>".into() },
            ],
            ..open
        };
        assert!(text(&test, &odd).await.contains("challenged <a href=\"tg://user?id=8\">Player</a> and &lt;Eve&gt;\n"));
    }

    #[tokio::test]
    async fn a_long_list_fits_the_message() {
        let test = app();
        let players: Vec<_> = (0..=250).map(|id| player(id as u8, &format!("🎲 player <{id}>"))).collect();
        let game = GameView { max_players: 300, ..coinflip(&players) };
        let card = Card::draw(&test.app, &game).await;
        for (text, length) in [(&card.caption, CAPTION_LENGTH), (&card.text, TEXT_LENGTH)] {
            let shown = text.matches("🎲").count();
            assert!(text.contains(&format!("\n\n… and {} more\nStatus: ", players.len() - shown)), "{text}");
            let line = format!("\n{}. 🎲 player <{shown}>", shown + 1).encode_utf16().count();
            assert!((length - line..=length).contains(&visible_length(text)), "{shown} {}", visible_length(text));
        }
        let short: Vec<_> = (0..=250).map(|id| player(id as u8, "a")).collect();
        let card = Card::draw(&test.app, &GameView { players: short, ..game }).await;
        assert!(card.text.contains("\n250. a\n\n… and 1 more\n"), "{}", card.text);
        assert_eq!(
            Drawing { top: "x".repeat(9), players: vec![], listed: 0, bottom: "y".into(), is_over: false }.fit(3).len(),
            10
        );
    }

    #[test]
    fn telegram_does_not_count_tags() {
        assert_eq!(visible_length("<a href=\"x&amp;y\">a&lt;🎲</a>;>"), 6);
    }

    #[tokio::test]
    async fn names_together_do_not_read_like_an_error() {
        let test = app();
        let players: Vec<_> = (0..100).map(|id| player(id, if id == 98 { "status" } else { "a" })).collect();
        let text = text(&test, &coinflip(&players)).await;
        assert!(!contains_raw_error_details(&text) && text.contains("\n99. <a href="), "{text}");
        assert!(text.contains("\nCreator: <a href="), "{text}");
    }

    #[tokio::test]
    async fn a_game_that_nobody_can_read_offers_only_a_refresh() {
        let test = app();
        let card = Card::draw(&test.app, &GameView { stage: Stage::Unknown, ..coinflip(&[]) }).await;
        assert!(card.text.starts_with("⏳ <b>Coinflip pending</b>\nGame: <code>") && !card.is_over);
        assert_eq!(card.caption, card.text);
        assert_eq!(
            buttons(&card.keyboard.unwrap()),
            [[("🔁 Refresh".to_string(), format!("refresh_{}", Address([9; 32])))]]
        );
    }

    #[tokio::test]
    async fn each_chat_has_its_own_media() {
        let test = app();
        let media = |kind| media(&test.app, kind, GROUP);
        let default = Some(Media::Video(DEFAULT_VIDEO.into()));
        assert_eq!((media(GameType::Coinflip), media(GameType::Giveaway)), (default.clone(), default.clone()));
        for (id, media_type, expected) in [
            ("a", Some(MediaType::Photo), Some(Media::Photo("a".into()))),
            ("a", Some(MediaType::Animation), Some(Media::Animation("a".into()))),
            ("a", Some(MediaType::Video), Some(Media::Video("a".into()))),
            ("a", None, Some(Media::Video("a".into()))),
            (NO_MEDIA, None, None),
        ] {
            let change = |settings: &mut crate::store::chats::GameSettings| {
                (settings.giveaway_video_id, settings.giveaway_media_type) = (Some(id.into()), media_type);
            };
            test.app.stores.chats.update_game_settings(GROUP, 1, change).unwrap();
            assert_eq!((media(GameType::Giveaway), media(GameType::Coinflip)), (expected, default.clone()));
        }
    }
}
