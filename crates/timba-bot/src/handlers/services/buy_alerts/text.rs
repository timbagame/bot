//! The message and the button of an alert.

use frankenstein::types::InlineKeyboardMarkup;
use timba_protocol::Address;
use timba_runtime::solana::Network;

use super::pairs::Pair;
use super::Buy;
use crate::format::{amount_number, copyable, escape_html, rate, to_fixed, trim_zeros, usd};
use crate::keyboards::Keyboard;

/// Telegram allows more, but a longer label does not fit on a phone.
const MAX_TICKER: usize = 60;

/// What an alert says besides the buy itself.
#[derive(Debug, Clone, Default)]
pub struct Details {
    pub pair: Option<Pair>,
    pub sol_usd: Option<f64>,
    /// Whether the buyer had none of the token before, when the chain says so.
    pub is_new_holder: Option<bool>,
}

fn above_zero(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite() && *value > 0.0)
}

/// `1.5M`, `12.34K` or `0.05`.
fn short(value: f64) -> String {
    let (scaled, suffix) = match value {
        1e9.. => (value / 1e9, "B"),
        1e6.. => (value / 1e6, "M"),
        1e3.. => (value / 1e3, "K"),
        _ => (value, ""),
    };
    format!("{}{suffix}", trim_zeros(&to_fixed(scaled, 2)))
}

fn change(percent: f64) -> String {
    let size = to_fixed(percent.abs(), 2);
    let sign = if percent > 0.0 { "+" } else { "-" };
    if percent == 0.0 {
        return "0%".into();
    }
    format!("{sign}{}%", trim_zeros(&size))
}

fn link(url: Option<String>, label: &str) -> String {
    match url {
        Some(url) => format!("<a href=\"{}\">{}</a>", escape_html(&url), escape_html(label)),
        None => escape_html(label),
    }
}

fn short_wallet(wallet: &Address) -> String {
    let address = wallet.to_base58();
    format!("{}...{}", &address[..6], &address[address.len() - 4..])
}

/// The mark and the name of an exchange.
fn exchange(id: Option<&str>) -> (&'static str, &str) {
    let Some(id) = id else { return ("📊", "Unknown") };
    let name = id.to_lowercase();
    let marks =
        [("pump", "💊"), ("raydium", "⚡"), ("meteora", "☄️"), ("orca", "🐋"), ("whirlpool", "🐋"), ("jupiter", "🪐")];
    let mark = marks.iter().find(|(part, _)| name.contains(part)).map_or("📊", |(_, mark)| mark);
    let label = match name.as_str() {
        "pumpswap" | "pump-amm" => "PumpSwap",
        "pumpfun" | "pump" | "pump-fun" => "Pump.fun",
        "orca" | "whirlpool" => "Orca",
        "jupiter" => "Jupiter",
        name if name.starts_with("raydium") => "Raydium AMM",
        name if name.starts_with("meteora") => "Meteora",
        _ => id,
    };
    (mark, label)
}

fn spent(buy: &Buy, sol_usd: Option<f64>) -> String {
    if let Some(lamports) = buy.lamports {
        let sol = amount_number(lamports, 9);
        let value = above_zero(sol_usd).map(|price| format!(" (${})", usd(sol * price))).unwrap_or_default();
        return format!("Spent: {} SOL{value}", copyable(trim_zeros(&to_fixed(sol, 4))));
    }
    let Some(paid) = buy.paid else { return "Spent: Unknown".into() };
    let symbol = buy.symbol.as_ref().map(|symbol| format!(" {}", escape_html(symbol))).unwrap_or_default();
    format!("Spent: {}{symbol}", copyable(&short(paid)))
}

/// The alert in HTML. `ticker` is the name that the chat uses for the token.
pub fn alert(buy: &Buy, ticker: &str, details: &Details, explorer: Network) -> String {
    let pair = details.pair.as_ref();
    let ticker = escape_html(ticker);
    let name = pair.and_then(|pair| pair.name.as_ref()).map_or(ticker.clone(), |name| escape_html(name));
    let (mark, exchange) = exchange(buy.exchange.as_deref().or_else(|| pair?.exchange.as_deref()));
    let quote = buy.symbol.as_deref().or_else(|| pair?.quote.as_deref()).unwrap_or("Unknown");
    let mut lines = vec![
        format!("<b>💰 BUY - {name}</b>"),
        String::new(),
        link(explorer.account_url(&buy.trader.to_base58()), &short_wallet(&buy.trader)),
        spent(buy, details.sol_usd),
        format!("Got: {} {ticker}", copyable(&short(buy.amount))),
        format!("DEX: {mark} {} {}", escape_html(exchange), escape_html(quote)),
    ];
    let price = above_zero(pair.and_then(|pair| pair.price_usd)).map(|price| format!("${}", rate(price)));
    let transaction = explorer.transaction_url(&buy.signature).map(|url| link(Some(url), "[Txn]"));
    let price: Vec<String> = price.into_iter().chain(transaction).collect();
    if !price.is_empty() {
        lines.push(format!("Price: {}", price.join(" | ")));
    }
    if details.is_new_holder == Some(true) {
        lines.push("New Holder!".into());
    }
    if let Some(value) = above_zero(pair.and_then(|pair| pair.market_cap_usd)) {
        lines.push(format!("📈 MarketCap: ${}", short(value)));
    }
    if let Some(percent) = pair.and_then(|pair| pair.change) {
        lines.push(format!("24h: {}", change(percent)));
    }
    if let Some(url) = pair.and_then(|pair| pair.url.clone()) {
        lines.extend([String::new(), format!("🔗 {}", link(Some(url), "DexScreener"))]);
    }
    lines.join("\n")
}

/// The button that opens the swap in a private chat with the bot.
pub fn button(mint: &Address, ticker: &str, bot: Option<&str>) -> InlineKeyboardMarkup {
    let symbol: String =
        ticker.split_whitespace().collect::<String>().to_uppercase().chars().take(MAX_TICKER).collect();
    let label = format!("BUY {}", if symbol.is_empty() { "TOKEN" } else { &symbol });
    match bot {
        Some(bot) => Keyboard::new().url(label, format!("https://t.me/{bot}?start=ba_{mint}")),
        None => Keyboard::new().text(label, format!("buy_alert_{mint}")),
    }
    .build()
}
