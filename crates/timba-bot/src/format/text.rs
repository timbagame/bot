//! Token names and other text that strangers choose.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::LazyLock;

use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use timba_runtime::env::js_trim;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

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

/// Text that a tap copies.
pub fn copyable(text: &str) -> String {
    format!("<code>{}</code>", escape_html(text))
}

/// `left.localeCompare(right)`: the order of a dictionary, not of the character codes.
pub fn compare(left: &str, right: &str) -> Ordering {
    static ENGLISH: LazyLock<Option<CollatorBorrowed<'static>>> =
        LazyLock::new(|| Collator::try_new(Default::default(), CollatorOptions::default()).ok());
    match &*ENGLISH {
        Some(english) => english.compare(left, right),
        None => left.cmp(right),
    }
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

/// The symbol of a token in one line of up to 10 characters. Without a symbol, the short mint.
pub fn symbol(ticker: &str, mint: &str) -> String {
    let visible: String = ticker.nfkc().filter(|character| !is_invisible(*character)).collect();
    let words = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.is_empty() {
        short_mint(mint)
    } else {
        cut(words, MAX_SYMBOL)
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
