//! The wallet: balances, transfers, tips and the private key.

pub mod approvals;
pub mod balances;
pub mod convert;
pub mod picker;
pub mod receipt;

pub use key::delete_shown_keys;
pub use pay::{follow_payments, FOLLOWED};

mod command;
mod key;
mod marks;
mod menu;
mod pay;
mod positions;
mod referral;
mod send;
mod tip;
mod withdraw;

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use frankenstein::types::Message;
use timba_protocol::Address;

use super::swaps;
use crate::app::App;
use crate::cache::Cache;
use crate::keyboards;
use crate::limits::RateLimiter;
use crate::prices::Quote;
use crate::prompts::{Filling, Prompt, PromptKind};
use crate::router::buttons::Button;
use crate::telegram::{Ctx, MessageRef, Outgoing};

/// The most wallet pages and pressed menus to remember.
const KEPT: usize = 5_000;

pub struct State {
    /// How often each user made the bot read a wallet. The settings give its window.
    reads: OnceLock<RateLimiter<u64>>,
    /// The last pages by user and number.
    pages: Cache<(u64, u32), menu::Page>,
    /// The update of the last press on each menu.
    presses: Cache<MessageRef, u32>,
    running: pay::Running,
    /// The payments whose end is in the chat, although the database does not know that yet. They are
    /// not made again.
    told: Cache<String, ()>,
    approvals: approvals::Approvals,
    /// The prices behind the last positions menu of each user.
    position_prices: Cache<u64, HashMap<Address, Quote>>,
    exports: key::Exports,
}

impl Default for State {
    fn default() -> Self {
        Self {
            reads: OnceLock::new(),
            pages: Cache::new(KEPT),
            presses: Cache::new(KEPT),
            running: pay::Running::default(),
            told: Cache::new(KEPT),
            approvals: approvals::Approvals::default(),
            position_prices: Cache::new(KEPT),
            exports: key::Exports::default(),
        }
    }
}

impl State {
    /// Forgets the presses on a menu. From now on, [`Self::is_menu_used`] is about what it shows
    /// next.
    pub(super) fn watch_menu(&self, at: &MessageRef) {
        self.presses.remove(at);
    }

    /// Whether someone pressed a button of a menu, so that it can show something else now.
    pub(super) fn is_menu_used(&self, at: &MessageRef) -> bool {
        self.presses.get(at).is_some()
    }

    /// Counts a read of the wallet of a user. The error is the seconds to wait for the next one.
    fn count_read(&self, app: &App, user: u64) -> Result<(), u64> {
        let limits = &app.config.limits;
        let reads = self.reads.get_or_init(|| RateLimiter::new(limits.wallet_window));
        reads.call(user, limits.wallet_calls).map_err(|wait| wait.as_millis().div_ceil(1_000).max(1) as u64)
    }
}

/// `/balance`, `/wallet` and `/start`, which opens a swap when it has the payload of a buy alert.
pub async fn open(ctx: &Ctx) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    if let Some(mint) = alert_payload(ctx) {
        return swaps::open_from_alert(ctx, mint).await;
    }
    ctx.app.wallet.forget(&ctx.app.wallet.address(user)?);
    menu::show(ctx, 0).await
}

/// The mint in `/start ba_<mint>`, from the button of a buy alert in a group.
fn alert_payload(ctx: &Ctx) -> Option<&str> {
    let words = ctx.words();
    let command = words.first().filter(|_| ctx.is_private())?.split('@').next()?;
    let mint = words.get(1).filter(|_| command.eq_ignore_ascii_case("/start"))?.strip_prefix("ba_")?;
    Address::parse(mint).is_ok().then_some(mint)
}

/// `/withdraw`
pub async fn withdraw(ctx: &Ctx) -> anyhow::Result<()> {
    withdraw::command(ctx).await
}

/// `/tip`
pub async fn tip(ctx: &Ctx, message: &Message) -> anyhow::Result<()> {
    tip::command(ctx, message).await
}

/// Shows one page of the wallet in place of the pressed menu.
pub async fn show(ctx: &Ctx, page: u32) -> anyhow::Result<()> {
    ctx.with_grace("", menu::show(ctx, page)).await
}

/// Shows the wallet with balances read again.
pub async fn refresh(ctx: &Ctx) -> anyhow::Result<()> {
    let work = async {
        ctx.app.wallet.forget(&ctx.app.wallet.address(ctx.require_user()?)?);
        menu::show(ctx, 0).await
    };
    ctx.with_grace("", work).await
}

pub async fn show_settings(ctx: &Ctx) -> anyhow::Result<()> {
    ctx.app.states.wallet.approvals.cancel_conversions(ctx);
    let menu = Outgoing::html("⚙️ Settings\n\nChoose an option:").keyboard(keyboards::wallet_settings());
    ctx.show(menu).await?;
    ctx.answer("⚙️ Settings").await;
    Ok(())
}

pub async fn show_positions(ctx: &Ctx, page: u32, refresh: bool) -> anyhow::Result<()> {
    ctx.with_grace("", positions::show(ctx, page, refresh)).await
}

pub async fn show_send_menu(ctx: &Ctx) -> anyhow::Result<()> {
    send::show_tokens(ctx).await
}

pub async fn show_wrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    convert::show_wrap_menu(ctx).await
}

pub async fn show_unwrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    convert::show_unwrap_menu(ctx).await
}

pub async fn ask_wrap_amount(ctx: &Ctx) -> anyhow::Result<()> {
    convert::ask_amount(ctx).await
}

/// A preset amount to wrap, from `wrap_amount_<amount>`.
pub async fn choose_wrap_amount(ctx: &Ctx, amount: &str) -> anyhow::Result<()> {
    convert::choose_amount(ctx, amount).await
}

/// The ID is empty on buttons from before unwraps had one.
pub async fn confirm_unwrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    convert::confirm_unwrap(ctx, id).await
}

pub async fn confirm_wrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    convert::confirm_wrap(ctx, id).await
}

pub async fn choose_send_token(ctx: &Ctx, token: &str) -> anyhow::Result<()> {
    send::choose_token(ctx, token).await
}

pub async fn choose_send_amount(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    send::choose_amount(ctx, choice).await
}

pub async fn confirm_send(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    send::confirm(ctx, id).await
}

pub async fn cancel_send(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    send::cancel(ctx, id).await
}

/// Whether the payment that this press or command asks for exists. Its own message says what became
/// of it.
pub fn has_payment(ctx: &Ctx, button: Option<Button<'_>>) -> bool {
    match button {
        Some(Button::ConfirmSend(id) | Button::ConfirmWrap(id) | Button::ConfirmUnwrap(id)) => {
            matches!(approvals::has_payment(&ctx.app, id), Ok(true))
        }
        Some(_) => false,
        None => matches!(pay::command_action(ctx), Ok(None)),
    }
}

/// Asks before the private key is shown.
pub async fn warn_about_key(ctx: &Ctx) -> anyhow::Result<()> {
    key::warn(ctx).await
}

/// Shows the private key for a minute, after [`warn_about_key`].
pub async fn show_key(ctx: &Ctx) -> anyhow::Result<()> {
    key::show(ctx).await
}

/// A reply to a prompt for an amount or an address. The prompt closes after `Ok`.
pub async fn fill_prompt(ctx: &Ctx, prompt: &Prompt, filling: &Filling, text: &str) -> anyhow::Result<()> {
    let ctx = &ctx.while_wanted(filling.current_check());
    match &prompt.kind {
        PromptKind::WrapAmount => convert::use_amount(ctx, prompt, text).await,
        kind => send::use_reply(ctx, prompt.at, kind, text).await,
    }
}

/// Someone pressed a button of this message. Balances that are still on their way to it no longer
/// replace what it shows.
pub fn menu_used(ctx: &Ctx, at: MessageRef) {
    ctx.app.states.wallet.presses.put(at, ctx.update.update_id, Duration::MAX);
}

/// `initialize-referral-token-accounts`: creates the accounts that receive the fees of swaps.
pub async fn open_referral_accounts(app: &Arc<App>, mints: &[String]) -> anyhow::Result<()> {
    referral::open(app, mints).await
}

#[cfg(test)]
pub(in crate::handlers) mod testing {
    use serde_json::{json, Map};
    use timba_protocol::address::TOKEN_PROGRAM_ID;
    use timba_protocol::Address;
    use timba_runtime::solana::token::TokenProgram;

    use crate::keyboards::buttons;
    use crate::router;
    use crate::testing::{message, TestApp};
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::{frozen, mint_data, token_data};

    pub const SOL: u64 = 1_000_000_000;
    pub const TIMBA: Address = Address::from_static("F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump");

    /// The wallet of user 7.
    pub fn owner(test: &TestApp) -> Address {
        test.app.wallet.address(7).unwrap()
    }

    /// Gives user 7 these lamports and tokens, with 6 decimals each.
    pub fn fund(test: &TestApp, lamports: u64, tokens: &[(Address, u64)]) {
        let owner = owner(test);
        test.chain.fund(&owner, lamports);
        for (mint, amount) in tokens {
            test.chain.hold(&owner, &TOKEN_PROGRAM_ID, mint, *amount, 6);
            test.chain.set_account(mint, &TOKEN_PROGRAM_ID, 1, &mint_data(6));
            let account = TokenProgram::Token.account_of(&owner, mint);
            test.chain.set_account(&account, &TOKEN_PROGRAM_ID, 2_039_280, &token_data(mint, &owner, *amount, None));
        }
    }

    /// Gives user 7 more of a token, in an account that no payment uses.
    pub fn fund_apart(test: &TestApp, mint: Address, amount: u64) {
        test.chain.hold_in(&unnamed(99), "initialized", &owner(test), &TOKEN_PROGRAM_ID, &mint, (amount, 6));
    }

    /// Gives user 7 a token that its issuer froze.
    pub fn fund_frozen(test: &TestApp, mint: Address, amount: u64) {
        let owner = owner(test);
        let account = TokenProgram::Token.account_of(&owner, &mint);
        let data = frozen(token_data(&mint, &owner, amount, None));
        test.chain.hold_in(&account, "frozen", &owner, &TOKEN_PROGRAM_ID, &mint, (amount, 6));
        test.chain.set_account(&mint, &TOKEN_PROGRAM_ID, 1, &mint_data(6));
        test.chain.set_account(&account, &TOKEN_PROGRAM_ID, 2_039_280, &data);
    }

    /// Gives user 7 some of a Token-2022 token with 6 decimals and this extension.
    pub fn fund_extended(test: &TestApp, mint: Address, amount: u64, extension: u16, value: &[u8]) {
        let (owner, program) = (owner(test), TokenProgram::Token2022.id());
        let mut data = mint_data(6);
        // Every account with extensions has them after the length of a token account.
        data.resize(165, 0);
        let length = u16::try_from(value.len()).unwrap();
        data.extend([&[1][..], &extension.to_le_bytes(), &length.to_le_bytes(), value].concat());
        test.chain.set_account(&mint, &program, 1, &data);
        test.chain.hold(&owner, &program, &mint, amount, 6);
        let account = token_data(&mint, &owner, amount, None);
        test.chain.set_account(&TokenProgram::Token2022.account_of(&owner, &mint), &program, 1, &account);
    }

    /// Jupiter gives these prices.
    pub fn price(test: &TestApp, prices: &[(Address, f64)]) {
        let prices: Map<_, _> =
            prices.iter().map(|(mint, usd)| (mint.to_base58(), json!({ "usdPrice": usd }))).collect();
        test.http.json("/price/v3", 200, prices.into());
    }

    /// Presses a button of user 7 under message 5, and returns the toast.
    pub async fn press(test: &TestApp, data: &str) -> String {
        router::route(&test.press(data, false)).await;
        let answers = test.tg.calls("answerCallbackQuery");
        answers.last().and_then(|answer| answer["text"].as_str()).unwrap_or_default().into()
    }

    /// Sends a message of user 7 that answers message 5.
    pub async fn reply(test: &TestApp, text: &str) {
        let mut reply = message(6, text, false);
        reply["reply_to_message"] = message(5, "a prompt", false);
        router::route(&test.ctx(json!({ "update_id": 1, "message": reply }))).await;
    }

    /// What message 5 shows, and its buttons.
    pub fn card(test: &TestApp) -> (String, Vec<Vec<(String, String)>>) {
        let shows = |method: &str| matches!(method, "editMessageText" | "editMessageCaption");
        let method = test.tg.methods().into_iter().rfind(|method| shows(method)).unwrap();
        let card = test.tg.calls(&method).pop().unwrap();
        assert_eq!((&card["message_id"], &card["parse_mode"]), (&json!(5), &json!("HTML")));
        let text = card["text"].as_str().or(card["caption"].as_str()).unwrap().into();
        (text, buttons(&serde_json::from_value(card["reply_markup"].clone()).unwrap()))
    }

    /// The data of a button of the card in message 5.
    pub fn data_of(test: &TestApp, label: &str) -> String {
        let (_, rows) = card(test);
        rows.concat().into_iter().find(|(text, _)| text == label).unwrap().1
    }

    /// The last message that the bot sent.
    pub fn said(test: &TestApp) -> String {
        test.tg.calls("sendMessage").pop().unwrap()["text"].as_str().unwrap().into()
    }

    /// Different mints without a name.
    pub fn unnamed(number: u8) -> Address {
        Address([number; 32])
    }

    /// A wallet with 2 SOL at $150, 5 USDC and 10,000 TIMBA.
    pub fn usual(test: &TestApp) {
        fund(test, 2 * SOL, &[(USDC_MINT, 5_000_000), (TIMBA, 10_000_000_000)]);
        price(test, &[(timba_protocol::address::WRAPPED_SOL_MINT, 150.0), (USDC_MINT, 1.0), (TIMBA, 0.002)]);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::testing::{usual, TIMBA};
    use super::*;
    use crate::testing::test_app;

    #[tokio::test(start_paused = true)]
    async fn a_start_from_a_buy_alert_opens_the_swap() {
        let test = test_app();
        usual(&test);
        let payload = |text: &str, group: bool| alert_payload(&test.message(text, group)).map(String::from);
        for text in ["/start ba_{}", "/START@timba_bot ba_{} more"] {
            assert_eq!(payload(&text.replace("{}", &TIMBA.to_base58()), false), Some(TIMBA.to_base58()));
        }
        let start = format!("/start ba_{TIMBA}");
        for text in
            ["/start", "/start hello", "/start ba_x", &start.replace("start", "wallet"), &start.replace("ba_", "")]
        {
            assert_eq!(payload(text, false), None, "{text}");
        }
        assert_eq!(payload(&start, true), None);
        let _ = open(&test.message(&start, false)).await;
        assert!(test.tg.calls("sendVideo").is_empty(), "the wallet stays closed");
        open(&test.message("/start ref", false)).await.unwrap();
        assert_eq!(test.tg.calls("sendVideo").len(), 1);
    }

    #[tokio::test]
    async fn the_settings_menu_replaces_the_wallet() {
        let test = test_app();
        show_settings(&test.press("wallet_settings", false)).await.unwrap();
        let menu = &test.tg.calls("editMessageText")[0];
        assert_eq!(menu["text"], "⚙️ Settings\n\nChoose an option:");
        assert_eq!(menu["reply_markup"], json!(keyboards::wallet_settings()));
        assert_eq!(test.tg.calls("answerCallbackQuery")[0]["text"], "⚙️ Settings");
    }
}
