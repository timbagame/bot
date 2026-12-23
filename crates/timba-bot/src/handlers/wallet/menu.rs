//! The wallet menu: SOL and one page of tokens, with their value and how their prices changed.
//!
//! A page that was read before is shown at once, with its age, and read again in the background.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::{error, warn};
use tokio::time::Instant;

use super::balances::{in_order, HeldToken};
use super::marks;
use crate::app::App;
use crate::error::GENERIC_ERROR;
use crate::format::{amount, amount_number, copyable, duration, escape_html, signed_percent, symbols, truncate, usd};
use crate::keyboards;
use crate::telegram::{Ctx, Media, MessageRef, Outgoing, Telegram, TgError};
use crate::wallet::Holding;

const PAGE_SIZE: usize = 8;
const VIDEO: &str = "CgACAgEAAxkBAAMDaQ0M13GXsOvS-Sbb3E_QntmacWoAAsQGAAKOMNBHC0hnpwojqy82BA";
/// The longest caption that Telegram takes, in UTF-16 units.
const MAX_CAPTION: usize = 1_024;
/// How long a page can be shown while a new one is read.
const PAGE_LIFE: Duration = Duration::from_secs(10 * 60);
/// Balances of this age show how old they are, and are read again.
const SHOWN_AGE: Duration = Duration::from_secs(5);
/// A label of this age is replaced even when the balances did not change.
const OLD_LABEL: Duration = Duration::from_secs(30);

/// A page of a wallet as it was read.
#[derive(Debug, Clone)]
pub struct Page {
    lamports: u64,
    tokens: Vec<HeldToken>,
    /// Counts from 0.
    number: u32,
    count: u32,
    /// The [`balance_version`](crate::wallet::Wallet::balance_version) that it belongs to.
    version: u64,
    read_at: Instant,
}

impl Page {
    fn differs_from(&self, other: &Self) -> bool {
        let content = |page: &Self| (page.lamports, page.number, page.count);
        let amounts = |page: &Self| page.tokens.iter().map(|token| (token.mint, token.amount)).collect::<Vec<_>>();
        content(self) != content(other) || amounts(self) != amounts(other)
    }
}

/// Why there is no page to show.
enum Unread {
    /// The user read the wallet too often and must wait these seconds.
    TooOften(u64),
    Failed(anyhow::Error),
}

/// Shows a page of the wallet of the user of this update: in place of the pressed menu, or as a
/// new message in the private chat.
pub(super) async fn show(ctx: &Ctx, number: u32) -> anyhow::Result<()> {
    let app = &ctx.app;
    let user = ctx.require_user()?;
    let owner = app.wallet.address(user)?;
    let version = app.wallet.balance_version(&owner);
    let kept = app.states.wallet.pages.get(&(user, number)).filter(|page| page.version == version);
    let page = match kept {
        Some(page) => page,
        None => match read(app, user, &owner, number).await {
            Ok(page) => page,
            Err(reason) => return Ok(deliver(ctx, user, problem(&owner, reason)).await.map(drop)?),
        },
    };
    let menu = render(app, &owner, &page).await;
    let caption = menu.text.clone();
    let Some(at) = deliver(ctx, user, menu).await? else { return Ok(()) };
    if ctx.message().is_some() {
        let copy = format!("{caption}\n\n<i>The full wallet menu is in our private chat.</i>");
        match ctx.reply_in_secret(Outgoing::html(copy).no_preview()).await {
            Err(error) if !error.needs_admin() => warn!("Could not show the balances in the group: {error}"),
            _ => {}
        }
    }
    refresh_later(app, user, owner, at, page);
    Ok(())
}

async fn read(app: &App, user: u64, owner: &Address, number: u32) -> Result<Page, Unread> {
    app.states.wallet.count_read(app, user).map_err(Unread::TooOften)?;
    let failed = |error| Unread::Failed(anyhow::Error::new(error));
    let version = app.wallet.balance_version(owner);
    let (lamports, holdings) = tokio::join!(app.wallet.sol_balance(owner), app.wallet.fresh_holdings(owner));
    let lamports = lamports.or_else(|error| app.wallet.last_sol_balance(owner).ok_or(error)).map_err(failed)?;
    let holdings = holdings.map_err(failed)?;
    marks::keep_only(app, owner, &holdings);

    // The names of all tokens can take many requests, so the ones that the bot knows give the order.
    let mints: Vec<Address> = holdings.iter().map(|holding| holding.mint).collect();
    let order = in_order(app, &holdings, app.tokens.known_tickers(&mints));
    let count = u32::try_from(order.len().div_ceil(PAGE_SIZE)).unwrap_or(u32::MAX).max(1);
    let shown = number.min(count - 1);
    let first = usize::try_from(shown).unwrap_or(usize::MAX).saturating_mul(PAGE_SIZE);
    let mints: Vec<Address> = order.iter().skip(first).take(PAGE_SIZE).map(|token| token.mint).collect();
    let on_page: Vec<Holding> = holdings.into_iter().filter(|holding| mints.contains(&holding.mint)).collect();
    let tokens = in_order(app, &on_page, app.tokens.page_tickers(&mints).await);
    let page = Page { lamports, tokens, number: shown, count, version, read_at: Instant::now() };
    if app.wallet.balance_version(owner) == version {
        app.states.wallet.pages.put((user, number), page.clone(), PAGE_LIFE);
    }
    Ok(page)
}

/// Asks for the current prices and writes the menu.
async fn render(app: &App, owner: &Address, page: &Page) -> Outgoing {
    let mints: Vec<Address> =
        std::iter::once(WRAPPED_SOL_MINT).chain(page.tokens.iter().map(|token| token.mint)).collect();
    let prices = app.prices.shown(&mints).await;
    let changes = marks::changes(app, owner, &page.tokens, &prices);
    let value = |mint: &Address, amount: u64, decimals: u8| {
        let dollars = prices.get(mint)?.usd * amount_number(amount, decimals);
        Some(format!(" (${})", truncate(&usd(dollars), 32)))
    };

    let owner = owner.to_base58();
    let link = app.explorer().account_url(&owner);
    let icon = link.map_or_else(|| "🔎".to_string(), |url| format!("<a href=\"{url}\">🔎</a>"));
    let mut text = format!("Solana address {icon}\n\n{} (Tap to copy)\n", copyable(&owner));
    let sol = value(&WRAPPED_SOL_MINT, page.lamports, 9).unwrap_or_default();
    let mut lines = vec![format!("SOL: {} SOL{sol}", copyable(&amount(page.lamports, 9)))];
    let mut tokens: Vec<(&HeldToken, String)> =
        page.tokens.iter().map(|token| (token, token.mint.to_base58())).collect();
    tokens.sort_by_key(|(token, mint)| (token.mint != WRAPPED_SOL_MINT, *mint != app.config.default_token.mint));
    let names: Vec<(&str, &str)> = tokens.iter().map(|(token, mint)| (token.ticker.as_str(), mint.as_str())).collect();
    for ((token, _), name) in tokens.iter().zip(symbols(&names)) {
        let value = value(&token.mint, token.amount, token.decimals).unwrap_or_default();
        let change = changes.get(&token.mint).map(|ratio| format!(" {}", signed_percent(*ratio)));
        let amount = copyable(&token.amount_text());
        lines.push(format!("{}: {amount}{value}{}", escape_html(&name), change.unwrap_or_default()));
    }

    let age = page.read_at.elapsed();
    let is_old = age >= SHOWN_AGE;
    let seconds = i64::try_from(age.as_secs()).unwrap_or(i64::MAX);
    let footer = if is_old { format!("\n\n<i>Updated {} ago</i>", duration(seconds)) } else { String::new() };
    let length = |text: &str| text.encode_utf16().count();
    for line in lines {
        if length(&text) + 1 + length(&line) + length(&footer) > MAX_CAPTION {
            break;
        }
        text.push('\n');
        text.push_str(&line);
    }
    text.push_str(&footer);
    Outgoing::html(text).keyboard(keyboards::wallet(page.number, page.count))
}

/// The menu without balances, and why.
fn problem(owner: &Address, reason: Unread) -> Outgoing {
    let text = match reason {
        Unread::TooOften(seconds) => {
            warn!("Too many reads of the wallet {owner}, the next one is in {seconds}s");
            let wait = format!("⏳ <i>Too many refreshes</i>\n<i>Try again in {seconds}s.</i>");
            format!("💳 <b>Wallet</b>\n\n{}\n\n{wait}", copyable(&owner.to_base58()))
        }
        Unread::Failed(error) => {
            error!("Could not read the wallet {owner}: {error:#}");
            GENERIC_ERROR.into()
        }
    };
    Outgoing::html(text).keyboard(keyboards::wallet(0, 1))
}

/// Shows the menu with its video, or as text when Telegram cannot use the video. Says where it is
/// now, or `None` when the user has no open chat with the bot.
async fn deliver(ctx: &Ctx, user: u64, menu: Outgoing) -> Result<Option<MessageRef>, TgError> {
    let tg = &ctx.app.tg;
    let video = menu.clone().media(Media::Video(VIDEO.into()));
    // The bot can only edit its own messages.
    let pressed = ctx.menu_message().filter(|message| message.from.as_ref().is_some_and(|from| from.is_bot));
    if let Some(at) = pressed.map(MessageRef::from) {
        match tg.edit_media(at, &video).await {
            Ok(()) => return Ok(Some(at)),
            Err(error) if error.is_not_modified() => return Ok(Some(at)),
            Err(error) if error.is_bad_media() => return ctx.show(menu).await.map(|shown| Some(shown.at)),
            Err(error) => warn!("Could not edit the wallet menu, sending a new one: {error}"),
        }
    }
    let sent = match i64::try_from(user) {
        Ok(chat_id) if ctx.message().is_some() && !ctx.is_private() => tg.send_with_fallback(chat_id, video).await,
        _ => {
            let video = if ctx.callback().is_some() { video.standalone() } else { video };
            match ctx.reply(video).await {
                Err(error) if error.is_bad_media() => return ctx.show(menu).await.map(|shown| Some(shown.at)),
                sent => sent,
            }
        }
    };
    match sent {
        Err(error) if error.is_private_chat_closed() => {
            explain_closed_chat(ctx).await;
            Ok(None)
        }
        sent => Ok(Some((&sent?).into())),
    }
}

async fn explain_closed_chat(ctx: &Ctx) {
    if ctx.is_private() {
        return;
    }
    let start = match ctx.app.tg.me().filter(|me| !me.username.is_empty()) {
        Some(me) => format!("Tap <a href=\"https://t.me/{0}\">@{0}</a> and press <b>Start</b>", me.username),
        None => "Open a private chat with the bot, tap <b>Start</b>".into(),
    };
    let text = format!(
        "❌ <b>I can’t DM you yet</b>\n\nStart a private chat with the bot so I can share your balances.\n{start}, then \
         run /balance again."
    );
    if let Err(error) = ctx.reply_to_sender(Outgoing::html(text).no_preview()).await {
        warn!("Could not ask a user to open the private chat: {error}");
    }
}

/// Replaces a menu of old balances, unless someone presses one of its buttons before that.
fn refresh_later(app: &Arc<App>, user: u64, owner: Address, at: MessageRef, shown: Page) {
    let age = shown.read_at.elapsed();
    if age < SHOWN_AGE {
        return;
    }
    let press = app.states.wallet.presses.stale(&at);
    let state = app.clone();
    let tg = app.tg.while_wanted(move || state.states.wallet.presses.stale(&at) == press);
    let app = app.clone();
    drop(app.tasks.clone().spawn("wallet refresh", async move {
        let page = match read(&app, user, &owner, shown.number).await {
            Ok(page) => page,
            Err(Unread::TooOften(_)) => return,
            Err(Unread::Failed(error)) => return warn!("Could not read the wallet {owner} again: {error:#}"),
        };
        if page.differs_from(&shown) || age >= OLD_LABEL {
            replace(&tg, at, render(&app, &owner, &page).await.no_preview()).await;
        }
    }));
}

/// Edits the menu in place, and never sends a new message.
async fn replace(tg: &Telegram, at: MessageRef, menu: Outgoing) {
    let edited = match tg.edit_caption(at, &menu).await {
        Err(error) if error.has_nothing_to_edit() => tg.edit_text(at, &menu).await,
        edited => edited,
    };
    match edited {
        Ok(()) | Err(TgError::Unwanted { .. }) => {}
        Err(error) if error.is_not_modified() || error.is_rate_limited() => {}
        Err(error) => warn!("Could not refresh a wallet menu: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_runtime::solana::rpc::RpcError;

    use super::*;
    use crate::error::written_text;
    use crate::format::short_mint;
    use crate::handlers::wallet::testing::{fund, owner, price, unnamed, usual, SOL, TIMBA};
    use crate::handlers::wallet::{menu_used, open, refresh, show};
    use crate::testing::{alice, message, test_app, test_app_with, TestApp};
    use crate::tokens::registry::{LISTED, USDC_MINT};
    use crate::wallet::testing::{child_log, OWN_RPC};

    /// A press under the wallet video, by update number `id`.
    fn press(test: &TestApp, id: u32, data: &str) -> Ctx {
        let mut menu = message(5, "", false);
        menu["from"] = json!({ "id": 99, "is_bot": true, "first_name": "Timba" });
        let ctx = test.ctx(json!({ "update_id": id, "callback_query": {
            "id": "cb1", "from": alice(), "chat_instance": "1", "data": data, "message": menu,
        }}));
        menu_used(&ctx, ctx.at().unwrap());
        ctx
    }

    async fn pass(seconds: u64) {
        tokio::time::sleep(Duration::from_secs(seconds)).await;
    }

    fn captions(test: &TestApp) -> Vec<String> {
        let calls = test.tg.calls("editMessageMedia");
        calls.iter().map(|call| call["media"]["caption"].as_str().unwrap().to_string()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn the_menu_lists_everything_in_the_wallet() {
        let test = test_app();
        usual(&test);
        let owner = owner(&test);
        test.chain.hold(&owner, &timba_protocol::address::TOKEN_PROGRAM_ID, &WRAPPED_SOL_MINT, SOL / 2, 9);
        fund(&test, 2 * SOL, &[(unnamed(9), 1)]);
        open(&test.message("/balance", false)).await.unwrap();
        let caption = format!(
            "Solana address <a href=\"https://solscan.io/account/{owner}\">🔎</a>\n\n<code>{owner}</code> (Tap to copy)\n\n\
             SOL: <code>2</code> SOL ($300)\nWSOL: <code>0.5</code> ($75)\nTIMBA: <code>10000</code> ($20)\n\
             USDC: <code>5</code> ($5)\n{}: <code>0.000001</code>",
            short_mint(&unnamed(9).to_base58())
        );
        let sent = &test.tg.calls("sendVideo")[0];
        assert_eq!(sent["caption"], caption);
        assert_eq!((&sent["chat_id"], &sent["video"], &sent["parse_mode"]), (&json!(7), &json!(VIDEO), &json!("HTML")));
        assert_eq!(sent["reply_parameters"], json!({ "message_id": 5 }));
        assert_eq!(sent["reply_markup"], json!(keyboards::wallet(0, 1)));
        assert_eq!(test.tg.methods(), ["sendVideo"]);

        price(&test, &[(TIMBA, 0.003)]);
        for (id, seconds) in [(2, 1), (3, 9)] {
            pass(seconds).await;
            refresh(&press(&test, id, "wallet_refresh")).await.unwrap();
        }
        let captions = captions(&test);
        let [same, caption] = &captions[..] else { panic!("two edits") };
        assert!(same.contains("SOL: <code>2</code> SOL ($300)\n") && same.contains("($20) 0%\n"), "{same}");
        assert!(caption.contains("SOL: <code>2</code> SOL\n"), "no price, no value: {caption}");
        assert!(caption.contains("TIMBA: <code>10000</code> ($30) +50%\nUSDC: <code>5</code>\n"), "{caption}");
        assert_eq!(test.tg.calls("answerCallbackQuery"), vec![json!({ "callback_query_id": "cb1" }); 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn every_page_has_eight_tokens() {
        let test = test_app();
        let tokens: Vec<_> = (1..=17).map(|number| (unnamed(number), u64::from(number))).collect();
        fund(&test, SOL, &tokens);
        let shown = |caption: &str| caption.matches('…').count();
        for (page, count, at) in [(0, 8, 0), (1, 8, 1), (2, 1, 2), (9, 1, 2)] {
            show(&press(&test, page, "wallet_page"), page).await.unwrap();
            assert_eq!(shown(captions(&test).last().unwrap()), count, "page {page}");
            let keyboard = test.tg.calls("editMessageMedia").pop().unwrap()["reply_markup"].clone();
            assert_eq!(keyboard, json!(keyboards::wallet(at, 3)));
        }
        let all = captions(&test).concat();
        for (mint, _) in tokens {
            assert!(all.contains(&short_mint(&mint.to_base58())));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_known_page_opens_at_once_and_updates_itself() {
        let test = test_app();
        usual(&test);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        let reads = || test.chain.rpc.calls_for("getTokenAccountsByOwner").len();
        assert_eq!(reads(), 2);
        // Nothing to read while the page is new.
        pass(4).await;
        show(&press(&test, 2, "main_wallet"), 0).await.unwrap();
        pass(1).await;
        assert_eq!((reads(), captions(&test)[1].contains("Updated")), (2, false));

        // The same balances: the label is young enough to stay.
        pass(5).await;
        show(&press(&test, 3, "main_wallet"), 0).await.unwrap();
        assert!(captions(&test)[2].ends_with("($5)\n\n<i>Updated 10s ago</i>"), "{}", captions(&test)[2]);
        pass(1).await;
        assert_eq!((reads(), test.tg.calls("editMessageCaption").len()), (4, 0));

        // An old label goes away.
        pass(40).await;
        show(&press(&test, 4, "main_wallet"), 0).await.unwrap();
        assert!(captions(&test)[3].ends_with("<i>Updated 41s ago</i>"));
        pass(1).await;
        let edit = &test.tg.calls("editMessageCaption")[0];
        assert!(edit["caption"].as_str().unwrap().ends_with("($5)"));
        assert_eq!((&edit["message_id"], &edit["reply_markup"]), (&json!(5), &json!(keyboards::wallet(0, 1))));

        // New balances replace the page, in a text when the menu has no caption.
        pass(9).await;
        fund(&test, 2 * SOL, &[(TIMBA, 1_000_000)]);
        test.tg.refuse("editMessageCaption", 400, "Bad Request: there is no caption in the message to edit");
        show(&press(&test, 5, "main_wallet"), 0).await.unwrap();
        pass(1).await;
        let edit = &test.tg.calls("editMessageText")[0];
        assert!(edit["text"].as_str().unwrap().contains("TIMBA: <code>10001</code>"));
        assert_eq!(edit["link_preview_options"], json!({ "is_disabled": true }));
        pass(9).await;
        fund(&test, SOL, &[]);
        show(&press(&test, 5, "main_wallet"), 0).await.unwrap();
        pass(1).await;
        let edit = &test.tg.calls("editMessageCaption")[2];
        assert!(edit["caption"].as_str().unwrap().contains("SOL: <code>1</code>"));

        // Another menu took the place of the wallet.
        pass(40).await;
        show(&press(&test, 6, "main_wallet"), 0).await.unwrap();
        press(&test, 7, "wallet_settings");
        pass(1).await;
        assert_eq!((reads(), test.tg.calls("editMessageCaption").len()), (12, 3));
        assert_eq!(test.app.tasks.running(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_page_is_known_for_ten_minutes() {
        let test = test_app();
        usual(&test);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        for (seconds, label) in [(5, "Updated 5s ago"), (590, "Updated 9m")] {
            let reads = || test.chain.rpc.calls_for("getTokenAccountsByOwner").len();
            let before = reads();
            tokio::time::advance(Duration::from_secs(seconds)).await;
            show(&press(&test, 2, "main_wallet"), 0).await.unwrap();
            assert!(captions(&test).pop().unwrap().contains(label), "{:?}", captions(&test));
            assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
            assert_eq!(reads(), before + 2, "it is read again");
        }
        pass(600).await;
        show(&press(&test, 3, "main_wallet"), 0).await.unwrap();
        assert!(!captions(&test).pop().unwrap().contains("Updated"));
    }

    #[tokio::test(start_paused = true)]
    async fn wrapped_sol_and_the_default_token_come_first() {
        let test = test_app();
        let bonk = LISTED.iter().find(|listed| listed.ticker == "BONK").unwrap();
        fund(&test, SOL, &[(bonk.mint, 1), (USDC_MINT, 1), (TIMBA, 1), (WRAPPED_SOL_MINT, 1)]);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        let caption = &captions(&test)[0];
        let names: Vec<&str> =
            caption.lines().filter_map(|line| line.split_once(": <code>")).map(|(name, _)| name).collect();
        assert_eq!(names, ["SOL", "WSOL", "TIMBA", "BONK", "USDC"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_menu_uses_every_character_of_a_caption() {
        let test = test_app();
        for age in [0, 60] {
            let read_at = Instant::now();
            pass(age).await;
            // Each menu has one digit more than the one before.
            let mut longest = 0;
            for digits in 0..95 {
                let token = |number: u8| {
                    let zeros = usize::saturating_sub(digits, 19 * usize::from(number)).min(19);
                    let amount = 10_u64.pow(zeros.try_into().unwrap());
                    HeldToken {
                        mint: unnamed(number + 1),
                        ticker: "&".repeat(10),
                        amount,
                        spendable: amount,
                        decimals: 0,
                    }
                };
                let tokens = (0..20).map(token).collect();
                let page = Page { lamports: SOL, tokens, number: 0, count: 1, version: 0, read_at };
                let length = render(&test.app, &owner(&test), &page).await.text.encode_utf16().count();
                assert!(length <= MAX_CAPTION, "{length}");
                longest = longest.max(length);
            }
            assert_eq!(longest, MAX_CAPTION);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_update_leaves_the_menu() {
        let test = test_app();
        usual(&test);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        for description in ["Bad Request: message is not modified", "Bad Request: message to edit not found"] {
            pass(60).await;
            test.tg.refuse("editMessageCaption", 400, description);
            show(&press(&test, 2, "main_wallet"), 0).await.unwrap();
        }
        pass(60).await;
        test.tg.limit("editMessageCaption", 120);
        show(&press(&test, 2, "main_wallet"), 0).await.unwrap();
        pass(60).await;
        assert_eq!(test.tg.calls("editMessageCaption").len(), 3);
        assert!(test.tg.calls("editMessageText").is_empty(), "the menu has a caption");
        test.chain.rpc.push("getTokenAccountsByOwner", Err(RpcError::json_rpc(-32000, "down")));
        show(&press(&test, 3, "main_wallet"), 0).await.unwrap();
        pass(60).await;
        for id in 4..12 {
            show(&press(&test, id, "main_wallet"), 0).await.unwrap();
        }
        pass(1).await;
        assert!(test.tg.calls("sendMessage").is_empty() && test.tg.calls("sendVideo").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_page_from_before_a_payment_is_not_shown() {
        let test = test_app();
        usual(&test);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        test.app.wallet.forget(&owner(&test));
        test.chain.fund(&owner(&test), SOL);
        show(&press(&test, 2, "main_wallet"), 0).await.unwrap();
        assert!(captions(&test)[1].contains("SOL: <code>1</code>"));
        // A payment while the page is read.
        test.app.wallet.forget(&owner(&test));
        test.chain.rpc.delay(OWN_RPC, Duration::from_secs(1));
        let (ctx, wallet) = (press(&test, 3, "main_wallet"), test.app.wallet.clone());
        let pay = async {
            pass(1).await;
            wallet.forget(&owner(&test));
        };
        let (shown, ()) = tokio::join!(show(&ctx, 0), pay);
        shown.unwrap();
        assert!(test.app.states.wallet.pages.stale(&(7, 0)).is_some_and(|page| page.version == 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_that_cannot_be_read_says_why() {
        let test = test_app_with(|config| config.limits.wallet_calls = 2);
        usual(&test);
        let owner = owner(&test);
        test.chain.rpc.on(|_, method, _| {
            (method == "getTokenAccountsByOwner").then(|| Err(RpcError::json_rpc(-32000, "https://rpc?key=secret")))
        });
        for _ in 0..2 {
            refresh(&press(&test, 1, "wallet_refresh")).await.unwrap();
            assert_eq!(captions(&test).pop().unwrap(), GENERIC_ERROR);
        }
        refresh(&press(&test, 1, "wallet_refresh")).await.unwrap();
        let wait = "⏳ <i>Too many refreshes</i>\n<i>Try again in 29s.</i>";
        assert_eq!(captions(&test)[2], format!("💳 <b>Wallet</b>\n\n<code>{owner}</code>\n\n{wait}"));
        assert_eq!(test.tg.calls("editMessageMedia")[2]["reply_markup"], json!(keyboards::wallet(0, 1)));
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_sol_balance_stands_in_for_a_failed_read() {
        let test = test_app();
        usual(&test);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        test.chain.rpc.on(|_, method, _| (method == "getBalance").then(|| Err(RpcError::json_rpc(-32000, "down"))));
        pass(700).await;
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        assert!(captions(&test)[1].contains("SOL: <code>2</code> SOL ($300)\nTIMBA"));
        test.app.wallet.forget(&owner(&test));
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        assert!(captions(&test)[2] == GENERIC_ERROR);
    }

    #[tokio::test(start_paused = true)]
    async fn a_group_sends_the_menu_to_the_private_chat() {
        let test = test_app();
        usual(&test);
        open(&test.message("/balance", true)).await.unwrap();
        let sent = &test.tg.calls("sendVideo")[0];
        assert_eq!((&sent["chat_id"], sent.get("reply_parameters")), (&json!(7), None));
        let copy = &test.tg.calls("sendMessage")[0];
        let expected = format!(
            "{}\n\n<i>The full wallet menu is in our private chat.</i>",
            sent["caption"].as_str().unwrap().replace(" 0%", "")
        );
        assert_eq!((&copy["chat_id"], &copy["text"]), (&json!(-100), &json!(expected)));
        assert_eq!(copy["ephemeral_message_parameters"], json!({ "receiver_user_id": 7 }));
        assert_eq!((copy.get("reply_markup"), &copy["parse_mode"]), (None, &json!("HTML")));
        for description in ["Bad Request: BOT_NOT_ADMIN", "Bad Request: other"] {
            test.tg.refuse("sendMessage", 400, description);
            open(&test.message("/balance", true)).await.unwrap();
        }
        assert_eq!((test.tg.calls("sendVideo").len(), test.tg.calls("sendMessage").len()), (3, 3));
    }

    #[tokio::test(start_paused = true)]
    async fn only_unexpected_refusals_of_a_menu_are_logged() {
        let test = "handlers::wallet::menu::tests::only_unexpected_refusals_of_a_menu_are_logged";
        let Some(log) = child_log(test, tempfile::tempdir().unwrap().path(), &[]) else {
            let test = test_app();
            usual(&test);
            for description in ["Bad Request: BOT_NOT_ADMIN", "Bad Request: other copy"] {
                test.tg.refuse("sendMessage", 400, description);
                open(&test.message("/balance", true)).await.unwrap();
            }
            let at = MessageRef { chat_id: 7, message_id: 1 };
            for (code, description) in [
                (400, "Bad Request: message is not modified"),
                (429, "Too Many Requests"),
                (400, "Bad Request: other edit"),
            ] {
                test.tg.refuse("editMessageCaption", code, description);
                replace(&test.app.tg, at, "menu".into()).await;
            }
            assert_eq!(test.tg.calls("editMessageCaption").len(), 3);
            return;
        };
        assert_eq!(log.matches("Could not show the balances in the group").count(), 1, "{log}");
        assert_eq!(log.matches("Could not refresh a wallet menu").count(), 1, "{log}");
        assert!(log.contains("other copy") && log.contains("other edit"), "{log}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_private_chat_is_explained_in_the_group() {
        let test = test_app();
        usual(&test);
        let closed = "Forbidden: bot can't initiate conversation with a user";
        let start = "❌ <b>I can’t DM you yet</b>\n\nStart a private chat with the bot so I can share your balances.\n";
        for tap in [
            "Open a private chat with the bot, tap <b>Start</b>",
            "Tap <a href=\"https://t.me/timba_bot\">@timba_bot</a> and press <b>Start</b>",
        ] {
            test.tg.refuse("sendVideo", 403, closed);
            open(&test.message("/balance", true)).await.unwrap();
            let sent = test.tg.calls("sendMessage").pop().unwrap();
            assert_eq!(sent["text"], format!("{start}{tap}, then run /balance again."));
            assert_eq!(
                (&sent["chat_id"], &sent["ephemeral_message_parameters"]["receiver_user_id"]),
                (&json!(-100), &json!(7))
            );
            test.app.tg.identify().await.unwrap();
        }
        test.tg.refuse("sendVideo", 403, closed);
        test.tg.refuse("sendMessage", 429, "Too Many Requests");
        open(&test.message("/balance", true)).await.unwrap();
        test.tg.refuse("sendVideo", 403, "Forbidden: bot was blocked by the user");
        open(&test.message("/balance", false)).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage").len(), 3, "nobody reads a private chat that is closed");
    }

    #[tokio::test(start_paused = true)]
    async fn the_menu_arrives_without_its_video() {
        let test = test_app();
        usual(&test);
        let bad = "Bad Request: wrong file identifier/HTTP URL specified";
        test.tg.refuse("sendVideo", 400, bad);
        open(&test.message("/balance", false)).await.unwrap();
        test.tg.refuse("sendVideo", 400, bad);
        open(&test.message("/balance", true)).await.unwrap();
        test.tg.refuse("editMessageMedia", 400, bad);
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        let texts = test.tg.calls("sendMessage");
        assert_eq!(texts.iter().map(|text| text["chat_id"].as_i64().unwrap()).collect::<Vec<_>>(), [7, 7, -100]);
        assert_eq!(test.tg.calls("editMessageText").len(), 1);
        // The menu is there already, or cannot change any more.
        test.tg.refuse("editMessageMedia", 400, "Bad Request: message is not modified");
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        assert_eq!(test.tg.calls("sendVideo").len(), 2);
        test.tg.refuse("editMessageMedia", 400, "Bad Request: message can't be edited");
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        let sent = &test.tg.calls("sendVideo")[2];
        assert_eq!((&sent["chat_id"], sent.get("reply_parameters")), (&json!(7), None));
        // Someone else wrote the message of this button.
        let foreign = test.press("main_wallet", false);
        show(&foreign, 0).await.unwrap();
        assert_eq!((test.tg.calls("editMessageMedia").len(), test.tg.calls("sendVideo").len()), (3, 4));
        test.tg.refuse("sendVideo", 400, "Bad Request: chat not found");
        assert_eq!(written_text(&show(&foreign, 0).await.unwrap_err()), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_menu_leaves_out_its_last_tokens() {
        let test = test_app();
        let names: Vec<Value> = (1..=8)
            .map(|number| json!({ "id": unnamed(number).to_base58(), "name": "x", "symbol": "&&&&&&&&&&", "decimals": 6 }))
            .collect();
        let tokens: Vec<_> = (1..=8).map(|number| (unnamed(number), u64::MAX / 9)).collect();
        fund(&test, SOL, &tokens);
        price(&test, &tokens.iter().map(|(mint, _)| (*mint, 1e9)).collect::<Vec<_>>());
        test.http.json("/tokens/v2/search", 200, json!(names));
        pass(10).await;
        show(&press(&test, 1, "main_wallet"), 0).await.unwrap();
        pass(60).await;
        show(&press(&test, 2, "main_wallet"), 0).await.unwrap();
        let [new, old] = &captions(&test)[..] else { panic!("two menus") };
        for caption in [new, old] {
            let (length, line) =
                (caption.encode_utf16().count(), caption.lines().nth(5).unwrap().encode_utf16().count());
            assert!(length <= MAX_CAPTION && length + 1 + line > MAX_CAPTION, "{caption}");
        }
        assert!(old.ends_with(" 0%\n\n<i>Updated 1m ago</i>"));
    }
}
