//! What a faucet message shows.

use frankenstein::types::{InlineKeyboardButton, InlineKeyboardMarkup};

use crate::format::{self, escape_html};
use crate::store::faucets::{Collector, Faucet, FaucetStatus, Progress};
use crate::telegram::Outgoing;
use crate::tokens::Amount;
use crate::wallet::sol_text;

const VISIBLE_COLLECTORS: usize = 20;
pub const USAGE: &str = "Usage: <code>/faucet &lt;amount&gt; [USD|TOKEN] [users]</code>";
const EXAMPLES: &str =
    "Examples: <code>/faucet $1 4</code>, <code>/faucet 1 USD 4</code>, <code>/faucet 1 TIMBA 4</code>";

pub fn help() -> String {
    format!("{USAGE}\n{EXAMPLES}")
}

/// The share of one person. `typed` is the amount as the creator wrote it, which can be dollars.
pub fn share(typed: &str, amount: &Amount) -> String {
    match amount.usd_price {
        Some(_) => format!("${} worth of {}", typed.trim_matches('$'), amount.token.ticker),
        None => amount.text(),
    }
}

/// An amount with every digit and grouped thousands: `1,234.5`.
fn grouped(raw: u64, decimals: u8) -> String {
    let exact = format::amount(raw, decimals);
    let (whole, fraction) = exact.split_once('.').map_or((exact.as_str(), None), |(whole, rest)| (whole, Some(rest)));
    let whole = whole.parse().map_or_else(|_| whole.into(), format::grouped);
    fraction.map_or(whole.clone(), |fraction| format!("{whole}.{fraction}"))
}

fn progress_bar(paid: u32, max: u32) -> String {
    let cells = max.clamp(4, 16);
    // Rounds halves up.
    let filled = (2 * paid * cells + max).checked_div(2 * max).unwrap_or(0).min(cells);
    format!("{}{}", "🟩".repeat(filled as usize), "⬜".repeat((cells - filled) as usize))
}

fn collector(person: &Collector) -> String {
    let id = person.telegram_id;
    let name = person.display_name.clone().unwrap_or_else(|| format!("User {id}"));
    format!("<a href=\"tg://user?id={id}\">{}</a>", escape_html(&name))
}

fn collectors(people: &[Collector]) -> Option<String> {
    let visible: Vec<String> = people.iter().take(VISIBLE_COLLECTORS).map(collector).collect();
    let more = match people.len().saturating_sub(VISIBLE_COLLECTORS) {
        0 => String::new(),
        more => format!(", +{more} more"),
    };
    (!visible.is_empty()).then(|| format!("Collectors: {}{more}", visible.join(", ")))
}

fn keyboard(faucet: &Faucet) -> InlineKeyboardMarkup {
    let button = |text: &str, action: &str| {
        let data = format!("faucet:{action}:{}", faucet.id);
        InlineKeyboardButton::builder().text(text).callback_data(data).build()
    };
    let rows = match faucet.status {
        FaucetStatus::Active => vec![vec![button("✅ Collect", "claim"), button("🚫 Cancel", "cancel")]],
        _ => Vec::new(),
    };
    InlineKeyboardMarkup::builder().inline_keyboard(rows).build()
}

pub fn message(progress: &Progress) -> Outgoing {
    let Progress { faucet, paid_claims: paid, collectors: people } = progress;
    let open = if faucet.status == FaucetStatus::Empty { 0 } else { faucet.max_claims.saturating_sub(*paid) };
    // A faucet promises at most `MAX_GAME_AMOUNT`.
    let sum = |claims: u32| grouped(faucet.amount_per_claim.saturating_mul(claims.into()), faucet.decimals);
    let mut lines = vec![
        format!("🚰 <b>Collect {}</b>", escape_html(&faucet.display_amount)),
        String::new(),
        format!("Remaining: <b>{}/{} {}</b>", sum(open), sum(faucet.max_claims), escape_html(&faucet.token_ticker)),
        format!("Collected by: <b>{paid}/{} users</b>", faucet.max_claims),
    ];
    lines.extend(collectors(people));
    lines.push(progress_bar(*paid, faucet.max_claims));
    let end = match faucet.status {
        FaucetStatus::Active => None,
        FaucetStatus::Completed => Some("✅ Completed"),
        FaucetStatus::Cancelled => Some("🚫 Cancelled"),
        FaucetStatus::Expired => Some("⌛ Expired"),
        FaucetStatus::Empty => Some("🚰 Empty"),
    };
    lines.extend(end.into_iter().flat_map(|end| [String::new(), end.into()]));
    Outgoing::html(lines.join("\n")).keyboard(keyboard(faucet))
}

/// For everyone in the chat, because nobody can collect any more.
pub fn empty(faucet: &Faucet) -> Outgoing {
    let ticker = escape_html(&faucet.token_ticker);
    Outgoing::html(format!("🚰 This faucet is empty. The creator no longer has enough {ticker}."))
}

/// For a person whose wallet would have less SOL than the network allows. `missing` is in lamports.
pub fn wallet_needs_sol(missing: u64) -> String {
    let missing = sol_text(missing);
    format!("💰 This share is too small for your wallet. Add {missing} SOL to it with /deposit, then collect again.")
}

/// For the person who collected.
pub fn collected(faucet: &Faucet) -> Outgoing {
    let creator = faucet.creator_display_name.as_deref().unwrap_or("the faucet creator");
    Outgoing::html(format!(
        "🚰 You collected <b>{}</b> from <b>{}</b>.",
        escape_html(&faucet.display_amount),
        escape_html(creator)
    ))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    const FIXTURE: &str = include_str!("../../../../fixtures/faucets/messages.json");

    #[test]
    fn messages_look_like_those_of_typescript() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let names = fixture["names"].as_array().unwrap();
        for (index, row) in fixture["rows"].as_array().unwrap().iter().enumerate() {
            let text = |key: &str| row[key].as_str().unwrap().to_string();
            let number = |key: &str| u32::try_from(row[key].as_u64().unwrap()).unwrap();
            let collector = |index: usize| Collector {
                telegram_id: 700 + index as u64,
                display_name: names[index % names.len()].as_str().map(str::to_string),
            };
            let faucet = Faucet {
                id: index as i64 + 1,
                creator_id: 7,
                chat_id: -100,
                message_id: Some(5),
                creator_display_name: None,
                token_mint: String::new(),
                token_ticker: text("ticker"),
                decimals: number("decimals") as u8,
                is_sol: false,
                amount_per_claim: row["amount"].as_u64().unwrap(),
                max_claims: number("claims"),
                display_amount: text("display"),
                status: FaucetStatus::parse(&text("status")).unwrap(),
                created_at: 0,
                expires_at: 0,
            };
            assert_eq!(json!(keyboard(&faucet))["inline_keyboard"], row["keyboard"]);
            let paid_claims = number("paid");
            let collectors = (0..paid_claims as usize).map(collector).collect();
            assert_eq!(message(&Progress { faucet, paid_claims, collectors }).text, text("text"));
        }
    }
}
