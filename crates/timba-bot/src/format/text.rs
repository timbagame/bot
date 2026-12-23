//! Token names and other text that strangers choose.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::LazyLock;

use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_runtime::env::js_trim;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

use crate::telegram::harmless;

const MAX_SYMBOL: usize = 10;

pub fn escape_html(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

/// The name of a person, a chat or a token in a message with HTML.
pub fn name_html(name: &str) -> String {
    escape_html(&harmless(name))
}

/// Text that a tap copies.
pub fn copyable(text: &str) -> String {
    format!("<code>{}</code>", escape_html(text))
}

/// `left.localeCompare(right)`: the order of a dictionary, not of the character codes.
pub fn compare(left: &str, right: &str) -> Ordering {
    static ENGLISH: LazyLock<Option<CollatorBorrowed<'static>>> =
        LazyLock::new(|| Collator::try_new(Default::default(), CollatorOptions::default()).ok());
    ENGLISH.as_ref().map_or_else(|| left.cmp(right), |english| english.compare(left, right))
}

/// Characters that change the look of the text around them, or that nobody sees.
/// JavaScript: `[\p{Cc}\p{Cf}]`.
pub(super) fn is_invisible(character: char) -> bool {
    character.is_control()
        || matches!(character,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{890}'..='\u{891}'
            | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'
            | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}')
}

/// Other characters that show nothing. JavaScript: `[\p{Default_Ignorable_Code_Point}\u2800]`
/// without the ones of [`is_invisible`].
pub(super) fn is_blank(character: char) -> bool {
    matches!(character,
        '\u{34f}' | '\u{115f}'..='\u{1160}' | '\u{17b4}'..='\u{17b5}' | '\u{180b}'..='\u{180d}' | '\u{180f}'
        | '\u{2065}' | '\u{2800}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}' | '\u{ffa0}' | '\u{fff0}'..='\u{fff8}'
        | '\u{e0000}' | '\u{e0002}'..='\u{e001f}' | '\u{e0080}'..='\u{e0fff}')
}

/// Keeps `max` characters as a person counts them. Longer text ends in `…`.
fn cut(text: String, max: usize) -> String {
    if text.graphemes(true).nth(max).is_none() {
        return text;
    }
    let mut kept: String = text.graphemes(true).take(max.saturating_sub(1)).collect();
    kept.push('…');
    kept
}

/// The first and last characters of a mint: `So11…1112`.
pub fn short_mint(mint: &str) -> String {
    let mint = js_trim(mint);
    let characters: Vec<char> = mint.chars().collect();
    match characters.as_slice() {
        [] => "TOKEN".into(),
        [a, b, c, d, .., w, x, y, z] if characters.len() > 10 => String::from_iter([a, b, c, d, &'…', w, x, y, z]),
        _ => mint.into(),
    }
}

/// The symbol of a token in one line of up to 10 characters. Without a symbol, the short mint. A
/// message can show it.
pub fn symbol(ticker: &str, mint: &str) -> String {
    let visible: String = ticker.nfkc().filter(|character| !is_invisible(*character)).collect();
    let words = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.is_empty() {
        short_mint(mint)
    } else {
        harmless(&cut(words, MAX_SYMBOL))
    }
}

/// The ticker of a token without a usable name.
pub fn address_ticker(mint: &str) -> String {
    format!("TOKEN_{}", mint.to_uppercase())
}

/// Whether another token has the ticker SOL or WSOL, in any spelling that looks like it. Only the
/// mint of wrapped SOL has these tickers, and `SOL` stands for native SOL in the databases.
pub fn has_ticker_of_sol(ticker: &str, mint: &str) -> bool {
    let visible: String = ticker.chars().filter(|character| !is_blank(*character)).collect();
    let name = symbol(&visible, mint).to_uppercase();
    matches!(name.trim_start_matches('$'), "SOL" | "WSOL") && mint != "SOL" && mint != WRAPPED_SOL_MINT.to_base58()
}

/// The ticker to use for a token that a creator called `ticker`.
pub fn own_ticker(ticker: String, mint: &str) -> String {
    if has_ticker_of_sol(&ticker, mint) {
        address_ticker(mint)
    } else {
        ticker
    }
}

/// The symbols of a list of tickers and mints. Equal symbols also show their mint.
pub fn symbols(tokens: &[(&str, &str)]) -> Vec<String> {
    let names: Vec<String> = tokens.iter().map(|(ticker, mint)| symbol(ticker, mint)).collect();
    let mut counts = HashMap::<&str, usize>::new();
    for name in &names {
        *counts.entry(name).or_default() += 1;
    }
    let is_unique = |name: &str| counts.get(name) == Some(&1);
    let label = |(name, (_, mint)): (&String, &(&str, &str))| match is_unique(name) {
        true => name.clone(),
        false => format!("{name} ({})", short_mint(mint)),
    };
    names.iter().zip(tokens).map(label).collect()
}

/// Text without invisible characters, cut after `max` characters.
pub fn truncate(text: &str, max: usize) -> String {
    let visible: String = text.chars().filter(|character| !is_invisible(*character)).collect();
    cut(js_trim(&visible).into(), max)
}
