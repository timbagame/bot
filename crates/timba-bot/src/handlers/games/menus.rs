//! What the menus for a new game say.

use timba_protocol::games::GameType;

use super::create::{name, ticker};
use super::setup::Setup;
use crate::app::App;
use crate::format::{amount, amount_number, duration, grouped, symbol, token_amount, usd};
use crate::keyboards;
use crate::setup::{
    amount_choice, amount_keyboard, confirm_keyboard, min_players, players_keyboard, Action, Options, Press,
};
use crate::telegram::Outgoing;

impl Setup {
    /// Dollars for one token, when somebody knows them.
    async fn price(&self, app: &App) -> Option<f64> {
        app.prices.quote(&self.token.mint).await.map(|quote| quote.usd)
    }

    /// An amount with all its digits: `<b>1,000 TIMBA</b>`.
    fn stake(&self, units: u64) -> String {
        let exact = amount(units, self.token.decimals);
        let (whole, fraction) = exact.split_once('.').unwrap_or((&exact, ""));
        let whole = whole.parse().map_or_else(|_| whole.into(), grouped);
        let point = if fraction.is_empty() { "" } else { "." };
        format!("<b>{whole}{point}{fraction} {}</b>", ticker(&self.token))
    }

    /// The same with its value: `<b>1,000 TIMBA</b> ($2)`.
    async fn worth(&self, app: &App, units: u64) -> String {
        let value = self.price(app).await.map(|price| amount_number(units, self.token.decimals) * price);
        let value = value.map(|value| format!(" (${})", usd(value))).unwrap_or_default();
        self.stake(units) + &value
    }

    async fn amounts(&self, app: &App, text: String) -> Outgoing {
        let price = self.price(app).await;
        let keyboard = amount_keyboard(self.game, self.creator, self.minimum, self.token.decimals, price);
        Outgoing::html(text).keyboard(keyboard)
    }

    /// The first menu. `balance` is what the creator has, in base units.
    pub async fn first_menu(&self, app: &App, balance: u64) -> Outgoing {
        let (heading, what, question) = match self.game {
            GameType::Coinflip => ("🪙 <b>Create Coinflip</b>", "stake per player", "Select stake per player:"),
            GameType::Giveaway => ("🎁 <b>Create Giveaway</b>", "prize amount", "Select prize amount:"),
        };
        let (ticker, decimals) = (ticker(&self.token), self.token.decimals);
        let mut text = format!("{heading}\n\nToken: <b>{ticker}</b>\n\n");
        if balance < self.minimum {
            let minimum = token_amount(amount_number(self.minimum, decimals), decimals);
            text += &format!("⚠️ Minimum {what}: {minimum} {ticker}.\n\n");
        }
        self.amounts(app, text + question).await
    }

    /// The menu of the amounts, for somebody who comes back to it.
    pub async fn amounts_menu(&self, app: &App, balance: u64) -> Outgoing {
        let ticker = symbol(&self.token.ticker, &self.token.mint.to_base58());
        self.amounts(app, amount_choice(self.game, balance, self.minimum, self.token.decimals, &ticker)).await
    }

    pub async fn players_menu(&self, app: &App, units: u64) -> Outgoing {
        let (game, stake) = (name(self.game), self.worth(app, units).await);
        let keyboard = players_keyboard(self.game, self.creator, &amount(units, self.token.decimals));
        let text =
            format!("<b>{game} - Choose Maximum Players</b>\n\nAmount: {stake}\n\nSelect the number of players:");
        Outgoing::html(text).keyboard(keyboard)
    }

    /// The last menu. `notice` tells why there is no game yet, in HTML.
    pub async fn confirm_menu(
        &self,
        app: &App,
        units: u64,
        players: u32,
        options: Options,
        can_hide: bool,
        notice: Option<&str>,
    ) -> Outgoing {
        let (game, stake) = (name(self.game), self.worth(app, units).await);
        let notice = notice.map(|notice| format!("<b>{notice}</b>\n\n")).unwrap_or_default();
        let (timeout, fewest) = (duration(options.timeout_seconds), options.min_players);
        let visibility = if options.is_private { "Private" } else { "Public" };
        let text = format!(
            "{notice}<b>Confirm {game}</b>\n\nAmount: {stake}\nPlayers: <b>{players}</b>\n\n\
             Timeout: <b>{timeout}</b>\nVisibility: <b>{visibility}</b>\nMin players to start: <b>{fewest}/{players}</b>"
        );
        let amount = amount(units, self.token.decimals);
        Outgoing::html(text).keyboard(confirm_keyboard(self.game, self.creator, &amount, players, options, can_hide))
    }

    fn question(&self, text: String) -> Outgoing {
        let cancel = Press { creator: self.creator, action: Action::Cancel }.data();
        Outgoing::html(text).keyboard(keyboards::cancel(&cancel.unwrap_or_default()))
    }

    pub fn ask_amount(&self) -> Outgoing {
        let (game, ticker) = (name(self.game), ticker(&self.token));
        let minimum = amount(self.minimum, self.token.decimals);
        self.question(format!(
            "✏️ <b>Type Custom Amount - {game}</b>\n\nPlease type the amount you want to use.\n\nMin: {minimum} {ticker}"
        ))
    }

    pub fn ask_players(&self, units: u64, limit: u32) -> Outgoing {
        let (game, stake, fewest) = (name(self.game), self.stake(units), min_players(self.game));
        self.question(format!(
            "👥 <b>Type Custom Players - {game}</b>\n\nAmount: {stake}\n\n\
             Please type the number of players for this game.\n\nRange: {fewest}-{limit} players"
        ))
    }
}
