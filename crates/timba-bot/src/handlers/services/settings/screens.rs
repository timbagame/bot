//! What `/settings` shows, and the buttons under it.

use timba_protocol::games::GameType;

use super::JOIN_RATES;
use crate::app::App;
use crate::format::{duration, escape_html};
use crate::handlers::evm::{self, ChatNetwork};
use crate::handlers::games;
use crate::handlers::services::buy_alerts::{minimum_label, watched_token};
use crate::keyboards::Keyboard;
use crate::prompts::ChatSetting;
use crate::setup::{self, default_players, default_timeout, is_private, min_players};
use crate::store::chats::{BuyAlerts, ChatToken, GameSettings, NO_MEDIA};
use crate::store::Result;
use crate::telegram::timed::INPUT_TIME_HINT;
use crate::telegram::Outgoing;

const BACK: &str = "← Back";
const RESTORE: &str = "↩️ Restore defaults";
/// The buttons for a smallest buy, in lamports.
pub const MINIMUMS: [(&str, &str, Option<u64>); 4] = [
    ("Off", "off", None),
    ("0.1", "01", Some(100_000_000)),
    ("0.5", "05", Some(500_000_000)),
    ("1", "1", Some(1_000_000_000)),
];

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Screen {
    Main,
    Game(GameType),
    Privacy(GameType),
    Media(ChatSetting),
    Joins,
    PublicFeed,
    BuyAlerts,
    /// Waits for a reply with the new value.
    Prompt(ChatSetting),
}

/// The settings that a button can name.
const NAMES: [(ChatSetting, &str); 7] = [
    (ChatSetting::Token, "token"),
    (ChatSetting::Timeout, "timeout"),
    (ChatSetting::CoinflipPlayers, "coinflip"),
    (ChatSetting::GiveawayPlayers, "giveaway"),
    (ChatSetting::CoinflipMedia, "video_coinflip"),
    (ChatSetting::GiveawayMedia, "video_giveaway"),
    (ChatSetting::BuyAlertMedia, "video_buy_alerts"),
];

pub fn named(name: &str) -> Option<ChatSetting> {
    NAMES.iter().find(|(_, other)| *other == name).map(|(setting, _)| *setting)
}

fn name(setting: ChatSetting) -> Option<&'static str> {
    NAMES.iter().find(|(other, _)| *other == setting).map(|(_, name)| *name)
}

/// Everything that a chat chose.
struct Chosen {
    games: Option<GameSettings>,
    alerts: Option<BuyAlerts>,
    token: Option<ChatToken>,
}

impl Chosen {
    fn read(app: &App, chat: i64) -> Result<Self> {
        let chats = &app.stores.chats;
        Ok(Self {
            games: chats.game_settings(chat)?,
            alerts: chats.buy_alerts(chat)?,
            token: chats.default_token(chat)?,
        })
    }

    fn media(&self, game: GameType) -> &'static str {
        let media = self.games.as_ref().and_then(|games| match game {
            GameType::Coinflip => games.coinflip_video_id.as_deref(),
            GameType::Giveaway => games.giveaway_video_id.as_deref(),
        });
        match media {
            None => "Default media",
            Some(NO_MEDIA) => "Text only",
            Some(_) => "Custom media",
        }
    }

    fn alert_media(&self) -> &'static str {
        match self.alerts.as_ref().and_then(|alerts| alerts.media_file_id.as_deref()) {
            None | Some(NO_MEDIA) => "None",
            Some(_) => "Custom",
        }
    }

    fn privacy(&self, game: GameType) -> &'static str {
        if is_private(game, self.games.as_ref()) {
            "Private 🔒"
        } else {
            "Public 🌍"
        }
    }

    /// The most joins that the chat hears about in a minute.
    fn join_rate(&self) -> String {
        match self.games.as_ref().and_then(|games| games.join_notifications_per_minute).unwrap_or(0) {
            0 => "Off".into(),
            rate => format!("up to {rate}/min"),
        }
    }

    fn hears_other_groups(&self) -> bool {
        self.games.as_ref().and_then(|games| games.join_notifications_external).unwrap_or(false)
    }

    fn has_public_feed(&self) -> bool {
        self.games.as_ref().and_then(|games| games.global_public_game_feed).unwrap_or(false)
    }

    fn has_alerts(&self) -> bool {
        self.alerts.as_ref().is_some_and(|alerts| alerts.enabled)
    }

    fn alert_ticker(&self, app: &App) -> String {
        let (_, ticker) = watched_token(self.alerts.as_ref(), self.token.as_ref(), &app.config.default_token);
        escape_html(ticker)
    }

    fn alert_minimum(&self) -> String {
        minimum_label(self.alerts.as_ref().and_then(|alerts| alerts.min_sol_lamports))
    }
}

fn on_off(on: bool) -> &'static str {
    if on {
        "On"
    } else {
        "Off"
    }
}

impl Screen {
    pub fn show(self, app: &App, chat: i64) -> Result<Outgoing> {
        let chosen = Chosen::read(app, chat)?;
        Ok(match self {
            Self::Main => {
                let network = evm::chat_network(app, chat);
                let keyboard = main_keyboard(network.is_some(), app.config.evm_file.is_some());
                Outgoing::html(summary(app, &chosen, network.as_ref())?).keyboard(keyboard.build())
            }
            Self::Game(game) => game_menu(app, &chosen, game),
            Self::Privacy(game) => privacy_menu(game),
            Self::Media(setting) => media_menu(setting),
            Self::Joins => joins_menu(&chosen),
            Self::PublicFeed => feed_menu(&chosen),
            Self::BuyAlerts => alerts_menu(app, &chosen),
            Self::Prompt(setting) => prompt(setting, games::player_limit(app)),
        })
    }
}

fn label(game: GameType) -> &'static str {
    match game {
        GameType::Coinflip => "Coinflip",
        GameType::Giveaway => "Giveaway",
    }
}

fn data(rest: impl std::fmt::Display) -> String {
    format!("chat_defaults_{rest}")
}

fn main_keyboard(on_evm: bool, has_evm: bool) -> Keyboard {
    let keyboard = Keyboard::new()
        .text("🪙 Default token", if on_evm { "game_network_token".into() } else { data("token") })
        .text("⏱️ Game timeout", data("timeout"))
        .row()
        .text("👥 Coinflip", data("game_coinflip"))
        .text("🎁 Giveaway", data("game_giveaway"))
        .row()
        .text("📢 Join notifications", data("join_notifications"))
        .text("🌐 Public game feed", data("public_game_feed"))
        .row()
        .text("🚨 Buy alerts", data("buy_alerts"))
        .row();
    if has_evm {
        keyboard.text("⛓️ Network", "game_network")
    } else {
        keyboard
    }
}

fn token_line(app: &App, chosen: &Chosen, network: Option<&ChatNetwork>) -> Result<String> {
    if let Some(ChatNetwork { name, token }) = network {
        let token = token.as_deref().map_or("Network default".into(), escape_html);
        return Ok(format!("Network: {}\n🪙 Token: {token}", escape_html(name)));
    }
    let line = |ticker: &str, set_by: &str, mint: &str| {
        format!("🪙 Token: {}{set_by}\n🏷️ Mint: <code>{}</code>", escape_html(ticker), escape_html(mint))
    };
    let Some(token) = &chosen.token else {
        let token = &app.config.default_token;
        return Ok(line(&token.ticker, "", &token.mint));
    };
    let set_by = match app.stores.games.player_display_name(&token.set_by_telegram_id)? {
        Some(name) if name.starts_with('@') => escape_html(&name),
        Some(name) => format!("@{}", escape_html(&name)),
        None => format!("User {}", token.set_by_telegram_id),
    };
    Ok(line(&token.token_ticker, &format!(" (set by {set_by})"), &token.token_mint))
}

fn summary(app: &App, chosen: &Chosen, network: Option<&ChatNetwork>) -> Result<String> {
    let token = token_line(app, chosen, network)?;
    let game = |game: GameType| {
        let players = default_players(game, chosen.games.as_ref(), games::player_limit(app));
        format!("{players} players, {}, {}", chosen.privacy(game), chosen.media(game))
    };
    let alerts = if chosen.has_alerts() {
        let (ticker, minimum) = (chosen.alert_ticker(app), chosen.alert_minimum());
        format!("On, {ticker}, min {minimum}, media {}", chosen.alert_media())
    } else {
        "Off".into()
    };
    Ok(format!(
        "<b>⚙️ Chat settings</b>
<i>Admins can tap a button below to change a setting.</i>

<b>General</b>
{token}
⏱️ Game timeout: {}

<b>Games</b>
👥 Coinflip: {}
🎁 Giveaway: {}

<b>Alerts</b>
📢 Join notifications: {}, other groups {}
🌐 Public game feed: {}
🚨 Buy alerts: {alerts}",
        duration(default_timeout(chosen.games.as_ref())),
        game(GameType::Coinflip),
        game(GameType::Giveaway),
        chosen.join_rate(),
        on_off(chosen.hears_other_groups()),
        on_off(chosen.has_public_feed()),
    ))
}

fn game_menu(app: &App, chosen: &Chosen, game: GameType) -> Outgoing {
    let players = default_players(game, chosen.games.as_ref(), games::player_limit(app));
    let text = format!(
        "<b>{} defaults</b>\n\n👥 Players: {players}\n👁️ Privacy: {}\n🎬 Media: {}",
        label(game),
        chosen.privacy(game),
        chosen.media(game),
    );
    let game = game.as_str();
    let keyboard = Keyboard::new()
        .text("👥 Max players", data(game))
        .row()
        .text("👁️ Privacy", data(format!("privacy_{game}")))
        .row()
        .text("🎬 Media", data(format!("video_{game}")))
        .row()
        .text(BACK, data("cancel"));
    Outgoing::html(text).keyboard(keyboard.build())
}

fn privacy_menu(game: GameType) -> Outgoing {
    let (label, game) = (label(game), game.as_str());
    let keyboard = Keyboard::new()
        .text("🌍 Public", data(format!("set_privacy_{game}_public")))
        .text("🔒 Private", data(format!("set_privacy_{game}_private")))
        .row()
        .text(RESTORE, data(format!("set_privacy_{game}_clear")))
        .row()
        .text(BACK, data("cancel"));
    Outgoing::html(format!("Choose the default privacy setting for new {label} games.")).keyboard(keyboard.build())
}

fn media_menu(setting: ChatSetting) -> Outgoing {
    let name = name(setting).unwrap_or_default();
    let (whose, back) = match setting {
        ChatSetting::CoinflipMedia => ("the coinflip game", "cancel"),
        ChatSetting::GiveawayMedia => ("the giveaway game", "cancel"),
        _ => ("buy alert", "buy_alerts"),
    };
    let keyboard = Keyboard::new()
        .text("📤 Set custom media", data(format!("set_{name}")))
        .row()
        .text("🚫 Disable (no media)", data(format!("disable_{name}")))
        .row()
        .text(RESTORE, data(format!("clear_{name}")))
        .row()
        .text(BACK, data(back));
    Outgoing::html(format!("Choose an option for {whose} media.")).keyboard(keyboard.build())
}

fn joins_menu(chosen: &Chosen) -> Outgoing {
    let (rate, external) = (chosen.join_rate(), chosen.hears_other_groups());
    let (label, choice) = if external { ("🔕 Hide other groups", "off") } else { ("🔔 Show other groups", "on") };
    let text = format!(
        "<b>📢 Join notifications</b>
Post a message here when someone joins a game.

<b>Limit:</b> {rate}
<i>Choose how many per minute (0 turns them off, max {}).</i>

<b>Games from other groups:</b> {}
<i>Also announce joins for games created in other groups.</i>",
        JOIN_RATES.end(),
        on_off(external),
    );
    let mut keyboard = Keyboard::new().text(label, data(format!("set_join_external_{choice}"))).row();
    for rate in [0, 1, 5, 10] {
        keyboard = keyboard.text(rate.to_string(), data(format!("set_join_rate_{rate}")));
    }
    let keyboard = keyboard
        .row()
        .text("✏️ Custom", data("set_join_rate_custom"))
        .row()
        .text(RESTORE, data("clear_join_notifications"))
        .row()
        .text(BACK, data("cancel"));
    Outgoing::html(text).keyboard(keyboard.build())
}

fn state(on: bool) -> &'static str {
    if on {
        "✅ Enabled"
    } else {
        "❌ Disabled"
    }
}

fn feed_menu(chosen: &Chosen) -> Outgoing {
    let on = chosen.has_public_feed();
    let (label, choice) = if on { ("🔕 Disable", "off") } else { ("🔔 Enable", "on") };
    let text = format!(
        "<b>Global Public Game Feed</b>

Automatically post new public games created through the bot, web, or external wallets in this group.

Current: {}",
        state(on),
    );
    let keyboard =
        Keyboard::new().text(label, data(format!("set_public_game_feed_{choice}"))).row().text(BACK, data("cancel"));
    Outgoing::html(text).keyboard(keyboard.build())
}

fn alerts_menu(app: &App, chosen: &Chosen) -> Outgoing {
    let on = chosen.has_alerts();
    let (label, choice) = if on { ("Disable", "off") } else { ("Enable", "on") };
    let text = format!(
        "<b>🚨 Buy alerts</b>\n\nCurrent: {}\nToken: {} (chat default)\nMin buy: {}\nMedia: {}",
        state(on),
        chosen.alert_ticker(app),
        chosen.alert_minimum(),
        chosen.alert_media(),
    );
    let mut keyboard = Keyboard::new()
        .text(label, data(format!("set_buy_alerts_{choice}")))
        .text("Media", data("buy_alerts_media"))
        .row();
    for (label, choice, _) in MINIMUMS {
        keyboard = keyboard.text(label, data(format!("set_buy_alerts_min_{choice}")));
    }
    let keyboard =
        keyboard.row().text("✏️ Custom min", data("set_buy_alerts_min_custom")).row().text(BACK, data("cancel"));
    Outgoing::html(text).keyboard(keyboard.build())
}

fn prompt(setting: ChatSetting, player_limit: u32) -> Outgoing {
    let players = |game| {
        let lowest = min_players(game);
        format!("Send the default maximum players for new games.\nMust be between {lowest}-{player_limit} players.")
    };
    let media = |target: &str| {
        format!(
            "Send a video, image, or GIF for {target}.

Send the media directly (video, photo, or GIF).
If you paste a video file ID from this bot, a quiet preview appears here before saving."
        )
    };
    let question = match setting {
        ChatSetting::Token => "Send the SPL token ticker or mint you want to set as the chat default.".into(),
        ChatSetting::Timeout => format!(
            "Send the default game timeout in seconds.\nMust be between {}-{} seconds.",
            setup::MIN_TIMEOUT,
            setup::MAX_TIMEOUT
        ),
        ChatSetting::CoinflipPlayers => players(GameType::Coinflip),
        ChatSetting::GiveawayPlayers => players(GameType::Giveaway),
        ChatSetting::CoinflipMedia => media("the coinflip game"),
        ChatSetting::GiveawayMedia => media("the giveaway game"),
        ChatSetting::BuyAlertMedia => media("buy alerts"),
        ChatSetting::BuyAlertMinimum => "Send the minimum buy in SOL.
Examples: <code>0.05</code>, <code>0.25</code>, <code>2</code>.
Send <code>0</code> or <code>off</code> to post every buy.
Must be between 0.001 and 10000 SOL."
            .into(),
        ChatSetting::JoinRate => {
            let text = format!("Enter a custom rate limit (0-{} per minute):", JOIN_RATES.end());
            return Outgoing::html(text).keyboard(Keyboard::new().text(BACK, data("cancel")).build());
        }
    };
    let keyboard = match name(setting) {
        Some(name) => Keyboard::new().text(RESTORE, data(format!("clear_{name}"))).row().text(BACK, data("cancel")),
        None => Keyboard::new().text(BACK, data("buy_alerts")),
    };
    Outgoing::html(format!("{question}\n\n{INPUT_TIME_HINT}")).keyboard(keyboard.build())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyboards::buttons;
    use crate::testing::test_app;

    #[tokio::test]
    async fn a_chat_on_an_evm_chain_shows_its_network() {
        let test = test_app();
        let chosen = Chosen::read(&test.app, -100).unwrap();
        let shown = |token: Option<&str>| {
            let network = ChatNetwork { name: "R&D".into(), token: token.map(str::to_string) };
            summary(&test.app, &chosen, Some(&network)).unwrap()
        };
        assert!(shown(None).contains("\nNetwork: R&amp;D\n🪙 Token: Network default\n⏱️ Game timeout: 1h\n"));
        assert!(shown(Some("<x>")).contains("\n🪙 Token: &lt;x&gt;\n"));
        let first = |on_evm| buttons(&main_keyboard(on_evm, true).build())[0][0].1.clone();
        assert_eq!((first(true).as_str(), first(false).as_str()), ("game_network_token", "chat_defaults_token"));
    }
}
