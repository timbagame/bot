//! The menus of a swap: what to pay with, what to get, how much, and the price.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_runtime::{info, time, warn};

use super::problem::SwapError;
use super::quote::Ask;
use super::side::{self, Side, OFFERED};
use super::texts;
use crate::app::App;
use crate::error::PromptRefused;
use crate::format::{amount, copyable, escape_html, name_html};
use crate::handlers::wallet::{balances, picker};
use crate::keyboards::{cancel, Keyboard};
use crate::prompts::{Prompt, PromptKind};
use crate::telegram::timed::INPUT_TIME_HINT;
use crate::telegram::{Ctx, Outgoing, Place};
use crate::tokens::registry::USDC_MINT;
use crate::tokens::Token;

const EXPIRED: &str = "⌛ This selection expired. Open the swap menu again.";
const PENDING: &str = "⏳ Getting a quote…";
/// In place of a token or an amount: the user wants to write it.
const OTHER: &str = "OTHER";
const CUSTOM: &str = "CUSTOM";

/// The menu that this press replaces no longer asks for a reply.
fn close_prompt(ctx: &Ctx) {
    if let Some(at) = ctx.at() {
        ctx.app.prompts.close(at);
    }
}

/// What to pay with: the tokens of the wallet.
pub async fn show_sources(ctx: &Ctx) -> anyhow::Result<()> {
    let app = &ctx.app;
    let balances = balances::load(app, ctx.require_user()?).await?;
    let sol = (balances.lamports > 0).then_some("swap_from_SOL");
    let mut keyboard = picker::token_buttons(&balances, sol, |held| {
        let token = Token { mint: held.mint, ticker: held.ticker.clone(), decimals: held.decimals, native: false };
        format!("swap_from_{}", app.states.swaps.pick(token).id)
    });
    if sol.is_none() && balances.tokens.is_empty() {
        keyboard = keyboard.text("❌ No tokens available to swap", "noop");
    }
    let owner = copyable(&balances.owner.to_base58());
    let text = format!("💱 <b>Swap Tokens</b>\n\n<b>From Wallet:</b> {owner}\n\n<b>Select token to swap FROM:</b>");
    close_prompt(ctx);
    ctx.show(Outgoing::html(text).keyboard(keyboard.row().text("← Back to Wallet", "main_wallet").build())).await?;
    ctx.answer("💱 Select token to swap from").await;
    Ok(())
}

/// What to get for the token that the user picked.
pub async fn show_targets(ctx: &Ctx, from: &str) -> anyhow::Result<()> {
    let app = &ctx.app;
    let Some(from) = side::read(app, from).await else {
        ctx.answer(EXPIRED).await;
        return Ok(());
    };
    let owner = copyable(&app.wallet.address(ctx.require_user()?)?.to_base58());
    let mut keyboard = Keyboard::new();
    for id in OFFERED {
        if let Some(to) = side::read(app, id).await.filter(|to| !to.is_same(&from)) {
            keyboard = keyboard.text(id, format!("swap_to_{}_{}", from.id, to.id)).row();
        }
    }
    let keyboard = keyboard.text("🔍 Other Token", format!("swap_to_{}_{OTHER}", from.id)).row();
    let name = escape_html(&from.name());
    let text = format!("💱 <b>Swap {name}</b>\n\n<b>From:</b> {owner}\n\n<b>Select token to swap TO:</b>");
    close_prompt(ctx);
    ctx.show(Outgoing::html(text).keyboard(keyboard.text("← Back to Swap", "cmd_swap").build())).await?;
    ctx.answer("Select token to receive").await;
    Ok(())
}

/// The amounts for two tokens, or the question for another token.
pub async fn choose_target(ctx: &Ctx, from: &str, to: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let app = &ctx.app;
    if from.is_empty() || to.is_empty() {
        ctx.answer("❌ Invalid swap pair").await;
        return Ok(());
    }
    let Some(from) = side::read(app, from).await else {
        ctx.answer(EXPIRED).await;
        return Ok(());
    };
    if to == OTHER {
        return ask_for_token(ctx, user, from).await;
    }
    let Some(to) = side::read(app, to).await else {
        ctx.answer(EXPIRED).await;
        return Ok(());
    };
    let menu = amounts(app, user, &from, &to).await?;
    close_prompt(ctx);
    ctx.show(menu).await?;
    ctx.answer(&format!("{} → {}", from.name(), to.name())).await;
    Ok(())
}

/// The menu with parts of the balance.
pub async fn amounts(app: &App, user: u64, from: &Side, to: &Side) -> anyhow::Result<Outgoing> {
    let balances = balances::load(app, user).await?;
    let balance = match from.token.native {
        true => balances.lamports,
        false => balances.token(&from.token.mint).map_or(0, |held| held.spendable),
    };
    let choice = |amount: &str| format!("swap_amount_{}_{}_{amount}", from.id, to.id);
    let keyboard = if balance > 0 {
        let quarters = Keyboard::new().text("25%", choice("25%")).text("50%", choice("50%")).row();
        let quarters = quarters.text("75%", choice("75%")).text("MAX", choice("MAX")).row();
        quarters.text("✏️ Custom Amount", choice(CUSTOM))
    } else {
        Keyboard::new().text("❌ Insufficient balance", "noop")
    };
    let text = format!(
        "💱 <b>Swap Amount</b>\n\n<b>From:</b> {} ({})\n<b>To:</b> {}\n\n<b>Select amount to swap:</b>",
        escape_html(&from.name()),
        amount(balance, from.token.decimals),
        escape_html(&to.name())
    );
    let keyboard = keyboard.row().text("← Back", format!("swap_from_{}", from.id)).build();
    Ok(Outgoing::html(text).keyboard(keyboard))
}

/// Shows a question in place of the pressed menu, and waits for the reply.
async fn ask(ctx: &Ctx, owner: u64, question: Outgoing, kind: PromptKind) -> anyhow::Result<()> {
    let shown = ctx.show(question).await?;
    ctx.app.prompts.open(Prompt { at: shown.at, owner, kind });
    Ok(())
}

async fn ask_for_token(ctx: &Ctx, user: u64, from: Side) -> anyhow::Result<()> {
    let text = format!(
        "🔍 <b>Custom Token</b>\n\nSwapping FROM: <b>{}</b>\n\nReply to this message with the token mint address or symbol.\n\n<b>Examples:</b>\n• <code>{USDC_MINT}</code> (USDC)\n• <code>BONK</code>\n\n{INPUT_TIME_HINT}",
        escape_html(&from.name())
    );
    ask(ctx, user, Outgoing::html(text).keyboard(cancel("cmd_swap")), PromptKind::SwapToken { from }).await?;
    ctx.answer("Send token mint or symbol").await;
    Ok(())
}

async fn ask_for_amount(ctx: &Ctx, user: u64, from: Side, to: Side) -> anyhow::Result<()> {
    let (paid, got) = (escape_html(&from.name()), escape_html(&to.name()));
    let text = format!(
        "✏️ <b>Custom Amount</b>\n\n<b>Swap:</b> {paid} → {got}\n\nReply to this message with the amount of {paid} to swap.\n\n<b>Examples:</b>\n• <code>10</code>\n• <code>0.5</code>\n• <code>max</code> (all balance)\n\n{INPUT_TIME_HINT}"
    );
    let question = Outgoing::html(text).keyboard(cancel(&format!("swap_to_{}_{}", from.id, to.id)));
    ask(ctx, user, question, PromptKind::SwapAmount { from, to }).await?;
    ctx.answer("Send amount as message").await;
    Ok(())
}

/// The price for a part of the balance, or the question for another amount.
pub async fn choose_amount(ctx: &Ctx, from: &str, to: &str, amount: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let app = &ctx.app;
    if from.is_empty() || to.is_empty() || amount.is_empty() {
        ctx.answer("❌ Invalid swap parameters").await;
        return Ok(());
    }
    let (Some(from), Some(to)) = (side::read(app, from).await, side::read(app, to).await) else {
        ctx.answer(EXPIRED).await;
        return Ok(());
    };
    if amount == CUSTOM {
        return ask_for_amount(ctx, user, from, to).await;
    }
    close_prompt(ctx);
    let ask = Ask { user, from, to, amount: amount.into() };
    ctx.with_grace(PENDING, show_quote(ctx, ask)).await
}

/// Asks for a price again, with the same amount.
pub async fn retry(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let retries = &ctx.app.states.swaps.retries;
    let Some(ask) = retries.get(&id.to_string()) else {
        ctx.answer("⌛ This quote expired. Pick the amount again.").await;
        return Ok(());
    };
    if ask.user != user {
        ctx.answer("❌ This quote belongs to someone else").await;
        return Ok(());
    }
    ctx.with_grace(PENDING, show_quote(ctx, ask)).await
}

/// Replaces the pressed menu with the price of a swap.
async fn show_quote(ctx: &Ctx, ask: Ask) -> anyhow::Result<()> {
    match ask.size(&ctx.app).await {
        Ok(amount) => show_price(ctx, Place::default(), ask, amount).await,
        Err(error) => {
            ctx.show(problem(&ctx.app, ask, &error)).await?;
            Ok(())
        }
    }
}

/// Shows the price of a known amount, with the button that starts the swap.
async fn show_price(ctx: &Ctx, place: Place, ask: Ask, amount: u64) -> anyhow::Result<()> {
    let app = &ctx.app;
    // A retry or a reply can come long after the user picked the tokens, and the buttons need them.
    [&ask.from, &ask.to].into_iter().for_each(|side| app.states.swaps.keep(side));
    let shown = ctx.show_in(place, texts::quoting(&ask, amount)).await?;
    let place = if shown.is_new { Place::at(shown.at) } else { place };
    match ask.quote(app, amount).await {
        Ok(quote) => {
            let id = new_id();
            let menu = texts::confirmation(&quote, &id);
            app.states.swaps.quotes.insert(id, quote);
            // The user must see the price before the button can work.
            ctx.show_in(place.required(), menu).await?;
        }
        Err(error) => {
            ctx.show_in(place, problem(app, ask, &error)).await?;
        }
    }
    Ok(())
}

/// The ID of a quote. Its button is claimed once.
fn new_id() -> String {
    use base64::Engine;
    let random = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>());
    format!("tx_{}_{random}", time::now_ms())
}

/// Why there is no price, with a button for another try.
fn problem(app: &App, ask: Ask, error: &SwapError) -> Outgoing {
    warn!("No quote for {} of {} to {}: {error}", ask.amount, ask.from.token.mint, ask.to.token.mint);
    if !error.is_busy() {
        return texts::no_quote(app, &ask, error);
    }
    let id = side::short_id();
    let menu = texts::busy(&ask, &id);
    app.states.swaps.retries.insert(id, ask);
    menu
}

/// Uses the reply with the token to get. An unknown token keeps the question open.
pub async fn use_token(ctx: &Ctx, prompt: &Prompt, from: &Side, text: &str) -> anyhow::Result<()> {
    let app = &ctx.app;
    app.states.swaps.keep(from);
    if text.is_empty() {
        let refusal = "❌ <b>Invalid input</b>\n\nPlease provide a token symbol or contract address.";
        return Err(PromptRefused::err(refusal));
    }
    let input = name_html(text);
    let back = || cancel(&format!("swap_to_{}_{OTHER}", from.id));
    let looking =
        format!("🔍 <b>Looking up token…</b>\n\n<b>Input:</b> {input}\n\n<i>This usually takes a few seconds.</i>");
    ctx.show(Outgoing::html(looking).keyboard(back())).await?;
    match app.tokens.find(text).await {
        Ok(token) => {
            let to = app.states.swaps.pick(token);
            ctx.show(amounts(app, prompt.owner, from, &to).await?).await?;
        }
        Err(problem) => {
            info!("Nobody knows the token to swap to: {problem:?}");
            let default = app.tokens.for_games().first().map_or(WRAPPED_SOL_MINT, |(mint, _)| *mint);
            let text = format!(
                "❌ <b>Token Not Found</b>\n\n<b>Input:</b> {input}\n\nPlease enter a valid token symbol or paste a contract address.\n\n<b>Examples:</b>\n• <code>USDC</code>\n• <code>{USDC_MINT}</code>\n\n<b>Contract format:</b>\n• <code>{default}</code>\n• <code>{WRAPPED_SOL_MINT}</code>\n\n{INPUT_TIME_HINT}"
            );
            ctx.show(Outgoing::html(text).keyboard(back())).await?;
            // The caller closes only the question that this reply filled.
            app.prompts.open(prompt.clone());
        }
    }
    Ok(())
}

/// Uses the reply with the amount. The price replaces the question.
pub async fn use_amount(ctx: &Ctx, prompt: &Prompt, from: &Side, to: &Side, text: &str) -> anyhow::Result<()> {
    let ask = Ask { user: prompt.owner, from: from.clone(), to: to.clone(), amount: text.into() };
    let place = Place::at(prompt.at);
    match ask.size(&ctx.app).await {
        Ok(amount) => show_price(ctx, place, ask, amount).await,
        Err(SwapError::Amount(error)) => Err(PromptRefused::err(format!(
            "❌ {}\n\nReply to the prompt with an amount such as 10, 0.5, 25% or max.",
            escape_html(&error.to_string())
        ))),
        Err(error) => {
            ctx.show_in(place, problem(&ctx.app, ask, &error)).await?;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_protocol::Address;
    use timba_runtime::solana::rpc::RpcError;
    use tokio::time::advance;

    use super::*;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::testing::{fund_apart, unnamed, SOL, TIMBA};
    use crate::telegram::timed::INPUT_TIME;
    use crate::telegram::MessageRef;
    use crate::testing::ERROR_SHOWN;

    /// The message under which user 7 presses all buttons.
    const MENU: MessageRef = MessageRef { chat_id: 7, message_id: 5 };

    fn labels(market: &Market) -> Vec<String> {
        market.buttons().into_iter().map(|(text, _)| text).collect()
    }

    /// Opens the menu with the tokens of the wallet, and returns the ID of one.
    async fn id_of(market: &Market, ticker: &str) -> String {
        market.press("cmd_swap").await;
        let buttons = market.buttons();
        let (_, data) = buttons.iter().find(|(text, _)| text.contains(ticker)).unwrap();
        data.strip_prefix("swap_from_").unwrap().to_string()
    }

    /// The wallet can hold two tokens with this ticker.
    fn name_all(market: &Market, ticker: &str, mints: &[Address]) {
        let tokens: Vec<_> =
            mints.iter().map(|mint| json!({ "id": mint.to_base58(), "symbol": ticker, "decimals": 6 })).collect();
        market.test.http.json("/tokens/v2/search", 200, json!(tokens));
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_starts_with_the_tokens_of_the_wallet() {
        let market = Market::open();
        for ticker in ["USDC", "TIMBA"] {
            assert_eq!(id_of(&market, ticker).await.len(), 13, "an ID, never the ticker");
        }
        let owner = market.owner();
        assert_eq!(
            market.text(),
            format!("💱 <b>Swap Tokens</b>\n\n<b>From Wallet:</b> <code>{owner}</code>\n\n<b>Select token to swap FROM:</b>")
        );
        assert_eq!(market.toasts()[0], "💱 Select token to swap from");
        let buttons = market.buttons();
        assert_eq!((buttons.len(), buttons[0].1.as_str()), (4, "swap_from_SOL"));
        assert_eq!(buttons[3], ("← Back to Wallet".to_string(), "main_wallet".to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn an_empty_wallet_has_nothing_to_swap() {
        let market = Market::open();
        market.fund(0);
        market.test.chain.rpc.on(|_, method, _| {
            (method == "getTokenAccountsByOwner").then(|| Ok(json!({ "context": { "slot": 1 }, "value": [] })))
        });
        market.press("cmd_swap").await;
        assert_eq!(market.buttons()[0], ("❌ No tokens available to swap".into(), "noop".into()));
        assert_eq!(market.buttons().len(), 2);

        market.fund(1);
        advance(std::time::Duration::from_secs(60)).await;
        market.press("cmd_swap").await;
        assert_eq!((market.buttons().len(), market.buttons()[0].1.as_str()), (2, "swap_from_SOL"));
    }

    #[tokio::test(start_paused = true)]
    async fn every_other_token_can_be_the_target() {
        let market = Market::open();
        market.press("swap_from_SOL").await;
        let owner = market.owner();
        assert_eq!(
            market.text(),
            format!("💱 <b>Swap SOL</b>\n\n<b>From:</b> <code>{owner}</code>\n\n<b>Select token to swap TO:</b>")
        );
        let data: Vec<String> = market.buttons().into_iter().map(|(_, data)| data).collect();
        let offered = ["swap_to_SOL_USDC", "swap_to_SOL_WSOL", "swap_to_SOL_TIMBA", "swap_to_SOL_OTHER", "cmd_swap"];
        assert_eq!(data, offered);
        assert_eq!(labels(&market), ["USDC", "WSOL", "TIMBA", "🔍 Other Token", "← Back to Swap"]);
        assert_eq!(market.toasts(), ["Select token to receive"]);

        let usdc = id_of(&market, "USDC").await;
        market.press(&format!("swap_from_{usdc}")).await;
        assert_eq!(labels(&market), ["SOL", "WSOL", "TIMBA", "🔍 Other Token", "← Back to Swap"]);
        assert_eq!(market.button("SOL"), format!("swap_to_{usdc}_SOL"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_amounts_are_parts_of_the_balance() {
        let market = Market::open();
        market.press("swap_to_SOL_USDC").await;
        assert_eq!(
            market.text(),
            "💱 <b>Swap Amount</b>\n\n<b>From:</b> SOL (2)\n<b>To:</b> USDC\n\n<b>Select amount to swap:</b>"
        );
        assert_eq!(labels(&market), ["25%", "50%", "75%", "MAX", "✏️ Custom Amount", "← Back"]);
        let data: Vec<String> = market.buttons().into_iter().map(|(_, data)| data).collect();
        let amounts = ["25%", "50%", "75%", "MAX", "CUSTOM"].map(|amount| format!("swap_amount_SOL_USDC_{amount}"));
        assert_eq!((&data[..5], data[5].as_str()), (&amounts[..], "swap_from_SOL"));
        assert_eq!(market.toasts(), ["SOL → USDC"]);

        let usdc = id_of(&market, "USDC").await;
        market.press(&format!("swap_to_{usdc}_SOL")).await;
        assert!(market.text().contains("<b>From:</b> USDC (5)\n<b>To:</b> SOL"), "{}", market.text());
        // This wallet has no wrapped SOL.
        market.press("swap_to_WSOL_SOL").await;
        assert_eq!(labels(&market), ["❌ Insufficient balance", "← Back"]);
        assert!(market.text().contains("<b>From:</b> WSOL (0)"));
    }

    #[tokio::test(start_paused = true)]
    async fn an_amount_is_a_part_of_what_a_swap_can_use() {
        let market = Market::open();
        fund_apart(&market.test, USDC_MINT, 3_000_000);
        let usdc = id_of(&market, "USDC").await;
        market.press(&format!("swap_to_{usdc}_SOL")).await;
        assert!(market.text().contains("<b>From:</b> USDC (5)\n<b>To:</b> SOL"), "{}", market.text());
    }

    #[tokio::test(start_paused = true)]
    async fn a_picked_token_keeps_its_mint() {
        let market = Market::open();
        let (real, copy) = (unnamed(21), unnamed(22));
        market.hold(real, 3_000_000);
        market.hold(copy, 9_000_000);
        name_all(&market, "SAME", &[real, copy]);
        market.press("cmd_swap").await;
        let buttons = market.buttons();
        let same: Vec<_> = buttons.iter().filter(|(text, _)| text.contains("SAME")).collect();
        assert_eq!(same.len(), 2);
        for (label, data) in same {
            market.press(data).await;
            market.press(&market.button("USDC")).await;
            let (amount, mint) = if label.contains('3') { ("(3)", real) } else { ("(9)", copy) };
            assert!(market.text().contains(&format!("SAME {amount}")), "{label}: {}", market.text());
            market.press(&market.button("50%")).await;
            let orders = market.requests("/order?");
            assert!(orders.last().unwrap().url.contains(&format!("inputMint={mint}&")), "{label}");
            market.press(&market.button("❌ Cancel")).await;
            assert!(market.text().contains(&format!("SAME {amount}")), "{label}: {}", market.text());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn old_buttons_have_expired() {
        let market = Market::open();
        let usdc = id_of(&market, "USDC").await;
        for wait in [INPUT_TIME, INPUT_TIME] {
            advance(wait).await;
            market.press(&format!("swap_from_{usdc}")).await;
            assert_eq!(market.toasts().last().unwrap(), "Select token to receive", "a press keeps the button alive");
        }
        advance(INPUT_TIME + std::time::Duration::from_secs(1)).await;
        let menus = market.test.tg.calls("editMessageText").len();
        for data in [
            format!("swap_from_{usdc}"),
            format!("swap_to_{usdc}_SOL"),
            format!("swap_to_SOL_{usdc}"),
            format!("swap_amount_{usdc}_SOL_50%"),
            format!("swap_amount_SOL_{usdc}_50%"),
            "swap_from_USDT".to_string(),
        ] {
            market.press(&data).await;
            assert_eq!(market.toasts().last().unwrap(), EXPIRED, "{data}");
        }
        for (data, answer) in [
            ("swap_to__SOL", "❌ Invalid swap pair"),
            ("swap_to_SOL_", "❌ Invalid swap pair"),
            ("swap_amount__SOL_50%", "❌ Invalid swap parameters"),
            ("swap_amount_SOL__50%", "❌ Invalid swap parameters"),
            ("swap_amount_SOL_USDC_", "❌ Invalid swap parameters"),
        ] {
            market.press(data).await;
            assert_eq!(market.toasts().last().unwrap(), answer, "{data}");
        }
        assert_eq!(market.test.tg.calls("editMessageText").len(), menus, "the menu stays as it is");
    }

    #[tokio::test(start_paused = true)]
    async fn an_amount_shows_its_price() {
        let market = Market::open();
        market.press("swap_amount_SOL_USDC_50%").await;
        let edits = market.test.tg.calls("editMessageText");
        assert_eq!(edits.len(), 2);
        assert_eq!(
            edits[0]["text"],
            "⏳ <b>Getting a quote…</b>\n\n0.995 SOL → USDC\n\n<i>This usually takes a few seconds.</i>"
        );
        assert_eq!(
            market.text(),
            "🔄 <b>Swap Confirmation</b>\n\n<b>You Pay:</b> 0.995 SOL\n<b>You Receive:</b> ~100 USDC\n\n<b>Rate:</b> 100.5025 USDC/SOL\n<b>Provider:</b> Jupiter\n<b>Slippage:</b> 0.5%\n<b>Fee:</b> 1.00%\n\n⚠️ <b>Confirm this swap?</b>"
        );
        let confirm = market.button("✅ Confirm Swap");
        let id = confirm.strip_prefix("confirm_swap_tx_").unwrap();
        let (time, random) = id.split_once('_').unwrap();
        assert_eq!((time.len(), random.len()), (13, 22), "{id}");
        assert_eq!(market.button("❌ Cancel"), "swap_to_SOL_USDC");
        market.press("swap_amount_SOL_USDC_50%").await;
        assert_ne!(market.button("✅ Confirm Swap"), confirm, "each quote has its own ID");
        assert_eq!(market.requests("/order?").len(), 1, "the same question a moment later");
    }

    #[tokio::test(start_paused = true)]
    async fn an_amount_that_cannot_work_has_a_reason() {
        let market = Market::open();
        market.fund(9_000_000);
        market.press("swap_amount_SOL_USDC_50%").await;
        assert!(market.text().starts_with("❌ Not enough SOL to swap this amount and pay fees"), "{}", market.text());
        assert_eq!(market.buttons(), [("← Try Again".to_string(), "swap_to_SOL_USDC".to_string())]);
        assert!(market.requests("/order?").is_empty());

        market.fund(SOL);
        market.jupiter().refusal = Some((400, json!({ "error": "Failed to get quotes" })));
        market.press("swap_amount_SOL_USDC_50%").await;
        assert!(market.text().starts_with("🛣️ No swap route"), "{}", market.text());
        assert_eq!(market.button("← Try Again"), "swap_to_SOL_USDC");
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_jupiter_is_asked_again() {
        let market = Market::open();
        market.jupiter().refusal = Some((503, json!({})));
        market.press("swap_amount_SOL_USDC_50%").await;
        assert_eq!(
            market.text(),
            "🐢 <b>Provider is slow right now</b>\n\nThe swap provider didn't answer in time for 50% SOL → USDC.\nNothing was swapped. Tap <b>Retry</b> to ask again with the same amount."
        );
        assert_eq!(market.button("← Change Amount"), "swap_to_SOL_USDC");
        let retry = market.button("🔄 Retry");
        assert_eq!(retry.len(), "swap_retry_".len() + 13);

        let bob = json!({ "id": 8, "is_bot": false, "first_name": "Bob" });
        let message = crate::testing::message(5, "menu", false);
        let press = json!({ "id": "cb1", "from": bob, "chat_instance": "1", "data": retry, "message": message });
        let edits = market.test.tg.calls("editMessageText").len();
        crate::router::route(&market.test.ctx(json!({ "update_id": 1, "callback_query": press }))).await;
        assert_eq!(market.toasts().last().unwrap(), "❌ This quote belongs to someone else");
        market.press("swap_retry_unknown").await;
        assert_eq!(market.toasts().last().unwrap(), "⌛ This quote expired. Pick the amount again.");
        assert_eq!(market.test.tg.calls("editMessageText").len(), edits);

        market.jupiter().refusal = None;
        market.press(&retry).await;
        assert!(market.text().contains("<b>You Pay:</b> 0.995 SOL"), "{}", market.text());
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_names_another_token() {
        let market = Market::open();
        market.press("swap_to_SOL_OTHER").await;
        let question = format!(
            "🔍 <b>Custom Token</b>\n\nSwapping FROM: <b>SOL</b>\n\nReply to this message with the token mint address or symbol.\n\n<b>Examples:</b>\n• <code>{USDC_MINT}</code> (USDC)\n• <code>BONK</code>\n\n{INPUT_TIME_HINT}"
        );
        assert_eq!(market.text(), question);
        assert_eq!(market.buttons()[0].1, "cmd_swap");
        assert_eq!(market.toasts(), ["Send token mint or symbol"]);

        let unknown = "<nothing>";
        market.reply(unknown).await;
        let looking = market.test.tg.calls("sendMessage")[0]["text"].as_str().unwrap().to_string();
        assert_eq!(
            looking,
            "🔍 <b>Looking up token…</b>\n\n<b>Input:</b> &lt;nothing&gt;\n\n<i>This usually takes a few seconds.</i>"
        );
        let text = format!(
            "❌ <b>Token Not Found</b>\n\n<b>Input:</b> &lt;nothing&gt;\n\nPlease enter a valid token symbol or paste a contract address.\n\n<b>Examples:</b>\n• <code>USDC</code>\n• <code>{USDC_MINT}</code>\n\n<b>Contract format:</b>\n• <code>{TIMBA}</code>\n• <code>{WRAPPED_SOL_MINT}</code>\n\n{INPUT_TIME_HINT}"
        );
        assert_eq!(market.text(), text);
        assert_eq!(market.buttons()[0].1, "swap_to_SOL_OTHER");
        market.reply("error").await;
        let named = ERROR_SHOWN.to_lowercase();
        assert!(market.text().starts_with(&format!("❌ <b>Token Not Found</b>\n\n<b>Input:</b> {named}\n")));

        // The question stays open for another try.
        let mint = unnamed(21);
        market.mint(mint);
        name_all(&market, "NEW", &[mint]);
        market.reply(&mint.to_base58()).await;
        assert!(market.text().contains("<b>From:</b> SOL (2)\n<b>To:</b> NEW"), "{}", market.text());
        assert!(market.test.app.prompts.at(MENU).is_none());
        let data = market.button("25%");
        market.press(&data).await;
        assert!(market.requests("/order?")[0].url.contains(&format!("outputMint={mint}&")));
        assert!(market.text().contains(&format!("🔗 <b>Contract:</b> <code>{mint}</code>")), "{}", market.text());
    }

    #[tokio::test(start_paused = true)]
    async fn an_empty_reply_is_no_token() {
        let market = Market::open();
        market.press("swap_to_SOL_OTHER").await;
        let prompt = market.test.app.prompts.at(MENU).unwrap();
        let PromptKind::SwapToken { from } = &prompt.kind else { panic!("{prompt:?}") };
        let error = use_token(&market.test.message("", false), &prompt, from, "").await.unwrap_err();
        let refusal = "❌ <b>Invalid input</b>\n\nPlease provide a token symbol or contract address.";
        assert_eq!(error.downcast_ref::<PromptRefused>().unwrap().to_string(), refusal);
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_names_another_amount() {
        let market = Market::open();
        market.press("swap_amount_SOL_USDC_CUSTOM").await;
        assert_eq!(
            market.text(),
            format!("✏️ <b>Custom Amount</b>\n\n<b>Swap:</b> SOL → USDC\n\nReply to this message with the amount of SOL to swap.\n\n<b>Examples:</b>\n• <code>10</code>\n• <code>0.5</code>\n• <code>max</code> (all balance)\n\n{INPUT_TIME_HINT}")
        );
        assert_eq!(market.buttons()[0].1, "swap_to_SOL_USDC");
        assert_eq!(market.toasts(), ["Send amount as message"]);

        market.reply("lots").await;
        assert!(market.text().ends_with("Reply to the prompt with an amount such as 10, 0.5, 25% or max."));
        assert!(market.requests("/order?").is_empty());
        market.reply("0.25").await;
        assert!(market.text().contains("<b>You Pay:</b> 0.25 SOL"), "{}", market.text());
        assert_eq!(market.shown()["message_id"], 5, "the price replaces the question");
        assert!(market.test.app.prompts.at(MENU).is_none());
        market.press(&market.button("✅ Confirm Swap")).await;
        assert!(market.text().starts_with("✅ <b>Swap Completed</b>"), "{}", market.text());
    }

    #[tokio::test(start_paused = true)]
    async fn a_question_that_cannot_be_answered_now_shows_why() {
        let market = Market::open();
        market.press("swap_amount_SOL_USDC_CUSTOM").await;
        market
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "getBalance").then(|| Err(RpcError::json_rpc(-32_005, "Node is behind"))));
        market.reply("0.25").await;
        assert_eq!(market.buttons(), [("← Try Again".to_string(), "swap_to_SOL_USDC".to_string())]);
        assert_eq!(market.shown()["message_id"], 5);
    }

    #[tokio::test(start_paused = true)]
    async fn another_menu_closes_the_question() {
        let market = Market::open();
        for data in ["cmd_swap", "swap_from_SOL", "swap_to_SOL_USDC", "swap_amount_SOL_USDC_50%"] {
            market.press("swap_amount_SOL_USDC_CUSTOM").await;
            assert!(market.test.app.prompts.at(MENU).is_some());
            market.press(data).await;
            assert!(market.test.app.prompts.at(MENU).is_none(), "{data}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_without_sol_can_swap_its_tokens() {
        let market = Market::open();
        market.fund(0);
        market.press("cmd_swap").await;
        let buttons = market.buttons();
        assert!(buttons.iter().any(|(text, _)| text.contains("USDC")), "{buttons:?}");
        assert!(buttons.iter().all(|(_, data)| data != "swap_from_SOL" && data != "noop"), "{buttons:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_price_follows_its_new_message() {
        let market = Market::open();
        market.test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
        market.press("swap_amount_SOL_USDC_50%").await;
        assert_eq!(market.test.tg.calls("sendMessage").len(), 1);
        assert_eq!(market.shown()["message_id"], 1001);
        market.button("✅ Confirm Swap");
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_confirms_a_price_that_telegram_did_not_show() {
        let market = Market::open();
        // The first edit shows that the bot looks for a price.
        market.test.tg.limit("editMessageText", 0);
        market.test.tg.answer("editMessageText", Ok(json!({ "ok": true, "result": true })));
        market.test.tg.limit("editMessageText", 100);
        market.press("swap_amount_SOL_USDC_50%").await;
        assert_eq!(market.toasts().last().unwrap(), crate::error::GENERIC_ERROR);
    }

    #[tokio::test(start_paused = true)]
    async fn a_press_without_a_message_has_no_menu_to_replace() {
        let market = Market::open();
        let press = json!({ "id": "cb1", "from": crate::testing::alice(), "chat_instance": "1", "data": "cmd_swap" });
        let ctx = market.test.ctx(json!({ "update_id": 1, "callback_query": press }));
        assert!(show_sources(&ctx).await.is_err());
        assert!(market.test.tg.methods().is_empty());
    }
}
