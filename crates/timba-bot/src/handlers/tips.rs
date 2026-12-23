//! `/tips`: the tips of one person. `/tipboard`: the people of a group with the most tips.

use timba_runtime::env::js_trim;
use timba_runtime::time::now_ms;

use super::games::names::{quiet, quiet_name};
use super::members::{Members, UNCHECKED};
use super::own_list::{keyboard, owner_name, page_of, pressed_tab, turn, TabButton};
use crate::app::App;
use crate::format::{amount, amount_number, compact, compact_usd, escape_html, name_html, short_date, symbol};
use crate::leaderboard::{first, ranked_name};
use crate::store::games::{PlayerTip, Side, TipTotal};
use crate::telegram::{Ctx, Outgoing};

/// The lists show the tips of the last 30 days. Older ones lose their details.
const LISTED_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// The people in each list of `/tipboard`.
const SHOWN: usize = 5;
const UNPRICED: &str = "⚠️ I couldn't get a USD price for some tips when they were sent; they count as $0.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tab {
    Received,
    Sent,
    All,
}

impl Tab {
    const EACH: [Self; 3] = [Self::Received, Self::Sent, Self::All];

    fn parse(name: &str) -> Option<Self> {
        Self::EACH.into_iter().find(|tab| tab.texts().0 == name)
    }

    /// Its name in the data of a button, the label of the button and the title.
    fn texts(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Received => ("received", "Received", "📥 Received"),
            Self::Sent => ("sent", "Sent", "📤 Sent"),
            Self::All => ("all", "All", "All"),
        }
    }

    fn takes(self, tip: &PlayerTip) -> bool {
        self == Self::All || tip.is_received == (self == Self::Received)
    }
}

/// The tips of a person.
struct List<'a> {
    app: &'a App,
    owner: u64,
    /// Not HTML yet.
    name: String,
    /// Only the tips that were made in the group where the person reads them.
    is_group: bool,
    /// The newest first.
    tips: Vec<PlayerTip>,
}

impl<'a> List<'a> {
    fn read(ctx: &'a Ctx, owner: u64) -> anyhow::Result<Self> {
        let is_group = ctx.is_group();
        // Nobody in a group sees the tips that were made elsewhere.
        let chat_id = ctx.chat_id().filter(|_| is_group);
        let tips = ctx.app.stores.games.tips_of(&owner.to_string(), now_ms() - LISTED_MS, chat_id)?;
        Ok(Self { app: &ctx.app, owner, name: owner_name(ctx), is_group, tips })
    }

    fn of(&self, tab: Tab) -> Vec<&PlayerTip> {
        self.tips.iter().filter(|tip| tab.takes(tip)).collect()
    }

    fn place(&self) -> &'static str {
        if self.is_group {
            " in this group"
        } else {
            ""
        }
    }

    fn menu(&self, tab: Tab, page: usize) -> Outgoing {
        let tips = self.of(tab);
        let (shown, number) = page_of(&tips, page);
        let (name, _, title) = tab.texts();
        let body = if tips.is_empty() {
            "\n<i>No tips in this category.</i>".into()
        } else {
            let lines: Vec<String> = shown.iter().map(|tip| self.line(tip)).collect();
            format!("{title} ({}){number}\n{}", tips.len(), lines.join("\n"))
        };
        let dollars = |tab: Tab| compact_usd(self.of(tab).iter().filter_map(|tip| tip.usd).sum());
        let mut text = format!(
            "💸 <b>Tips</b>{}: {} [30D]\n📥 Received {} • 📤 Sent {}\n────────\n{body}",
            self.place(),
            escape_html(&self.name),
            dollars(Tab::Received),
            dollars(Tab::Sent)
        );
        if self.tips.iter().any(|tip| tip.usd.is_none()) {
            text += &format!("\n\n{UNPRICED}");
        }
        let tabs = Tab::EACH.map(|tab| {
            let (name, label, _) = tab.texts();
            TabButton { label, name, count: self.of(tab).len() }
        });
        Outgoing::html(text).keyboard(keyboard("tips", self.owner, &tabs, name, page)).no_preview()
    }

    /// `• 📥 1.5M TIMBA ($3.20) 🔎 • from @ana • 12 Nov 14:30`
    fn line(&self, tip: &PlayerTip) -> String {
        let exact = amount(tip.amount, tip.decimals);
        // The short form has six places at most, which could show a tiny tip as zero.
        let amount = if amount_number(tip.amount, tip.decimals) < 1000.0 { exact } else { compact(&exact) };
        let ticker = escape_html(&symbol(&tip.ticker, ""));
        let dollars = tip.usd.map(|usd| format!(" ({})", compact_usd(usd))).unwrap_or_default();
        // A transaction shows the wallets of both people, so a group gets no link to it.
        let url = self.app.explorer().transaction_url(&tip.signature).filter(|_| !self.is_group);
        let link = url.map(|url| format!(" <a href=\"{}\">🔎</a>", escape_html(&url))).unwrap_or_default();
        let (icon, word) = if tip.is_received { ("📥", "from") } else { ("📤", "to") };
        let other = escape_html(&quiet(&tip.other_name));
        format!("• {icon} {amount} {ticker}{dollars}{link} • {word} {other} • {}", short_date(tip.sent_at))
    }
}

/// `/tips`
pub async fn my_tips(ctx: &Ctx) -> anyhow::Result<()> {
    let list = List::read(ctx, ctx.require_user()?)?;
    let reply = match list.tips.is_empty() {
        true => Outgoing::text(format!("You don't have any recent tips{}.", list.place())),
        false => list.menu(Tab::All, 0),
    };
    ctx.reply(reply).await?;
    Ok(())
}

/// The tab, the page and the owner of the list, such as `sent:0:123`.
pub async fn show_tips_tab(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let Some((tab, page, owner)) = pressed_tab(ctx, data, Tab::parse).await else { return Ok(()) };
    change(ctx, owner, tab, page, "").await
}

pub async fn refresh_tips(ctx: &Ctx, owner: &str) -> anyhow::Result<()> {
    change(ctx, owner, Tab::All, 0, "Refreshed!").await
}

async fn change(ctx: &Ctx, owner: &str, tab: Tab, page: usize, toast: &str) -> anyhow::Result<()> {
    turn(ctx, "tips", owner, toast, async { Ok(List::read(ctx, ctx.require_user()?)?.menu(tab, page)) }).await
}

/// `/tipboard`
pub async fn tipboard(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(chat) = ctx.chat().filter(|_| ctx.is_group()) else {
        ctx.reply("❌ Tipboard is only available in group chats.").await?;
        return Ok(());
    };
    let (app, since) = (&ctx.app, now_ms() - LISTED_MS);
    let totals = |side: Side| app.stores.games.tip_totals(chat.id, since, side);
    let (senders, recipients) = (totals(Side::Sender)?, totals(Side::Recipient)?);
    let ids: Vec<String> = senders.iter().chain(&recipients).map(|person| person.telegram_id.clone()).collect();
    let mut members = Members::read(app, chat.id, &ids)?;
    let mut parts = Vec::new();
    // One after the other, so that nobody asks twice about someone who is in both.
    for (title, ranked) in [("📤 Top senders", &senders), ("📥 Top receivers", &recipients)] {
        parts.extend(top(app, chat.id, title, ranked, &mut members).await);
    }
    // Every tip has a sender, so the senders cover all of them.
    if !parts.is_empty() && senders.iter().any(|sender| sender.unpriced > 0) {
        parts.push(UNPRICED.into());
    }
    if members.is_unclear {
        parts.push(UNCHECKED.into());
    }
    let text = if parts.is_empty() {
        "💸 <b>Tips</b> [30D]\n\nNo tips yet - send one with /tip to appear here.".into()
    } else {
        let title = name_html(js_trim(chat.title.as_deref().unwrap_or_default()));
        format!("💸 <b>{title}</b> Tips [30D]\n\n{}", parts.join("\n\n"))
    };
    ctx.reply(Outgoing::html(text)).await?;
    Ok(())
}

/// The first members of a ranked list, as HTML. Nothing without members.
async fn top(app: &App, chat_id: i64, title: &str, ranked: &[TipTotal], members: &mut Members<'_>) -> Option<String> {
    let ranked: Vec<&TipTotal> = ranked.iter().collect();
    let people = loop {
        match first(&ranked, SHOWN, SHOWN, |person| members.has(&person.telegram_id)) {
            Ok(people) => break people,
            Err(unknown) => members.ask(unknown.iter().map(|person| &person.telegram_id)).await,
        }
    };
    let mut lines = vec![format!("<b>{title}</b>")];
    for (index, person) in people.iter().enumerate() {
        let name = quiet_name(app, Some(chat_id), &person.telegram_id).await;
        let tips = if person.tips == 1 { "tip" } else { "tips" };
        lines.push(format!("{} {} • {} {tips}", ranked_name(index, &name), compact_usd(person.usd), person.tips));
    }
    (!people.is_empty()).then(|| lines.join("\n"))
}

/// Erases the details of the tips that are too old for the lists.
pub async fn erase_old_details(app: std::sync::Arc<App>) -> anyhow::Result<()> {
    Ok(app.stores.games.erase_tip_details(now_ms() - LISTED_MS)?)
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::super::games::testing::{app, damage, name, GROUP};
    use super::*;
    use crate::store::payments::{Tip, TipDetails};
    use crate::testing::{message, TestApp};

    const HOUR: i64 = 60 * 60 * 1000;
    const EVA: u64 = 30;
    const GONE: u64 = 40;

    /// A tip of 1 SOL, worth $10, from user 8 to user 7 in the group.
    fn tip(from: u64, to: u64) -> Tip {
        let details = TipDetails {
            chat_id: GROUP,
            sender_name: "Sender".into(),
            recipient_name: "@target".into(),
            amount: 1_000_000_000,
            ticker: "SOL".into(),
            decimals: 9,
            usd: Some(10.0),
        };
        Tip { from, to, notice: String::new(), details: Some(details) }
    }

    fn change(mut tip: Tip, change: impl FnOnce(&mut TipDetails)) -> Tip {
        change(tip.details.as_mut().unwrap());
        tip
    }

    fn worth(from: u64, to: u64, usd: impl Into<Option<f64>>) -> Tip {
        change(tip(from, to), |details| details.usd = usd.into())
    }

    /// Saves a tip from `ago` milliseconds ago, and returns its date in a list.
    fn save_old(test: &TestApp, tip: &Tip, ago: i64) -> String {
        let (at, signature) = (now_ms() - ago, format!("sig{}", rand::random::<u64>()));
        test.app.stores.games.record_tip(&signature, tip, at).unwrap();
        short_date(at)
    }

    fn save(test: &TestApp, tip: &Tip) -> String {
        save_old(test, tip, 0)
    }

    fn last(test: &TestApp, method: &str) -> Value {
        test.tg.calls(method).pop().unwrap()
    }

    fn text(message: &Value) -> String {
        message["text"].as_str().unwrap().into()
    }

    /// The lines of the answer to `/tips`.
    async fn lines(test: &TestApp, group: bool) -> Vec<String> {
        my_tips(&test.message("/tips", group)).await.unwrap();
        text(&last(test, "sendMessage")).split('\n').map(str::to_string).collect()
    }

    /// The labels of the buttons and their data.
    fn buttons(message: &Value) -> Vec<(String, String)> {
        let rows = message["reply_markup"]["inline_keyboard"].as_array().unwrap().iter();
        let text = |value: &Value| value.as_str().unwrap().to_string();
        rows.flat_map(|row| row.as_array().unwrap())
            .map(|button| (text(&button["text"]), text(&button["callback_data"])))
            .collect()
    }

    fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
        expected.iter().map(|(label, data)| (label.to_string(), data.to_string())).collect()
    }

    /// The lines below the header after a press on a tab.
    async fn body(test: &TestApp, data: &str) -> String {
        show_tips_tab(&test.press("tab", false), data).await.unwrap();
        text(&last(test, "editMessageText")).split_once("────────\n").unwrap().1.into()
    }

    fn toasts(test: &TestApp) -> Vec<Value> {
        test.tg.calls("answerCallbackQuery").iter().map(|call| call["text"].clone()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn both_people_see_a_tip_from_their_side() {
        let test = app();
        let date = save(&test, &worth(8, 7, 300.0));
        test.app.stores.games.record_tip("sent", &worth(7, 8, 4.5), now_ms() - 40 * 24 * HOUR).unwrap();
        my_tips(&test.message("/tips", true)).await.unwrap();
        let sent = last(&test, "sendMessage");
        assert_eq!(
            text(&sent),
            format!(
                "💸 <b>Tips</b> in this group: @alice [30D]\n📥 Received $300.00 • 📤 Sent $0.00\n────────\nAll (1)\n\
                 • 📥 1 SOL ($300.00) • from Sender • {date}"
            )
        );
        assert_eq!((&sent["parse_mode"], &sent["link_preview_options"]["is_disabled"]), (&json!("HTML"), &json!(true)));
        assert_eq!(
            buttons(&sent),
            pairs(&[
                ("Received (1)", "tips_tab:received:0:7"),
                ("Sent (0)", "tips_tab:sent:0:7"),
                ("[All (1)]", "tips_tab:all:0:7"),
                ("🔁 Refresh", "tips_refresh:7"),
            ])
        );
        let test = app();
        let date = save(&test, &worth(7, 8, 300.0));
        assert_eq!(
            lines(&test, true).await[1..],
            [
                "📥 Received $0.00 • 📤 Sent $300.00",
                "────────",
                "All (1)",
                &format!("• 📤 1 SOL ($300.00) • to @\u{2060}target • {date}")
            ]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_private_list_links_the_transactions_and_has_the_tips_of_all_chats() {
        let test = app();
        test.app.stores.games.record_tip("5ig", &tip(8, 7), now_ms()).unwrap();
        save_old(&test, &change(worth(8, 7, 5.0), |details| details.chat_id = 7), HOUR);
        let private = lines(&test, false).await;
        assert_eq!(
            private[..4],
            ["💸 <b>Tips</b>: @alice [30D]", "📥 Received $15.00 • 📤 Sent $0.00", "────────", "All (2)"]
        );
        let link = "• 📥 1 SOL ($10.00) <a href=\"https://solscan.io/tx/5ig\">🔎</a> • from Sender • ";
        assert!(private[4].starts_with(link), "{private:?}");
        let group = lines(&test, true).await;
        assert_eq!(group[1..4], ["📥 Received $10.00 • 📤 Sent $0.00", "────────", "All (1)"]);
        assert!(group[4].starts_with("• 📥 1 SOL ($10.00) • from Sender • ") && group.len() == 5, "{group:?}");
        show_tips_tab(&test.press("tab", true), "received:0:7").await.unwrap();
        assert!(text(&last(&test, "editMessageText")).contains("in this group: @alice [30D]\n📥 Received $10.00"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_tip_without_a_price_adds_no_dollars_and_names_are_escaped() {
        let test = app();
        save_old(&test, &tip(8, 7), HOUR);
        let date = save(
            &test,
            &change(worth(8, 7, None), |details| {
                details.sender_name = "<Ana & co>".into();
                (details.amount, details.ticker, details.decimals) = (1_560_000_000_000, "A&B".into(), 6);
            }),
        );
        let lines = lines(&test, true).await;
        assert_eq!(lines[1], "📥 Received $10.00 • 📤 Sent $0.00");
        assert_eq!(lines[4], format!("• 📥 1.5M A&amp;B • from &lt;Ana &amp; co&gt; • {date}"));
        assert_eq!(lines[6..], ["", UNPRICED]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_tip_shows_its_whole_amount_below_a_thousand() {
        for (amount, shown) in [(10, "0.0000001"), (99_999_999_999, "999.99999999"), (100_000_000_000, "1k")] {
            let test = app();
            save(&test, &change(worth(8, 7, None), |details| (details.amount, details.decimals) = (amount, 8)));
            let lines = lines(&test, true).await;
            assert!(lines[4].starts_with(&format!("• 📥 {shown} SOL • from")), "{lines:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn names_like_errors_do_not_hide_the_list() {
        let test = app();
        save(
            &test,
            &change(tip(8, 7), |details| {
                (details.sender_name, details.ticker) = ("Error 404".into(), "ERROR".into());
            }),
        );
        let mut asked = message(5, "/tips", true);
        asked["from"] = json!({ "id": 7, "is_bot": false, "first_name": "Exception" });
        my_tips(&test.ctx(json!({ "update_id": 1, "message": asked }))).await.unwrap();
        let shown = text(&last(&test, "sendMessage")).replace('\u{2060}', "");
        assert!(shown.starts_with("💸 <b>Tips</b> in this group: Exception [30D]\n"), "{shown}");
        assert!(shown.contains("• 📥 1 ERROR ($10.00) • from Error 404 • "), "{shown}");
    }

    #[tokio::test(start_paused = true)]
    async fn the_list_covers_thirty_days_and_can_be_empty() {
        let test = app();
        assert_eq!(lines(&test, true).await, ["You don't have any recent tips in this group."]);
        save_old(&test, &tip(8, 7), 30 * 24 * HOUR + 60_000);
        assert_eq!(lines(&test, false).await, ["You don't have any recent tips."]);
        save_old(&test, &tip(8, 7), 30 * 24 * HOUR - 60_000);
        assert_eq!(lines(&test, false).await[3], "All (1)");
    }

    #[tokio::test(start_paused = true)]
    async fn the_owner_turns_pages_and_opens_tabs() {
        let test = app();
        let dates: Vec<String> = (0..6).map(|hours| save_old(&test, &tip(8, 7), hours * HOUR)).collect();
        save(&test, &tip(7, 8));
        let last_page = body(&test, "received:9:7").await;
        assert!(last_page.starts_with("📥 Received (6) • Page 2/2\n• 📥 1 SOL"), "{last_page}");
        assert!(last_page.ends_with(&format!("from Sender • {}", dates[5])), "{last_page}");
        assert_eq!(
            buttons(&last(&test, "editMessageText")),
            pairs(&[
                ("[Received (6)]", "tips_tab:received:0:7"),
                ("Sent (1)", "tips_tab:sent:0:7"),
                ("All (7)", "tips_tab:all:0:7"),
                ("◀ Prev", "tips_tab:received:0:7"),
                ("🔁 Refresh", "tips_refresh:7"),
            ])
        );
        assert!(body(&test, "sent:0:7").await.starts_with("📤 Sent (1)\n• 📤"));
        assert!(body(&test, "all:0:7").await.starts_with("All (7) • Page 1/2\n"));
        assert_eq!(buttons(&last(&test, "editMessageText"))[4], pairs(&[("Next ▶", "tips_tab:all:1:7")])[0]);
        test.sql("games.sqlite", "DELETE FROM wrapped_tips WHERE sender = '7'");
        assert_eq!(body(&test, "sent:0:7").await, "\n<i>No tips in this category.</i>");
        refresh_tips(&test.press("refresh", false), "7").await.unwrap();
        assert!(text(&last(&test, "editMessageText")).contains("\nAll (6) • Page 1/2\n"));
        assert_eq!(toasts(&test).last(), Some(&json!("Refreshed!")));
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_else_turns_a_list() {
        let test = app();
        save(&test, &tip(8, 7));
        show_tips_tab(&test.press("tab", true), "sent:0:8").await.unwrap();
        refresh_tips(&test.press("refresh", true), "8").await.unwrap();
        show_tips_tab(&test.press("tab", true), "won:0:7").await.unwrap();
        assert_eq!(toasts(&test), ["This isn't your tips list.", "This isn't your tips list.", "Invalid request."]);
        assert!(test.tg.calls("editMessageText").is_empty());
    }

    /// Everybody is in the group, except `GONE`.
    fn board_app() -> TestApp {
        let test = app();
        for (id, known) in [(8, "Sender"), (7, "@target"), (EVA, "<Eva>"), (GONE, "@gone")] {
            name(&test, id, known);
        }
        let games = &test.app.stores.games;
        let everybody: Vec<_> = (1..=GONE).map(|id| (id.to_string(), id != GONE)).collect();
        games.save_memberships(GROUP, &everybody, now_ms()).unwrap();
        test
    }

    async fn board(test: &TestApp) -> String {
        tipboard(&test.message("/tb", true)).await.unwrap();
        text(&last(test, "sendMessage"))
    }

    fn asked(test: &TestApp) -> Vec<u64> {
        test.tg.calls("getChatMember").iter().map(|call| call["user_id"].as_u64().unwrap()).collect()
    }

    fn answer_member(test: &TestApp, id: u64, status: &str) {
        let user = json!({ "id": id, "is_bot": false, "first_name": "Zed" });
        test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": status, "user": user } })));
    }

    #[tokio::test(start_paused = true)]
    async fn the_board_ranks_the_members_of_the_group() {
        let test = board_app();
        for tip in
            [worth(8, 7, 100.0), worth(8, 7, 20.0), worth(EVA, 7, 45.5), worth(GONE, EVA, 500.0), worth(8, GONE, 900.0)]
        {
            save(&test, &tip);
        }
        // Not in this group, and too old.
        save(&test, &change(worth(EVA, 7, 700.0), |details| details.chat_id = 7));
        save_old(&test, &worth(EVA, 7, 700.0), 30 * 24 * HOUR + 60_000);
        assert_eq!(
            board(&test).await,
            "💸 <b>Group</b> Tips [30D]\n\n\
             <b>📤 Top senders</b>\n1. 🥇 <b>Sender</b> $1.0k • 3 tips\n2. 🥈 <b>&lt;Eva&gt;</b> $45.50 • 1 tip\n\n\
             <b>📥 Top receivers</b>\n1. 🥇 <b>&lt;Eva&gt;</b> $500.00 • 1 tip\n2. 🥈 <b>@\u{2060}target</b> $165.50 • 3 tips"
        );
        assert_eq!(last(&test, "sendMessage")["parse_mode"], "HTML");
        assert!(asked(&test).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_board_asks_about_no_more_people_than_it_needs() {
        let test = app();
        (1..=12).for_each(|id| name(&test, id, &format!("P{id}")));
        for id in 1..=12 {
            save(&test, &worth(id, 12, 100.0 - id as f64));
        }
        for id in [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12] {
            answer_member(&test, id, if id == 3 { "left" } else { "member" });
        }
        let shown = board(&test).await;
        let senders: Vec<&str> = shown.split("\n\n").nth(1).unwrap().lines().skip(1).collect();
        assert_eq!(
            senders,
            [
                "1. 🥇 <b>P1</b> $99.00 • 1 tip",
                "2. 🥈 <b>P2</b> $98.00 • 1 tip",
                "3. 🥉 <b>P4</b> $96.00 • 1 tip",
                "4. <b>P5</b> $95.00 • 1 tip",
                "5. <b>P6</b> $94.00 • 1 tip",
            ]
        );
        // User 12 is only in the second list.
        assert_eq!(asked(&test), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12]);
        assert_eq!(board(&test).await, shown);
        assert_eq!(asked(&test).len(), 11, "the bot remembers the members");
    }

    #[tokio::test(start_paused = true)]
    async fn the_board_says_that_tips_without_a_price_count_as_nothing() {
        let test = board_app();
        save(&test, &worth(8, 7, None));
        save(&test, &worth(EVA, 7, 3.0));
        assert_eq!(
            board(&test).await,
            format!(
                "💸 <b>Group</b> Tips [30D]\n\n\
                 <b>📤 Top senders</b>\n1. 🥇 <b>&lt;Eva&gt;</b> $3.00 • 1 tip\n2. 🥈 <b>Sender</b> $0.00 • 1 tip\n\n\
                 <b>📥 Top receivers</b>\n1. 🥇 <b>@\u{2060}target</b> $3.00 • 2 tips\n\n{UNPRICED}"
            )
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_board_without_members_has_no_tips() {
        const EMPTY: &str = "💸 <b>Tips</b> [30D]\n\nNo tips yet - send one with /tip to appear here.";
        let test = board_app();
        assert_eq!(board(&test).await, EMPTY);
        save(&test, &worth(GONE, GONE, None));
        assert_eq!(board(&test).await, EMPTY);
        save(&test, &tip(8, GONE));
        assert_eq!(
            board(&test).await,
            "💸 <b>Group</b> Tips [30D]\n\n<b>📤 Top senders</b>\n1. 🥇 <b>Sender</b> $10.00 • 1 tip\n\n".to_string()
                + UNPRICED
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_board_says_when_telegram_gives_no_answer() {
        let test = app();
        name(&test, 7, "@target");
        save(&test, &tip(8, 7));
        test.tg.limit("getChatMember", 100);
        answer_member(&test, 7, "member");
        assert_eq!(
            board(&test).await,
            format!(
                "💸 <b>Group</b> Tips [30D]\n\n\
                 <b>📥 Top receivers</b>\n1. 🥇 <b>@\u{2060}target</b> $10.00 • 1 tip\n\n{UNCHECKED}"
            )
        );
        let test = app();
        save(&test, &tip(8, 8));
        test.tg.limit("getChatMember", 100);
        assert_eq!(board(&test).await, format!("💸 <b>Group</b> Tips [30D]\n\n{UNCHECKED}"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_refusal_about_the_group_says_nothing_about_its_people() {
        for refusal in ["Bad Request: CHAT_ADMIN_REQUIRED", "Bad Request: member list is inaccessible"] {
            let test = app();
            (7..=8).for_each(|id| name(&test, id, &format!("P{id}")));
            save(&test, &tip(8, 7));
            (0..2).for_each(|_| test.tg.refuse("getChatMember", 400, refusal));
            assert_eq!(board(&test).await, format!("💸 <b>Group</b> Tips [30D]\n\n{UNCHECKED}"));
            for id in [8, 7] {
                answer_member(&test, id, "member");
            }
            assert!(board(&test).await.contains("1. 🥇 <b>P8</b> $10.00 • 1 tip"), "the bot asks again");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_board_stops_asking_when_telegram_says_nothing() {
        let test = app();
        for id in 1..=20 {
            save(&test, &worth(id, 100 + id, 100.0 - id as f64));
        }
        let refuse = || test.tg.refuse("getChatMember", 400, "Bad Request: CHAT_ADMIN_REQUIRED");
        (0..100).for_each(|_| refuse());
        assert_eq!(board(&test).await, format!("💸 <b>Group</b> Tips [30D]\n\n{UNCHECKED}"));
        assert_eq!(asked(&test), [1, 2, 3, 4, 5]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_about_somebody_lets_the_board_go_on() {
        let test = app();
        (1..=20).for_each(|id| name(&test, id, &format!("P{id}")));
        for id in 1..=20 {
            save(&test, &worth(id, 100 + id, 100.0 - id as f64));
        }
        // 16 people have no answer, but never more than 4 in a row. The people who got tips come next.
        for person in 1..=20 {
            match person % 5 {
                0 => answer_member(&test, person, "left"),
                _ => test.tg.refuse("getChatMember", 400, "Bad Request: CHAT_ADMIN_REQUIRED"),
            }
        }
        (0..100).for_each(|_| test.tg.refuse("getChatMember", 400, "Bad Request: CHAT_ADMIN_REQUIRED"));
        assert_eq!(board(&test).await, format!("💸 <b>Group</b> Tips [30D]\n\n{UNCHECKED}"));
        assert_eq!(asked(&test), (1..=20).chain(101..=105).collect::<Vec<_>>());
    }

    #[tokio::test(start_paused = true)]
    async fn a_group_can_have_a_name_like_an_error() {
        let test = board_app();
        name(&test, 8, "Error 404");
        save(&test, &tip(8, 7));
        let mut asked = message(5, "/tb", true);
        asked["chat"]["title"] = json!(" Trial & Error ");
        tipboard(&test.ctx(json!({ "update_id": 1, "message": asked }))).await.unwrap();
        let shown = text(&last(&test, "sendMessage")).replace('\u{2060}', "");
        assert!(shown.starts_with("💸 <b>Trial &amp; Error</b> Tips [30D]\n"), "{shown}");
        assert!(shown.contains("1. 🥇 <b>Error 404</b> $10.00 • 1 tip"), "{shown}");
    }

    #[tokio::test]
    async fn a_private_chat_has_no_board() {
        let test = app();
        tipboard(&test.message("/tipboard", false)).await.unwrap();
        assert_eq!(text(&last(&test, "sendMessage")), "❌ Tipboard is only available in group chats.");
    }

    #[tokio::test]
    async fn a_failed_read_is_an_error() {
        let test = app();
        damage(&test, "games.sqlite", "DROP TABLE wrapped_tips");
        assert!(my_tips(&test.message("/tips", true)).await.is_err());
        assert!(tipboard(&test.message("/tb", true)).await.is_err());
        assert!(erase_old_details(test.app.clone()).await.is_err());
    }

    #[tokio::test]
    async fn only_tips_that_the_lists_show_keep_their_details() {
        let test = app();
        save_old(&test, &tip(8, 7), 30 * 24 * HOUR + 60_000);
        save_old(&test, &tip(8, 7), 30 * 24 * HOUR - 60_000);
        erase_old_details(test.app.clone()).await.unwrap();
        assert_eq!(test.app.stores.games.tips_of("7", 0, None).unwrap().len(), 1);
    }
}
