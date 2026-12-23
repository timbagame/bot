//! Token amounts, dollars, rates and percentages.

use timba_protocol::amounts::format_token_amount;
use timba_runtime::env::js_trim;

use super::number::{group, localized, number, round, to_fixed};

/// One for each step of a thousand.
const SUFFIXES: [char; 6] = ['k', 'M', 'B', 'T', 'P', 'E'];

/// An amount of base units with every digit it has: `1500000` with 6 decimals is `1.5`.
pub fn amount(raw: u64, decimals: u8) -> String {
    // Only more than 255 decimals are an error.
    format_token_amount(raw.into(), decimals.into()).unwrap_or_default()
}

/// The same as a number, rounded to 12 places. For prices and for text that shows rounded
/// amounts, never for a payment.
pub fn amount_number(raw: u64, decimals: u8) -> f64 {
    round(&amount(raw, decimals), 12).parse().unwrap_or(0.0)
}

/// A token amount with grouped thousands and up to 6 places: `1,234.50`.
pub fn token_amount(value: f64, decimals: u8) -> String {
    if !value.is_finite() {
        return "0".into();
    }
    let places = decimals.min(6).into();
    localized(value, if value.fract() == 0.0 { 0 } else { places }, places)
}

/// Shortens an amount to `1.2k`, `3M` and so on, always rounded down. Below 1000 it keeps up
/// to 6 places. Other text stays as it is.
pub fn compact(text: &str) -> String {
    let normalized = text.replace(',', "");
    let normalized = js_trim(&normalized);
    let value = if normalized.is_empty() { 0.0 } else { normalized.parse().unwrap_or(f64::NAN) };
    if !value.is_finite() {
        return text.into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let mut size = value.abs();
    let mut suffix = None;
    for next in SUFFIXES {
        if size < 1000.0 {
            break;
        }
        size /= 1000.0;
        suffix = Some(next);
    }
    let Some(suffix) = suffix else {
        let fraction = normalized.split('.').nth(1).unwrap_or_default().trim_end_matches('0');
        let places = fraction.len().min(6);
        if places > 0 {
            return token_amount(value, places as u8);
        }
        return format!("{sign}{}", localized(size.trunc(), 0, 0));
    };
    let tenths = (size * 10.0).floor() / 10.0;
    format!("{sign}{}{suffix}", trim_zeros(&to_fixed(tenths, 1)))
}

/// An amount that someone pays, with every digit that it has: `1,299.99`. It is short only when that
/// hides nothing: `1k`, `1.5k`. `text` is digits with at most one point.
pub fn exact(text: &str) -> String {
    let text = trim_zeros(text);
    if let Some((whole, fraction)) = text.split_once('.') {
        return format!("{}.{fraction}", group(whole));
    }
    let thousands = text.len().saturating_sub(1) / 3;
    let (head, tail) = text.split_at_checked(text.len() - 3 * thousands).unwrap_or((text, ""));
    let tail = tail.trim_end_matches('0');
    match thousands.checked_sub(1).and_then(|index| SUFFIXES.get(index)) {
        Some(suffix) if tail.is_empty() => format!("{head}{suffix}"),
        Some(suffix) if tail.len() == 1 => format!("{head}.{tail}{suffix}"),
        _ => group(text),
    }
}

/// Shortens an amount for a list: `151.1k`, `14k`, `25`, `1.5`, `0.05`.
pub fn compact_amount(value: f64) -> String {
    let whole = |value: f64| number(value.round());
    let short = |value: f64| if value >= 10.0 { whole(value) } else { to_fixed(value, 1) };
    if value >= 1e6 {
        return format!("{}M", short(value / 1e6));
    }
    if value >= 1e3 {
        return format!("{}k", short(value / 1e3));
    }
    if value > 0.0 && value < 1.0 {
        // One place would show 0.05 as 0.1, so a small amount keeps two digits that count.
        let places = 1.0 - value.log10().floor();
        if places > 100.0 {
            return number(format!("{value:.1e}").parse().unwrap_or(value));
        }
        let text = to_fixed(value, places as usize);
        // 0.996 rounds up to 1.00, which is one place too many.
        if text.starts_with('0') {
            return text.trim_end_matches('0').into();
        }
    }
    short(value)
}

/// Dollars without the sign: `1,234.5`. A value that is not finite counts as zero.
pub fn usd(value: f64) -> String {
    localized(if value.is_finite() { value } else { 0.0 }, 0, 2)
}

/// Dollars in a list: `$21.00`, `$1.5k`, `$25k`.
pub fn compact_usd(value: f64) -> String {
    let thousands = value / 1000.0;
    match thousands {
        10.0.. => format!("${}k", to_fixed(thousands.round(), 0)),
        1.0.. => format!("${}k", to_fixed(thousands, 1)),
        _ => format!("${}", to_fixed(value, 2)),
    }
}

/// Removes the zeros at the end of a fraction. Other digits stay.
pub fn trim_zeros(value: &str) -> &str {
    if value.contains('.') && !value.contains('e') {
        value.trim_end_matches('0').trim_end_matches('.')
    } else {
        value
    }
}

/// A ratio as a percentage with its sign: `0.125` is `+12.5%`.
pub fn signed_percent(ratio: f64) -> String {
    if !ratio.is_finite() || ratio == 0.0 {
        return "0%".into();
    }
    let sign = if ratio.is_sign_negative() { "-" } else { "+" };
    let percent = ratio.abs() * 100.0;
    if percent.is_infinite() {
        let scientific = format!("{:e}", ratio.abs());
        let (digits, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
        return format!("{sign}{digits}e+{}%", exponent.parse::<u32>().unwrap_or(0) + 2);
    }
    let places = if percent >= 10.0 { 1 } else { 2 };
    format!("{sign}{}%", trim_zeros(&to_fixed(percent, places)))
}

/// A price or an exchange rate. A smaller rate gets more places.
pub fn rate(value: f64) -> String {
    if !value.is_finite() || value <= 0.0 {
        return "0".into();
    }
    let places = [(1e-2, 4), (1e-4, 6), (1e-6, 8), (1e-8, 10), (1e-12, 12)];
    match places.into_iter().find(|(minimum, _)| value >= *minimum) {
        Some((_, places)) => trim_zeros(&to_fixed(value, places)).into(),
        None => format!("{value:.2e}"),
    }
}
