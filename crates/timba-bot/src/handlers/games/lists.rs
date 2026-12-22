//! Lists of open games, with a button to join each of them.

use crate::app::App;
use crate::format::escape_html;
use crate::games::{self, GameView};
use crate::keyboards::Keyboard;
use crate::telegram::{Ctx, Outgoing};

use super::card::{join_label, label, ticker, Worth};

const PER_PAGE: usize = 5;

/// A list of open games in pages.
pub struct List<'a> {
    pub icon: &'static str,
    pub title: &'static str,
    pub games: Vec<&'a GameView>,
    /// What the list is limited to, such as `Coinflip • TIMBA`.
    pub filter: Option<String>,
    /// What an empty list says.
    pub empty: String,
    /// The data of the buttons to other pages: this text, the page and `suffix`.
    pub prefix: &'static str,
    pub suffix: String,
}

impl List<'_> {
    /// Replies with the first page.
    pub async fn send(&self, ctx: &Ctx) -> anyhow::Result<()> {
        ctx.reply(self.page(&ctx.app, 0, false).await).await?;
        Ok(())
    }

    /// Shows another page in the same message. A list that got shorter shows its last page.
    pub async fn turn(&self, ctx: &Ctx, page: usize) -> anyhow::Result<()> {
        let page = page.min(self.games.len().div_ceil(PER_PAGE).saturating_sub(1));
        ctx.show(self.page(&ctx.app, page, true).await).await?;
        ctx.answer(&format!("Page {}", page + 1)).await;
        Ok(())
    }

    async fn page(&self, app: &App, page: usize, bold: bool) -> Outgoing {
        let count = self.games.len();
        if count == 0 {
            return Outgoing::text(&self.empty);
        }
        let pages = count.div_ceil(PER_PAGE);
        let title = format!("{} ({count})", self.title);
        let title = if bold { format!("<b>{title}</b>") } else { title };
        let filter = self.filter.as_ref().map(|filter| format!(" • {}", escape_html(filter))).unwrap_or_default();
        let place = if pages > 1 { format!(" • Page {}/{pages}", page + 1) } else { String::new() };
        let mut keyboard = Keyboard::new();
        for (index, game) in self.games.iter().enumerate().skip(page * PER_PAGE).take(PER_PAGE) {
            keyboard = add(app, keyboard, index + 1, game).await;
        }
        let data = |page: usize| format!("{}{page}{}", self.prefix, self.suffix);
        if pages > 1 {
            if page > 0 {
                keyboard = keyboard.text("← Prev", data(page - 1));
            }
            keyboard = keyboard.text(format!("{}/{pages}", page + 1), NO_ACTION);
            if page + 1 < pages {
                keyboard = keyboard.text("Next →", data(page + 1));
            }
        }
        Outgoing::html(format!("{} {title}{filter}{place}", self.icon)).keyboard(keyboard.build())
    }
}

/// A button that only explains the list.
const NO_ACTION: &str = "active_list:noop";

/// The two rows of a game: what it is, and the way in.
async fn add(app: &App, keyboard: Keyboard, number: usize, game: &GameView) -> Keyboard {
    let address = game.address.to_base58();
    let (kind, joined, ticker) = (label(game.kind), game.players.len(), ticker(&game.token));
    let title = format!("{number}. {kind} ({joined}/{}) • {ticker}", game.max_players);
    let keyboard = match app.explorer().account_url(&address) {
        Some(url) => keyboard.url(title, url),
        None => keyboard.text(title, NO_ACTION),
    };
    let price = app.prices.quote(&game.token.mint).await.map(|quote| quote.usd);
    let stake = Worth::new(&game.token, game.amount, price).short();
    keyboard.row().text(format!("{} • {stake}", join_label(game)), format!("join_{address}")).row()
}

/// The open games of the group, or of the person in a private chat.
async fn active_games(ctx: &Ctx) -> anyhow::Result<Vec<GameView>> {
    match ctx.chat_id().filter(|_| ctx.is_group()) {
        // They are the same for everybody, also for an anonymous admin.
        Some(chat_id) => games::chat_games(&ctx.app, chat_id).await,
        None => games::active_games(&ctx.app, ctx.require_user()?).await,
    }
}

fn active_list<'a>(ctx: &Ctx, games: &'a [GameView]) -> List<'a> {
    let empty = if ctx.is_group() { "No active games in this chat." } else { "You don't have any active games." };
    List {
        icon: "🎮",
        title: "Active games",
        games: games.iter().collect(),
        filter: None,
        empty: empty.into(),
        prefix: "active_page:",
        suffix: String::new(),
    }
}

/// `/active`
pub async fn active(ctx: &Ctx) -> anyhow::Result<()> {
    let games = active_games(ctx).await?;
    active_list(ctx, &games).send(ctx).await
}

pub async fn show_active_page(ctx: &Ctx, page: u32) -> anyhow::Result<()> {
    ctx.with_grace("", async {
        let games = active_games(ctx).await?;
        active_list(ctx, &games).turn(ctx, page as usize).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_protocol::contracts::GameType;
    use timba_protocol::Address;

    use super::super::testing::{app, challenged, coinflip, player, GROUP};
    use super::*;
    use crate::testing::test_app_with;

    /// Games 1 to `count`.
    fn games(count: u8) -> Vec<GameView> {
        (1..=count).map(|id| GameView { address: Address([id; 32]), ..coinflip(&[player(7, "@alice")]) }).collect()
    }

    fn list(games: &[GameView]) -> List<'_> {
        List {
            icon: "🎮",
            title: "Games",
            games: games.iter().collect(),
            filter: Some("A&B".into()),
            empty: "Nothing.".into(),
            prefix: "page:",
            suffix: ":x".into(),
        }
    }

    /// The labels of the buttons and where they lead.
    fn buttons(message: &Value) -> Vec<(String, String)> {
        let rows = message["reply_markup"]["inline_keyboard"].as_array().unwrap().iter();
        let button = |button: &Value| {
            let target = button.get("url").unwrap_or(&button["callback_data"]);
            (button["text"].as_str().unwrap().to_string(), target.as_str().unwrap().to_string())
        };
        rows.flat_map(|row| row.as_array().unwrap()).map(button).collect()
    }

    #[tokio::test]
    async fn each_game_has_a_link_and_a_way_in() {
        let test = test_app_with(|config| config.price_url = "https://prices.example/v3".into());
        let mint = Address([5; 32]).to_base58();
        test.http.json("https://prices.example/v3", 200, json!({ mint: { "usdPrice": 2.0 } }));
        let mut games = games(2);
        games[1].challenge = vec![challenged(8, "@bob")];
        games[1].kind = GameType::Giveaway;
        list(&games).send(&test.message("/active", true)).await.unwrap();
        let sent = &test.tg.calls("sendMessage")[0];
        assert_eq!(sent["text"], "🎮 Games (2) • A&amp;B");
        assert_eq!(sent["reply_parameters"]["message_id"], 5);
        let (first, second) = (games[0].address, games[1].address);
        let expected = [
            ("1. 🪙 Coinflip (1/3) • TIMBA", format!("https://solscan.io/account/{first}")),
            ("🎮 Join • 1.5 ($3)", format!("join_{first}")),
            ("2. 🎁 Giveaway (1/3) • TIMBA", format!("https://solscan.io/account/{second}")),
            ("⚔️ Accept • 1.5 ($3)", format!("join_{second}")),
        ];
        assert_eq!(buttons(sent), expected.map(|(label, target)| (label.to_string(), target)));
    }

    #[tokio::test(start_paused = true)]
    async fn long_lists_have_pages() {
        let test = app();
        let games = games(11);
        let list = list(&games);
        list.send(&test.message("/active", true)).await.unwrap();
        let first = &test.tg.calls("sendMessage")[0];
        assert_eq!(first["text"], "🎮 Games (11) • A&amp;B • Page 1/3");
        let pair = |label: &str, data: &str| (label.to_string(), data.to_string());
        assert_eq!(buttons(first)[10..], [pair("1/3", "active_list:noop"), pair("Next →", "page:1:x")]);
        // The list was longer when the button was made.
        for (page, last, title, toast) in [(1, false, "Page 2/3", "Page 2"), (9, true, "Page 3/3", "Page 3")] {
            list.turn(&test.press("page", true), page).await.unwrap();
            let edit = test.tg.calls("editMessageText").pop().unwrap();
            assert_eq!(edit["text"], format!("🎮 <b>Games (11)</b> • A&amp;B • {title}"));
            let buttons = buttons(&edit);
            assert!(buttons.contains(&pair("← Prev", if last { "page:1:x" } else { "page:0:x" })), "{buttons:?}");
            let next = buttons.iter().find(|(label, _)| label == "Next →").map(|(_, data)| data.as_str());
            assert_eq!(next, (!last).then_some("page:2:x"));
            assert_eq!(
                buttons[0].0,
                if last { "11. 🪙 Coinflip (1/3) • TIMBA" } else { "6. 🪙 Coinflip (1/3) • TIMBA" }
            );
            assert_eq!(test.tg.calls("answerCallbackQuery").pop().unwrap()["text"], toast);
        }
        let five = self::games(5);
        self::list(&five).send(&test.message("/active", true)).await.unwrap();
        let sent = test.tg.calls("sendMessage").pop().unwrap();
        assert_eq!((sent["text"].as_str().unwrap(), buttons(&sent).len()), ("🎮 Games (5) • A&amp;B", 10));
    }

    #[tokio::test(start_paused = true)]
    async fn an_empty_list_says_so() {
        let test = app();
        list(&[]).send(&test.message("/active", true)).await.unwrap();
        list(&[]).turn(&test.press("page", true), 3).await.unwrap();
        for method in ["sendMessage", "editMessageText"] {
            let call = &test.tg.calls(method)[0];
            assert_eq!((&call["text"], call.get("parse_mode")), (&json!("Nothing."), None), "{GROUP}");
        }
    }

    #[test]
    fn a_list_knows_whose_games_it_shows() {
        let test = app();
        assert_eq!(active_list(&test.message("/active", true), &[]).empty, "No active games in this chat.");
        assert_eq!(active_list(&test.message("/active", false), &[]).empty, "You don't have any active games.");
    }

    #[tokio::test]
    async fn a_local_network_has_no_links() {
        let test = test_app_with(|config| {
            (config.prices_enabled, config.explorer_endpoint) = (false, Some("localnet".into()));
        });
        list(&games(1)).send(&test.message("/active", true)).await.unwrap();
        let title = ("1. 🪙 Coinflip (1/3) • TIMBA".to_string(), NO_ACTION.to_string());
        assert_eq!(buttons(&test.tg.calls("sendMessage")[0])[0], title);
    }
}
