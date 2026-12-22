//! The messages of the deposit menu and the cards of Lightning deposits.

use timba_protocol::Address;
use timba_runtime::time::iso_from_ms;

use super::fixedfloat::Problem;
use super::market::{dollars, Market};
use crate::format::{escape_html, grouped, localized};
use crate::keyboards::Keyboard;
use crate::store::lightning::{Deposit, DepositState, Order, OrderStatus};
use crate::telegram::timed::INPUT_TIME_HINT;
use crate::telegram::Outgoing;

pub const PRIVATE_CHAT_ONLY: &str = "Open a private chat with the bot to deposit.";
pub const AMOUNT_HINT: &str = "Reply with an amount in USD, such as 20 or 20.50.";
pub const LIMITS_CHANGED: &str = "The deposit limits have changed. Choose another amount.";

const NO_INVOICE: &str = "This invoice has expired. Do not pay it. Checking the final order status…";
const PROVIDER: &str =
    "\n\nExchange provided by <a href=\"https://ff.io/terms-of-service\">FixedFloat service rules</a>.";

fn message(text: String, keyboard: Keyboard) -> Outgoing {
    Outgoing::html(text).keyboard(keyboard.build())
}

fn back(keyboard: Keyboard) -> Keyboard {
    keyboard.text("← Deposit", "wallet_deposit")
}

fn method_buttons(has_lightning: bool) -> Keyboard {
    let solana = Keyboard::new().text("◎ Solana", "deposit_solana");
    let methods = if has_lightning { solana.text("⚡ Lightning", "wallet_lightning") } else { solana };
    methods.row().text("← Wallet", "main_wallet")
}

pub fn methods(has_lightning: bool) -> Outgoing {
    message("💰 <b>Deposit</b>\n\nChoose a deposit method.".into(), method_buttons(has_lightning))
}

pub fn no_lightning() -> Outgoing {
    message("Lightning deposits are temporarily unavailable.".into(), method_buttons(false))
}

pub fn solana(address: &Address) -> Outgoing {
    let text = format!(
        "◎ <b>Deposit on Solana</b>\n\nSend SOL or Solana tokens to this address.\n\n<code>{address}</code>\n\n\
        Tap the address to copy, or scan the QR code."
    );
    message(text, back(Keyboard::new()).text("← Wallet", "main_wallet"))
}

/// The amounts to choose from. `problem` says why the last choice did not work.
pub fn amounts(market: &Market, problem: Option<&str>) -> Outgoing {
    let offers = market
        .offers()
        .into_iter()
        .fold(Keyboard::new(), |keyboard, amount| keyboard.text(format!("${amount}"), format!("ln_usd:{amount}")));
    let problem = problem.map(|problem| format!("{}\n\n", escape_html(problem))).unwrap_or_default();
    let (min, max) = (dollars(market.min_cents()), dollars(market.max_cents()));
    let text = format!("⚡ <b>Deposit via Lightning</b>\n\n{problem}Choose an amount in USD.\nLimits: {min} to {max}");
    message(text, back(offers.row().text("✏️ Custom Amount", "ln_custom").row()))
}

/// Waits for a typed amount.
pub fn amount_prompt(instructions: &str) -> Outgoing {
    let text = format!("✏️ <b>Deposit amount</b>\n\n{}\n\n{INPUT_TIME_HINT}", escape_html(instructions));
    message(text, Keyboard::new().text("← Back", "wallet_lightning"))
}

/// The sentence for the user about a failed request.
pub fn reason(problem: &Problem) -> &str {
    match problem {
        Problem::Refused(sentence) => sentence,
        _ => "Unable to get a quote right now. Please try again shortly.",
    }
}

pub fn no_quote(problem: &Problem) -> Outgoing {
    let retry = Keyboard::new().text("🔁 Retry", "wallet_lightning").row();
    message(reason(problem).into(), back(retry))
}

pub fn no_deposit() -> Outgoing {
    message("Unable to load the deposit. Please try again shortly.".into(), back(Keyboard::new()))
}

/// ` (≈ $1,234.50)`
fn about_usd(usd: Option<f64>) -> String {
    usd.map(|usd| format!(" (≈ ${})", localized(usd, 2, 2))).unwrap_or_default()
}

fn number(decimal: &str) -> Option<f64> {
    decimal.parse().ok()
}

/// The SOL that arrived, with its value at the rate of the order.
fn arrived(deposit: &Deposit, order: Option<&Order>, ordered_usd: Option<&str>) -> String {
    let ordered = order.map(|order| &order.to.amount);
    let sent = order.and_then(|order| order.to.tx.as_ref()?.amount.as_ref());
    let amount = sent.or(ordered).unwrap_or(&deposit.quoted_sol);
    let usd = || Some(number(ordered_usd?)? * number(amount)? / number(ordered?).filter(|ordered| *ordered > 0.0)?);
    format!("{} SOL{}", escape_html(amount), about_usd(usd()))
}

/// The card of one Lightning deposit. `now` is in milliseconds.
pub fn card(deposit: &Deposit, now: i64) -> Outgoing {
    message(card_text(deposit, now), card_buttons(deposit))
}

/// Whether FixedFloat saw the payment, or the end of the order.
fn moved_on(order: &Order) -> bool {
    order.status != OrderStatus::New
}

fn card_text(deposit: &Deposit, now: i64) -> String {
    use DepositState::*;

    let order = deposit.order.as_ref();
    let pay_usd = order.and_then(|order| order.from.usd.as_ref()).or(deposit.pay_usd.as_ref());
    let receive_usd = order.and_then(|order| order.to.usd.as_ref()).or(deposit.receive_usd.as_ref());
    let pay = format!("{} sats{}", grouped(deposit.sats), about_usd(pay_usd.and_then(|usd| number(usd))));
    let receive = order.map_or(&deposit.quoted_sol, |order| &order.to.amount);
    let receive = format!("{} SOL{}", escape_html(receive), about_usd(receive_usd.and_then(|usd| number(usd))));
    let id = order.map(|order| escape_html(&order.id));
    match deposit.state {
        Quoted => format!(
            "⚡ <b>Deposit via Lightning</b>\n\nYou pay: {pay}\nYou receive: ≈ {receive}\nFee: 1%\n\n\
            Quote valid for one minute.{PROVIDER}"
        ),
        Creating | Unknown => format!(
            "The invoice request could not be confirmed. Please contact support before creating another deposit.{}",
            id.map(|id| format!("\nFixedFloat order: {id}")).unwrap_or_default()
        ),
        Completed => {
            let arrived = arrived(deposit, order, receive_usd.map(String::as_str));
            format!("✅ <b>Deposit received</b>\n\n{arrived} arrived in your wallet.")
        }
        Expired | Failed => {
            "This deposit request has expired or could not be created. Do not pay an old invoice.".into()
        }
        Emergency => format!(
            "FixedFloat needs your attention for order {}. Open the order to review its exchange or refund options.",
            id.unwrap_or_default()
        ),
        Active | Settling => match order.filter(|_| deposit.state == Active) {
            Some(order) if !moved_on(order) => invoice(order, &pay, &receive, now) + PROVIDER,
            None if deposit.state == Active => NO_INVOICE.into(),
            _ => format!(
                "⏳ <b>Deposit processing</b>\n\nPayment received. Waiting for SOL to arrive.\nYou receive: ≈ \
                {receive}\n\nThis card updates automatically."
            ),
        },
    }
}

fn invoice(order: &Order, pay: &str, receive: &str, now: i64) -> String {
    let end = order.time.expiration.saturating_mul(1000);
    if end <= now {
        return NO_INVOICE.into();
    }
    format!(
        "⚡ <b>Pay with Lightning</b>\n\nYou pay: {pay}\nYou receive: ≈ {receive}\nFee: 1%\n\n<code>{}</code>\n\n\
        Tap the invoice to copy. Pay once before {} UTC.",
        escape_html(&order.from.address),
        iso_from_ms(end).get(11..16).unwrap_or_default()
    )
}

fn card_buttons(deposit: &Deposit) -> Keyboard {
    use DepositState::*;

    let id = &deposit.id;
    let order = deposit.order.as_ref();
    let open_order = |keyboard: Keyboard| match order {
        Some(order) => keyboard.url("Open FixedFloat order", format!("https://ff.io/order/{}", order.id)).row(),
        None => keyboard,
    };
    let refresh = |keyboard: Keyboard| keyboard.text("🔁 Refresh", format!("ln_status:{id}")).row();
    let retry = || Keyboard::new().text("New deposit", "wallet_deposit").row();
    let buttons = match deposit.state {
        Quoted => {
            let accept = Keyboard::new().text("Create invoice", format!("ln_create:{id}")).row();
            return back(accept.text("Change amount", format!("ln_cancel:{id}")));
        }
        Completed => match order.and_then(|order| order.to.tx.as_ref()?.id.as_ref()) {
            Some(id) => Keyboard::new().url("View transaction", format!("https://solscan.io/tx/{id}")).row(),
            None => Keyboard::new(),
        },
        Active | Settling | Emergency => refresh(open_order(Keyboard::new())),
        Unknown | Creating => refresh(Keyboard::new()),
        Expired => open_order(retry()),
        Failed => retry(),
    };
    back(buttons).text("← Wallet", "main_wallet")
}
