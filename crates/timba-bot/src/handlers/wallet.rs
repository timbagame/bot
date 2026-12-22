//! The wallet: balances, transfers, tips and the private key.

pub mod balances;
pub mod picker;
pub mod receipt;

pub use pay::follow_payments;

mod command;
mod marks;
mod menu;
mod pay;
mod send;
mod tip;
mod withdraw;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use timba_protocol::Address;

use super::{not_ported, not_running, swaps};
use crate::app::App;
use crate::cache::Cache;
use crate::keyboards;
use crate::limits::RateLimiter;
use crate::prompts::{Filling, Prompt};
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
}

impl Default for State {
    fn default() -> Self {
        Self {
            reads: OnceLock::new(),
            pages: Cache::new(KEPT),
            presses: Cache::new(KEPT),
            running: pay::Running::default(),
        }
    }
}

impl State {
    /// Counts a read of the wallet of a user. The error is the seconds to wait for the next one.
    fn count_read(&self, app: &App, user: u64) -> Result<(), u64> {
        let limits = &app.config.limits;
        let reads = self.reads.get_or_init(|| RateLimiter::new(limits.wallet_window));
        reads.call(user, limits.wallet_calls).map_err(|wait| wait.as_millis().div_ceil(1_000).max(1) as u64)
    }
}

/// Connects to Solana before anything else starts: the program, the approved tokens, the oracle
/// and its token policy. The bot does not start after an error.
pub async fn start(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    not_running("wallet::start")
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
pub async fn tip(ctx: &Ctx) -> anyhow::Result<()> {
    tip::command(ctx).await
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
    let menu = Outgoing::text("⚙️ Settings\n\nChoose an option:").keyboard(keyboards::wallet_settings());
    ctx.show(menu).await?;
    ctx.answer("⚙️ Settings").await;
    Ok(())
}

pub async fn show_positions(ctx: &Ctx, page: u32, refresh: bool) -> anyhow::Result<()> {
    let _ = (ctx, page, refresh);
    not_ported("wallet::show_positions")
}

pub async fn show_send_menu(ctx: &Ctx) -> anyhow::Result<()> {
    send::show_tokens(ctx).await
}

pub async fn show_wrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_wrap_menu")
}

pub async fn show_unwrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_unwrap_menu")
}

pub async fn ask_wrap_amount(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::ask_wrap_amount")
}

/// A preset amount to wrap, from `wrap_amount_<amount>`.
pub async fn choose_wrap_amount(ctx: &Ctx, amount: &str) -> anyhow::Result<()> {
    let _ = (ctx, amount);
    not_ported("wallet::choose_wrap_amount")
}

/// The ID is empty on buttons from before unwraps had one.
pub async fn confirm_unwrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::confirm_unwrap")
}

pub async fn confirm_wrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::confirm_wrap")
}

pub async fn choose_send_token(ctx: &Ctx, token: &str) -> anyhow::Result<()> {
    let _ = (ctx, token);
    not_ported("wallet::choose_send_token")
}

pub async fn choose_send_amount(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    let _ = (ctx, choice);
    not_ported("wallet::choose_send_amount")
}

pub async fn confirm_send(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::confirm_send")
}

pub async fn cancel_send(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::cancel_send")
}

/// Asks before the private key is shown.
pub async fn warn_about_key(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::warn_about_key")
}

pub async fn show_key(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_key")
}

/// A reply to a prompt for an amount or an address. The prompt closes after `Ok`.
pub async fn fill_prompt(ctx: &Ctx, prompt: &Prompt, filling: &Filling, text: &str) -> anyhow::Result<()> {
    let _ = (ctx, prompt, filling, text);
    not_ported("wallet::fill_prompt")
}

/// Someone pressed a button of this message. Balances that are still on their way to it no longer
/// replace what it shows.
pub fn menu_used(ctx: &Ctx, at: MessageRef) {
    ctx.app.states.wallet.presses.put(at, ctx.update.update_id, Duration::MAX);
}

/// `initialize-referral-token-accounts`
pub async fn open_referral_accounts(app: &Arc<App>, mints: &[String]) -> anyhow::Result<()> {
    let _ = (app, mints);
    not_ported("wallet::open_referral_accounts")
}

#[cfg(test)]
mod testing {
    use serde_json::{json, Map};
    use timba_protocol::address::TOKEN_PROGRAM_ID;
    use timba_protocol::Address;
    use timba_runtime::solana::token::TokenProgram;

    use crate::testing::TestApp;
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::{mint_data, token_data};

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
