//! The messages of a swap.

use super::offer::Offer;
use super::problem::SwapError;
use super::quote::{Ask, Deal, Quote};
use crate::app::App;
use crate::format::{amount, amount_number, copyable, escape_html, rate, symbol, to_fixed};
use crate::handlers::wallet::receipt;
use crate::keyboards::{back_to_wallet, confirm, Keyboard};
use crate::store::swaps::{SwapKind, SwapPlan};
use crate::telegram::Outgoing;
use crate::tokens::registry::LISTED;
use crate::tokens::Token;

/// The smallest loss from a swap, in percent, that a quote mentions.
const SHOWN_LOSS: f64 = 1.0;

fn in_work(title: &str, line: &str) -> Outgoing {
    let text = format!("⏳ <b>{title}</b>\n\n{line}\n\n<i>This usually takes a few seconds.</i>");
    Outgoing::html(text).keyboard(Keyboard::new().build())
}

/// The name of a token in HTML.
fn name(token: &Token) -> String {
    escape_html(&symbol(&token.ticker, &token.mint.to_base58()))
}

/// `0.5 SOL`
fn units(raw: u64, token: &Token) -> String {
    format!("{} {}", amount(raw, token.decimals), name(token))
}

/// `0.5 SOL → USDC`
fn line(raw: u64, from: &Token, to: &Token) -> String {
    format!("{} → {}", units(raw, from), name(to))
}

/// While Jupiter looks for a price.
pub fn quoting(ask: &Ask, raw: u64) -> Outgoing {
    in_work("Getting a quote…", &line(raw, &ask.from.token, &ask.to.token))
}

/// While the swap is on its way.
pub fn swapping(plan: &SwapPlan) -> Outgoing {
    let paid = units(plan.amount, &plan.from);
    match plan.kind {
        SwapKind::Wrap => in_work("Wrapping…", &format!("Wrapping {paid} to WSOL...")),
        SwapKind::Unwrap => in_work("Unwrapping…", &format!("Unwrapping {paid} to SOL...")),
        SwapKind::Swap => in_work("Swapping…", &line(plan.amount, &plan.from, &plan.to)),
    }
}

/// The swap worked.
pub fn done(app: &App, plan: &SwapPlan, signature: &str) -> Outgoing {
    let paid = units(plan.amount, &plan.from);
    let text = match plan.kind {
        SwapKind::Wrap => {
            receipt::finished(app, "✅ <b>Wrap Completed</b>", &[&format!("Wrapped {paid} to WSOL")], signature)
        }
        SwapKind::Unwrap => {
            receipt::finished(app, "✅ <b>Unwrap Completed</b>", &[&format!("Unwrapped {paid} to SOL")], signature)
        }
        SwapKind::Swap => {
            let link = receipt::transaction_link(app, signature);
            let got = units(plan.amount_out, &plan.to);
            format!("✅ <b>Swap Completed</b>\n\nSwapped {paid}\nReceived ~{got}\n\nJupiter: {link}")
        }
    };
    Outgoing::html(text).keyboard(back_to_wallet()).no_preview()
}

/// Nobody knows yet whether the swap worked. The user must not start it again.
pub fn unknown(app: &App, signature: &str) -> Outgoing {
    let link = receipt::transaction_link(app, signature);
    let text = format!(
        "⏳ <b>Still confirming</b>\n\nThe network is slow, so this may still go through. This message changes when the result is known. Until then, do not swap the same amount again.\n\n{link}"
    );
    Outgoing::html(text).keyboard(back_to_wallet()).no_preview()
}

/// The bot stopped looking for the result of a swap.
pub fn never_known(app: &App, signature: &str) -> Outgoing {
    let link = receipt::transaction_link(app, signature);
    let text = format!(
        "❓ <b>Result unknown</b>\n\nThe bot found no result for this swap in a day, so it stopped looking. Check the transaction and your balance before you swap again.\n\n{link}"
    );
    Outgoing::html(text).keyboard(back_to_wallet()).no_preview()
}

/// Why nothing was swapped.
pub fn failed(app: &App, plan: &SwapPlan, error: &SwapError) -> Outgoing {
    let text = error.text(&plan.from.mint, &app.wallet.last_fee_budget());
    Outgoing::text(text).keyboard(back_to_wallet()).no_preview()
}

/// Hundredths of a percent, with one place from 0.1% on.
fn slippage(bps: u64) -> String {
    match bps {
        0 => "0%".into(),
        1..10 => format!("0.0{bps}%"),
        _ => {
            let tenths = (bps + 5) / 10;
            format!("{}.{}%", tenths / 10, tenths % 10)
        }
    }
}

/// The price with the buttons to confirm it or to choose another amount.
pub fn confirmation(quote: &Quote, id: &str) -> Outgoing {
    let SwapPlan { from, to, amount, amount_out, .. } = &quote.plan();
    let price = amount_number(*amount_out, to.decimals) / amount_number(*amount, from.decimals);
    let mut lines = vec![
        "🔄 <b>Swap Confirmation</b>".to_string(),
        String::new(),
        format!("<b>You Pay:</b> {}", units(*amount, from)),
        format!("<b>You Receive:</b> ~{}", units(*amount_out, to)),
        String::new(),
        format!("<b>Rate:</b> {} {}/{}", rate(price), name(to), name(from)),
    ];
    match &quote.deal {
        Deal::Wrap => lines.extend(["<b>Provider:</b> Wrap".into(), "<b>Slippage:</b> 0%".into()]),
        Deal::Unwrap => lines.extend(["<b>Provider:</b> Unwrap".into(), "<b>Slippage:</b> 0%".into()]),
        Deal::Swap(offer) => lines.extend(offer_lines(offer)),
    }
    // Anyone can copy a name, so a token that the bot does not know also shows its mint.
    if !LISTED.iter().any(|listed| listed.mint == to.mint) {
        lines.extend([String::new(), format!("🔗 <b>Contract:</b> {}", copyable(&to.mint.to_base58()))]);
    }
    lines.extend([String::new(), "⚠️ <b>Confirm this swap?</b>".into()]);
    let buttons =
        confirm(("✅ Confirm Swap", &format!("confirm_swap_{id}")), ("❌ Cancel", &change_amount(&quote.ask)));
    Outgoing::html(lines.join("\n")).keyboard(buttons)
}

fn offer_lines(offer: &Offer) -> Vec<String> {
    let mut lines =
        vec!["<b>Provider:</b> Jupiter".to_string(), format!("<b>Slippage:</b> {}", slippage(offer.slippage_bps))];
    if let Some(impact) = offer.price_impact.filter(|impact| *impact <= -SHOWN_LOSS) {
        lines.push(format!("<b>Price Impact:</b> {}%", to_fixed(impact, 2)));
    }
    if offer.shown_fee_bps > 0 {
        lines.push(format!("<b>Fee:</b> {}.{:02}%", offer.shown_fee_bps / 100, offer.shown_fee_bps % 100));
    }
    if offer.repayment > 0 {
        let cost = amount(offer.repayment, 9);
        lines.push(format!("<b>Sponsored network cost:</b> {cost} SOL (already deducted)"));
    }
    lines
}

/// The menu of amounts for the same two tokens.
fn change_amount(ask: &Ask) -> String {
    format!("swap_to_{}_{}", ask.from.id, ask.to.id)
}

/// Jupiter did not answer. Nothing was swapped, so the user can ask again.
pub fn busy(ask: &Ask, id: &str) -> Outgoing {
    let (from, to) = (name(&ask.from.token), name(&ask.to.token));
    let text = format!(
        "🐢 <b>Provider is slow right now</b>\n\nThe swap provider didn't answer in time for {} {from} → {to}.\nNothing was swapped. Tap <b>Retry</b> to ask again with the same amount.",
        escape_html(&ask.amount)
    );
    let buttons = Keyboard::new().text("🔄 Retry", format!("swap_retry_{id}")).row();
    Outgoing::html(text).keyboard(buttons.text("← Change Amount", change_amount(ask)).build())
}

/// Why there is no price.
pub fn no_quote(app: &App, ask: &Ask, error: &SwapError) -> Outgoing {
    let text = error.text(&ask.from.token.mint, &app.wallet.last_fee_budget());
    Outgoing::text(text).keyboard(Keyboard::new().text("← Try Again", change_amount(ask)).build())
}

/// The quote is too old, and nothing was swapped.
pub fn expired(ask: &Ask) -> Outgoing {
    let button = Keyboard::new().text("← Change Amount", change_amount(ask)).build();
    Outgoing::text("⌛ This quote expired. Pick the amount again.").keyboard(button)
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_protocol::Address;

    use super::*;
    use crate::handlers::swaps::side::{self, Side};
    use crate::handlers::swaps::testing::Market;

    #[test]
    fn the_slippage_is_short() {
        for (bps, text) in [
            (0, "0%"),
            (1, "0.01%"),
            (9, "0.09%"),
            (10, "0.1%"),
            (14, "0.1%"),
            (15, "0.2%"),
            (50, "0.5%"),
            (100, "1.0%"),
            (1_234, "12.3%"),
        ] {
            assert_eq!(slippage(bps), text, "{bps}");
        }
    }

    async fn quote(market: &Market, to: Side) -> Quote {
        let app = &market.test.app;
        let from = side::read(app, "SOL").await.unwrap();
        let ask = Ask { user: 7, from, to, amount: "1".into() };
        ask.quote(app, 1_000_000_000).await.unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn a_price_says_what_it_costs() {
        let market = Market::open();
        let usdc = side::read(&market.test.app, "USDC").await.unwrap();
        for (fields, lines) in [
            (json!({ "priceImpact": -0.99 }), "<b>Slippage:</b> 0.5%\n<b>Fee:</b> 1.00%\n\n⚠️"),
            (json!({ "priceImpact": 5 }), "<b>Slippage:</b> 0.5%\n<b>Fee:</b> 1.00%\n\n⚠️"),
            (json!({ "priceImpact": null }), "<b>Slippage:</b> 0.5%\n<b>Fee:</b> 1.00%\n\n⚠️"),
            (json!({ "priceImpact": -1 }), "<b>Price Impact:</b> -1.00%\n<b>Fee:</b> 1.00%\n\n⚠️"),
            (json!({ "priceImpact": -12.345, "feeBps": 105 }), "<b>Price Impact:</b> -12.35%\n<b>Fee:</b> 1.05%\n\n⚠️"),
        ] {
            market.jupiter().fields = fields.clone();
            tokio::time::advance(std::time::Duration::from_secs(6)).await;
            let message = confirmation(&quote(&market, usdc.clone()).await, "tx");
            assert!(message.text.contains(lines), "{fields}: {}", message.text);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsored_swap_shows_the_network_cost() {
        let market = Market::open();
        let usdc = side::read(&market.test.app, "USDC").await.unwrap();
        let mut quote = quote(&market, usdc).await;
        let Deal::Swap(offer) = &mut quote.deal else { panic!("a swap") };
        (offer.repayment, offer.shown_fee_bps) = (2_049_520, 0);
        let text = confirmation(&quote, "tx").text;
        let lines = "<b>Slippage:</b> 0.5%\n<b>Sponsored network cost:</b> 0.00204952 SOL (already deducted)\n\n⚠️";
        assert!(text.contains(lines), "{text}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_that_nobody_checked_shows_its_mint() {
        let market = Market::open();
        let mint = Address([21; 32]);
        market.mint(mint);
        let token = Token { mint, ticker: "<b>".into(), decimals: 6, native: false };
        let message = confirmation(&quote(&market, market.test.app.states.swaps.pick(token)).await, "tx").text;
        assert!(message.contains(&format!("\n\n🔗 <b>Contract:</b> <code>{mint}</code>\n\n⚠️")), "{message}");
        assert!(message.contains("&lt;b&gt;") && !message.contains("<b><b>"), "{message}");
        for (id, provider) in [("WSOL", "Wrap"), ("TIMBA", "Jupiter")] {
            let known = side::read(&market.test.app, id).await.unwrap();
            let message = confirmation(&quote(&market, known).await, "tx").text;
            assert!(!message.contains("Contract:"), "{message}");
            assert!(message.contains(&format!("<b>Provider:</b> {provider}\n<b>Slippage:</b> 0")), "{message}");
        }
        let mut unwrap = quote(&market, side::read(&market.test.app, "WSOL").await.unwrap()).await;
        unwrap.deal = Deal::Unwrap;
        assert!(confirmation(&unwrap, "tx").text.contains("<b>Provider:</b> Unwrap\n<b>Slippage:</b> 0%\n"));
    }
}
