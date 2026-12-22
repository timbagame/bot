//! `/games`: the finished coinflips of a player.

use std::collections::HashMap;

use timba_protocol::address::SYSTEM_PROGRAM_ID;
use timba_runtime::time::now_ms;

use super::names::{presentable, quiet_name};
use super::rates::Rates;
use crate::app::App;
use crate::format::{amount_number, compact_amount, escape_html, short_date, symbol, to_fixed};
use crate::games::parse_address;
use crate::keyboards::Keyboard;
use crate::leaderboard::percent;
use crate::store::games::{Game, CANCELLED};
use crate::telegram::{Ctx, Outgoing};

const PER_PAGE: usize = 5;
const MOST_GAMES: u32 = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tab {
    Won,
    Lost,
    Cancelled,
    All,
}

impl Tab {
    const EACH: [Self; 4] = [Self::Won, Self::Lost, Self::Cancelled, Self::All];

    fn parse(name: &str) -> Option<Self> {
        Self::EACH.into_iter().find(|tab| tab.name() == name)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Won => "won",
            Self::Lost => "lost",
            Self::Cancelled => "cancelled",
            Self::All => "all",
        }
    }

    /// The label of its button, its emoji and its title.
    fn texts(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Won => ("Won", "✅ ", "Won"),
            Self::Lost => ("Lost", "❌ ", "Lost"),
            Self::Cancelled => ("Canc", "🚫 ", "Cancelled"),
            Self::All => ("All", "", "All"),
        }
    }
}

/// A finished game in one line, with the link to it in the middle.
struct Entry {
    tab: Tab,
    start: String,
    link: String,
    end: String,
}

struct History {
    owner: u64,
    /// The name of the player and the numbers of all games, as HTML.
    header: String,
    /// The newest first.
    entries: Vec<Entry>,
}

impl History {
    async fn read(ctx: &Ctx, owner: u64) -> anyhow::Result<Self> {
        let (app, games) = (&ctx.app, &ctx.app.stores.games);
        let (id, wallet) = (owner.to_string(), app.wallet.address(owner)?.to_base58());
        let mut decimals = HashMap::new();
        let mut entries = Vec::new();
        for game in games.recent_games(&id, MOST_GAMES)? {
            // Players of a giveaway pay nothing, so they win and lose nothing.
            let Some(tab) = outcome(&game, &wallet).filter(|_| game.game_type != "giveaway") else { continue };
            entries.push(entry(app, tab, &game, &mut decimals).await?);
        }
        let stats = games.player_stats(&id)?.unwrap_or_default();
        let rates = Rates::read(app, stats.won.keys().chain(stats.lost.keys())).await;
        let count = |tab: Tab| entries.iter().filter(|entry| entry.tab == tab).count();
        let from = ctx.from();
        let name = match from.and_then(|user| user.username.as_ref()) {
            Some(username) => format!("@{username}"),
            None => from.map(|user| user.first_name.clone()).unwrap_or_default(),
        };
        let name = presentable(&name).unwrap_or_else(|| "Player".into());
        let (won, lost) = (rates.dollars(&stats.won), rates.dollars(&stats.lost));
        let header = header(&name, won, lost, count(Tab::Won), count(Tab::Lost));
        Ok(Self { owner, header, entries })
    }

    /// The games of a tab.
    fn of(&self, tab: Tab) -> Vec<&Entry> {
        self.entries.iter().filter(|entry| tab == Tab::All || entry.tab == tab).collect()
    }

    fn menu(&self, tab: Tab, page: usize) -> Outgoing {
        let entries = self.of(tab);
        let pages = entries.len().div_ceil(PER_PAGE);
        let page = page.min(pages.saturating_sub(1));
        let body = if entries.is_empty() {
            "\n<i>No games in this category.</i>".into()
        } else {
            let (_, emoji, title) = tab.texts();
            let place = if pages > 1 { format!(" • Page {}/{pages}", page + 1) } else { String::new() };
            let shown = &entries[page * PER_PAGE..entries.len().min((page + 1) * PER_PAGE)];
            format!("{emoji}{title} ({}){place}\n{}", entries.len(), lines(shown))
        };
        let text = format!("{}\n{body}", self.header);
        Outgoing::html(text).keyboard(self.keyboard(tab, page, pages)).no_preview()
    }

    fn keyboard(&self, tab: Tab, page: usize, pages: usize) -> frankenstein::types::InlineKeyboardMarkup {
        let data = |tab: Tab, page: usize| format!("games_tab:{}:{page}:{}", tab.name(), self.owner);
        let mut keyboard = Keyboard::new();
        for other in Tab::EACH {
            let label = format!("{} ({})", other.texts().0, self.of(other).len());
            let label = if other == tab { format!("[{label}]") } else { label };
            keyboard = keyboard.text(label, data(other, 0));
        }
        keyboard = keyboard.row();
        if page > 0 {
            keyboard = keyboard.text("◀ Prev", data(tab, page - 1));
        }
        keyboard = keyboard.text("🔁 Refresh", format!("games_refresh:{}", self.owner));
        if page + 1 < pages {
            keyboard = keyboard.text("Next ▶", data(tab, page + 1));
        }
        keyboard.build()
    }
}

/// How a finished game ended for the player with this wallet. Nothing without a result.
fn outcome(game: &Game, wallet: &str) -> Option<Tab> {
    let winner = game.winner_address.as_deref().filter(|winner| !winner.is_empty())?;
    // Older versions stored the system program for a game without a winner.
    Some(if winner == CANCELLED || winner == SYSTEM_PROGRAM_ID.to_base58() {
        Tab::Cancelled
    } else if winner == wallet {
        Tab::Won
    } else {
        Tab::Lost
    })
}

/// `decimals` remembers the tokens of the games before.
async fn entry(app: &App, tab: Tab, game: &Game, decimals: &mut HashMap<String, Option<u8>>) -> anyhow::Result<Entry> {
    let (games, address) = (&app.stores.games, &game.game_address);
    let mint = game.token_mint.clone().unwrap_or_else(|| app.config.default_token.mint.clone());
    if !decimals.contains_key(&mint) {
        let token = match parse_address(&mint) {
            Some(mint) => app.tokens.by_address(&mint).await.ok(),
            None => None,
        };
        decimals.insert(mint.clone(), token.map(|token| token.decimals));
    }
    let decimals = decimals.get(&mint).copied().flatten();
    // Without the decimals of the token, nobody knows the amount.
    let amount = decimals.map(|decimals| compact_amount(amount_number(game.amount, decimals)) + " ");
    let ticker = escape_html(&symbol(game.token_ticker.as_deref().unwrap_or_default(), &mint));
    // The first list has the players of this bot, the second one also those of other apps.
    let joined = games.count_participants(address)?.max(u32::try_from(games.participant_addresses(address)?.len())?);
    let max = game.max_players.filter(|max| *max > 0).unwrap_or(joined);
    let winner = game.winner_address.clone().unwrap_or_default();
    let person = match tab {
        Tab::Lost => format!("vs {}", rival(app, games.player_telegram_id(&winner)?.unwrap_or(winner)).await),
        _ => format!("by {}", rival(app, game.creator_telegram_id.clone()).await),
    };
    let url = app.explorer().account_url(address);
    Ok(Entry {
        tab,
        start: format!("{}{}{ticker} ", tab.texts().1, amount.unwrap_or_default()),
        link: url.map(|url| format!("<a href=\"{}\">🔎</a>", escape_html(&url))).unwrap_or_default(),
        end: format!("• {joined}/{max} • {person} • {}", short_date(game.completed_at.unwrap_or_else(now_ms))),
    })
}

async fn rival(app: &App, id: String) -> String {
    escape_html(&quiet_name(app, None, &id).await)
}

/// The lines of a page. Equal games share a line.
fn lines(entries: &[&Entry]) -> String {
    let mut lines: Vec<(&Entry, usize)> = Vec::new();
    for entry in entries {
        match lines.iter_mut().find(|(other, _)| (&other.start, &other.end) == (&entry.start, &entry.end)) {
            Some((_, count)) => *count += 1,
            None => lines.push((entry, 1)),
        }
    }
    let line = |(Entry { start, link, end, .. }, count): &(&Entry, usize)| {
        let times = if *count > 1 { format!(" ×{count}") } else { String::new() };
        format!("• {start}{link}{end}{times}")
    };
    lines.iter().map(line).collect::<Vec<_>>().join("\n")
}

/// `won` and `lost` are dollars.
fn header(name: &str, won: f64, lost: f64, wins: usize, losses: usize) -> String {
    let net = won - lost;
    let sign = if net >= 0.0 { "+" } else { "-" };
    // Without games this is no number, and `percent` shows 0.
    let rate = wins as f64 / (wins + losses) as f64 * 100.0;
    format!(
        "🎲 <b>Games</b>: {} [30D]\nNet: {sign}{} (Won {} • Lost {})\n{wins} wins • {losses} losses • {}% WR\n────────",
        escape_html(name),
        dollars(net.abs()),
        dollars(won),
        dollars(lost),
        percent(rate)
    )
}

fn dollars(value: f64) -> String {
    let thousands = value / 1000.0;
    match thousands {
        10.0.. => format!("${}k", to_fixed(thousands.round(), 0)),
        1.0.. => format!("${}k", to_fixed(thousands, 1)),
        _ => format!("${}", to_fixed(value, 2)),
    }
}

/// `/games`
pub async fn my_games(ctx: &Ctx) -> anyhow::Result<()> {
    let history = History::read(ctx, ctx.require_user()?).await?;
    let reply = match history.entries.is_empty() {
        true => Outgoing::text("You don't have any recent games."),
        false => history.menu(Tab::All, 0),
    };
    ctx.reply(reply).await?;
    Ok(())
}

/// The tab, the page and the owner of the list, such as `won:0:123`.
pub async fn show_games_tab(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let mut parts = data.splitn(3, ':');
    let tab = parts.next().and_then(Tab::parse);
    let page = parts.next().and_then(|page| page.parse().ok());
    let (Some(tab), Some(page), Some(owner)) = (tab, page, parts.next()) else {
        ctx.answer("Invalid request.").await;
        return Ok(());
    };
    change(ctx, owner, tab, page, "").await
}

pub async fn refresh_games(ctx: &Ctx, owner: &str) -> anyhow::Result<()> {
    change(ctx, owner, Tab::All, 0, "Refreshed!").await
}

async fn change(ctx: &Ctx, owner: &str, tab: Tab, page: usize, toast: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    if user.to_string() != owner {
        ctx.answer("This isn't your games list.").await;
        return Ok(());
    }
    ctx.with_grace("", async {
        let history = History::read(ctx, user).await?;
        ctx.show(history.menu(tab, page)).await?;
        ctx.answer(toast).await;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_protocol::Address;

    use super::super::testing::{app, app_with_prices, name, play};
    use super::*;
    use crate::store::games::NewGame;
    use crate::testing::TestApp;

    const DAY: i64 = 1_766_102_520_000;
    const MINUTE: i64 = 60_000;

    fn last(test: &TestApp, method: &str) -> Value {
        test.tg.calls(method).pop().unwrap()
    }

    /// The labels of the buttons and their data.
    fn buttons(message: &Value) -> Vec<(String, String)> {
        let rows = message["reply_markup"]["inline_keyboard"].as_array().unwrap().iter();
        let text = |value: &Value| value.as_str().unwrap().to_string();
        rows.flat_map(|row| row.as_array().unwrap())
            .map(|button| (text(&button["text"]), text(&button["callback_data"])))
            .collect()
    }

    fn icon(game: Address) -> String {
        format!("<a href=\"https://solscan.io/account/{game}\">🔎</a>")
    }

    /// The text below the header.
    fn body(message: &Value) -> String {
        message["text"].as_str().unwrap().split_once("────────\n").unwrap().1.into()
    }

    async fn press(test: &TestApp, data: &str) -> Value {
        show_games_tab(&test.press("tab", false), data).await.unwrap();
        last(test, "editMessageText")
    }

    #[tokio::test(start_paused = true)]
    async fn a_player_sees_the_last_games_in_tabs() {
        let test = app_with_prices();
        name(&test, 8, "@bob");
        let won = play(&test, 1, &[8, 7], Some(7), DAY);
        let lost = play(&test, 2, &[7, 8, 9], Some(8), DAY + MINUTE);
        let cancelled = play(&test, 3, &[9, 7], None, DAY + 2 * MINUTE);
        play(&test, 4, &[8, 9], Some(8), DAY);
        // One player used another app.
        let wallets = ["a", "b", "c"].map(String::from);
        test.app.stores.games.save_participant_addresses(&won.to_base58(), &wallets).unwrap();
        my_games(&test.message("/games", false)).await.unwrap();
        let sent = last(&test, "sendMessage");
        let at = |minutes: i64| short_date(DAY + minutes * MINUTE);
        let lines = [
            format!("• 🚫 1.5 USDC {}• 2/3 • by Player 9 • {}", icon(cancelled), at(2)),
            format!("• ❌ 1.5 USDC {}• 3/3 • vs @\u{2060}bob • {}", icon(lost), at(1)),
            format!("• ✅ 1.5 USDC {}• 3/3 • by @\u{2060}bob • {}", icon(won), at(0)),
        ];
        assert_eq!(
            sent["text"],
            format!(
                "🎲 <b>Games</b>: @alice [30D]\nNet: +$0.00 (Won $1.50 • Lost $1.50)\n1 wins • 1 losses • 50% WR\n\
                 ────────\nAll (3)\n{}",
                lines.join("\n")
            )
        );
        assert_eq!((&sent["parse_mode"], &sent["link_preview_options"]["is_disabled"]), (&json!("HTML"), &json!(true)));
        let labels: Vec<_> = buttons(&sent);
        let expected = [
            ("Won (1)", "games_tab:won:0:7"),
            ("Lost (1)", "games_tab:lost:0:7"),
            ("Canc (1)", "games_tab:cancelled:0:7"),
            ("[All (3)]", "games_tab:all:0:7"),
            ("🔁 Refresh", "games_refresh:7"),
        ];
        assert_eq!(labels, expected.map(|(label, data)| (label.to_string(), data.to_string())));

        for (tab, title, line) in
            [("won", "✅ Won (1)", 2), ("lost", "❌ Lost (1)", 1), ("cancelled", "🚫 Cancelled (1)", 0)]
        {
            let edit = press(&test, &format!("{tab}:0:7")).await;
            assert_eq!(body(&edit), format!("{title}\n{}", lines[line]));
        }
        refresh_games(&test.press("refresh", false), "7").await.unwrap();
        assert_eq!(body(&last(&test, "editMessageText")), format!("All (3)\n{}", lines.join("\n")));
        assert_eq!(last(&test, "answerCallbackQuery")["text"], "Refreshed!");
        assert_eq!(test.tg.calls("answerCallbackQuery")[0].get("text"), None);
    }

    #[tokio::test(start_paused = true)]
    async fn equal_games_share_a_line_and_the_rest_has_pages() {
        let test = app();
        name(&test, 7, "@alice");
        for id in 1..=12 {
            // The last three ended in the same minute.
            play(&test, id, &[7, 8], Some(7), DAY + MINUTE * i64::from(id.min(10)) + i64::from(id));
        }
        let first = press(&test, "won:0:7").await;
        let lines: Vec<String> = body(&first).lines().map(str::to_string).collect();
        assert_eq!((lines[0].as_str(), lines.len()), ("✅ Won (12) • Page 1/3", 4));
        assert!(lines[1].starts_with(&format!("• ✅ 1.5 USDC {}", icon(Address([12; 32])))), "{lines:?}");
        assert!(lines[1].ends_with(" ×3") && !lines[2].contains('×'), "{lines:?}");
        let moves = |message: &Value| buttons(message).split_off(4);
        let pair = |label: &str, data: &str| (label.to_string(), data.to_string());
        let refresh = || pair("🔁 Refresh", "games_refresh:7");
        assert_eq!(moves(&first), [refresh(), pair("Next ▶", "games_tab:won:1:7")]);
        let second = press(&test, "won:1:7").await;
        assert_eq!(
            moves(&second),
            [pair("◀ Prev", "games_tab:won:0:7"), refresh(), pair("Next ▶", "games_tab:won:2:7")]
        );
        let last = press(&test, "won:99:7").await;
        assert_eq!(moves(&last), [pair("◀ Prev", "games_tab:won:1:7"), refresh()]);
        assert_eq!(body(&last).lines().count(), 3);
        assert_eq!(body(&press(&test, "lost:0:7").await), "\n<i>No games in this category.</i>");
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_owner_turns_the_pages() {
        let test = app();
        show_games_tab(&test.press("tab", true), "won:0:8").await.unwrap();
        refresh_games(&test.press("refresh", true), "8").await.unwrap();
        for wrong in ["", "x:0:7", "won:x:7", "won:0"] {
            show_games_tab(&test.press("tab", true), wrong).await.unwrap();
        }
        let toasts: Vec<_> = test.tg.calls("answerCallbackQuery").iter().map(|call| call["text"].clone()).collect();
        assert_eq!(toasts[..2], ["This isn't your games list."; 2]);
        assert_eq!(toasts[2..], ["Invalid request."; 4]);
        assert_eq!(test.tg.methods().len(), 6);
    }

    #[tokio::test]
    async fn games_without_a_stake_or_a_result_do_not_count() {
        let test = app();
        let games = &test.app.stores.games;
        play(&test, 1, &[7], Some(7), DAY);
        let giveaway =
            NewGame { game_address: "ga", creator_telegram_id: "7", game_type: "giveaway", ..NewGame::default() };
        games.save_game(&giveaway).unwrap();
        games.complete_game("ga", "somebody", DAY, None).unwrap();
        let old = NewGame {
            game_address: "old",
            game_type: "coinflip",
            token_mint: Some("?"),
            max_players: Some(0),
            ..giveaway
        };
        games.save_game(&old).unwrap();
        games.complete_game("old", "", DAY, None).unwrap();
        games.save_participant_addresses("old", &["somebody".into()]).unwrap();
        let count = async || History::read(&test.message("/games", false), 7).await.unwrap().entries.len();
        assert_eq!(count().await, 1);

        // Older versions saved the system program as the winner of a cancelled game.
        games.complete_game("old", &SYSTEM_PROGRAM_ID.to_base58(), DAY, None).unwrap();
        let history = History::read(&test.message("/games", false), 7).await.unwrap();
        let entry = history.entries.iter().find(|entry| entry.tab == Tab::Cancelled).unwrap();
        // Nobody knows the token, so the line has no amount.
        assert_eq!((entry.start.as_str(), entry.end.starts_with("• 1/1 • by Player 7 • ")), ("🚫 ? ", true));

        // The winner has another app.
        let stranger = Address([9; 32]).to_base58();
        games.complete_game("old", &stranger, DAY, None).unwrap();
        let history = History::read(&test.message("/games", false), 7).await.unwrap();
        let entry = history.entries.iter().find(|entry| entry.tab == Tab::Lost).unwrap();
        assert!(
            entry.end.contains(&format!("• vs Wallet {} •", crate::format::short_mint(&stranger))),
            "{}",
            entry.end
        );
    }

    #[tokio::test]
    async fn a_new_player_has_no_games() {
        let test = app();
        my_games(&test.message("/games", true)).await.unwrap();
        assert_eq!(last(&test, "sendMessage")["text"], "You don't have any recent games.");
    }

    #[tokio::test]
    async fn the_header_has_a_name() {
        let test = app();
        let mut press = json!({ "update_id": 1, "message": crate::testing::message(5, "/games", false) });
        for (user, expected) in [
            (json!({ "id": 7, "is_bot": false, "first_name": "Al <b>" }), "Al &lt;b&gt;"),
            (json!({ "id": 7, "is_bot": false, "first_name": "TypeError" }), "Player"),
        ] {
            press["message"]["from"] = user;
            let history = History::read(&test.ctx(press.clone()), 7).await.unwrap();
            assert!(history.header.starts_with(&format!("🎲 <b>Games</b>: {expected} [30D]\n")), "{}", history.header);
        }
    }

    #[test]
    fn the_header_sums_up() {
        let numbers = |won, lost, wins, losses| {
            let header = header("A", won, lost, wins, losses);
            header.lines().skip(1).take(2).collect::<Vec<_>>().join(" | ")
        };
        assert_eq!(numbers(0.0, 0.0, 0, 0), "Net: +$0.00 (Won $0.00 • Lost $0.00) | 0 wins • 0 losses • 0% WR");
        assert_eq!(
            numbers(999.99, 1000.0, 2, 1),
            "Net: -$0.01 (Won $999.99 • Lost $1.0k) | 2 wins • 1 losses • 66.7% WR"
        );
        assert_eq!(
            numbers(10_500.0, 9_990.0, 1, 0),
            "Net: +$510.00 (Won $11k • Lost $10.0k) | 1 wins • 0 losses • 100% WR"
        );
    }
}
