//! Alerts in the chats that asked for them when someone buys their token.

use tokio::sync::Notify;

use crate::config::DefaultToken;
use crate::format::amount;
use crate::store::chats::{BuyAlerts, ChatToken};

#[derive(Default)]
pub struct State {
    changed: Notify,
}

impl State {
    /// A chat chose other alerts or another token.
    pub fn changed(&self) {
        self.changed.notify_one();
    }
}

/// The mint and the ticker of the token whose buys a chat gets: the one chosen for its alerts, or
/// its default token, or the default token of the bot.
pub fn watched_token<'a>(
    alerts: Option<&'a BuyAlerts>,
    chat: Option<&'a ChatToken>,
    bot: &'a DefaultToken,
) -> (&'a str, &'a str) {
    let filled = |text: &'a Option<String>| text.as_deref().map(str::trim).filter(|text| !text.is_empty());
    match alerts.and_then(|alerts| Some((filled(&alerts.token_mint)?, filled(&alerts.token_ticker)))) {
        Some((mint, ticker)) => (mint, ticker.unwrap_or("TOKEN")),
        None => chat.map_or((&bot.mint, &bot.ticker), |chat| (&chat.token_mint, &chat.token_ticker)),
    }
}

/// The smallest buy that a chat gets, or `Off` when it gets all of them.
pub fn minimum_label(lamports: Option<u64>) -> String {
    match lamports.unwrap_or(0) {
        0 => "Off".into(),
        lamports => format!("{} SOL", amount(lamports, 9)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chat_watches_its_own_token_first() {
        let bot = DefaultToken { mint: "bot".into(), ticker: "BOT".into() };
        let chat = ChatToken {
            chat_id: 1,
            token_mint: "chat".into(),
            token_ticker: "CHAT".into(),
            set_by_telegram_id: "7".into(),
            set_at: 1,
        };
        let alerts = |mint: &str, ticker: Option<&str>| BuyAlerts {
            token_mint: Some(mint.into()),
            token_ticker: ticker.map(str::to_string),
            ..BuyAlerts::default()
        };
        assert_eq!(watched_token(None, None, &bot), ("bot", "BOT"));
        assert_eq!(watched_token(Some(&BuyAlerts::default()), Some(&chat), &bot), ("chat", "CHAT"));
        assert_eq!(watched_token(Some(&alerts(" ", Some("X"))), Some(&chat), &bot), ("chat", "CHAT"));
        assert_eq!(watched_token(Some(&alerts(" own ", Some(" OWN "))), Some(&chat), &bot), ("own", "OWN"));
        assert_eq!(watched_token(Some(&alerts("own", Some(" "))), None, &bot), ("own", "TOKEN"));
        assert_eq!(watched_token(Some(&alerts("own", None)), None, &bot), ("own", "TOKEN"));
    }

    #[test]
    fn a_minimum_of_nothing_is_off() {
        assert_eq!([None, Some(0)].map(minimum_label), ["Off", "Off"]);
        let amounts = [1, 50_000_000, 1_000_000_000, 10_000_000_000_000].map(|lamports| minimum_label(Some(lamports)));
        assert_eq!(amounts, ["0.000000001 SOL", "0.05 SOL", "1 SOL", "10000 SOL"]);
    }
}
