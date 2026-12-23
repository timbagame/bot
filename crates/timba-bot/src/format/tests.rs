//! Compares every function with what the TypeScript bot wrote, see `fixtures/format`.

use std::cmp::Ordering;

use chrono::Utc;
use serde_json::Value;

use super::text::{is_blank, is_invisible};
use super::time::{date_in, short_date_in};
use super::*;
use crate::testing::{section, ERROR_SHOWN};

fn rows(name: &str) -> Vec<Value> {
    section(include_str!("../../fixtures/format/format.json"), name)
}

fn float(bits: &Value) -> f64 {
    f64::from_bits(u64::from_str_radix(bits.as_str().unwrap(), 16).unwrap())
}

fn size(value: &Value) -> usize {
    value.as_u64().unwrap() as usize
}

#[test]
fn numbers_match_javascript() {
    for row in rows("numbers") {
        let value = float(&row[0]);
        assert_eq!(number(value), row[1], "number {value:e}");
        assert_eq!(to_fixed(value, size(&row[2])), row[3], "to_fixed {value:e}");
        assert_eq!(localized(value, size(&row[4]), size(&row[5])), row[6], "localized {value:e} {row}");
        assert_eq!(token_amount(value, size(&row[7]) as u8), row[8], "token_amount {value:e} {row}");
        assert_eq!(usd(value), row[9], "usd {value:e}");
        assert_eq!(signed_percent(value), row[10], "signed_percent {value:e}");
        assert_eq!(rate(value), row[11], "rate {value:e}");
        if let Some(expected) = row[12].as_str() {
            assert_eq!(compact_amount(value), expected, "compact_amount {value:e}");
        }
    }
}

#[test]
fn a_tiny_amount_has_at_most_100_places() {
    assert_eq!(compact_amount(1e-99), format!("0.{}1", "0".repeat(98)));
    assert_eq!(compact_amount(1e-100), "1e-100");
}

#[test]
fn integers_have_grouped_thousands() {
    let text = [0, 12, 999, 1000, 123_456, u64::MAX].map(grouped);
    assert_eq!(text, ["0", "12", "999", "1,000", "123,456", "18,446,744,073,709,551,615"]);
}

#[test]
fn amounts_match_typescript() {
    for row in rows("amounts") {
        let (raw, decimals) = (row[0].as_str().unwrap().parse().unwrap(), size(&row[1]) as u8);
        assert_eq!(amount(raw, decimals), row[2]);
        assert_eq!(amount_number(raw, decimals), float(&row[3]), "{row}");
    }
}

#[test]
fn short_amounts_match_typescript() {
    for row in rows("compact") {
        assert_eq!(compact(row[0].as_str().unwrap()), row[1], "{row}");
    }
    for row in rows("trimmed") {
        assert_eq!(trim_zeros(row[0].as_str().unwrap()), row[1], "{row}");
    }
}

#[test]
fn dollars_in_a_list_are_short() {
    for (value, text) in [
        (0.0, "$0.00"),
        (0.005, "$0.01"),
        (21.0, "$21.00"),
        (999.99, "$999.99"),
        (1000.0, "$1.0k"),
        (1549.0, "$1.5k"),
        (9_999.0, "$10.0k"),
        (10_000.0, "$10k"),
        (25_499.0, "$25k"),
        (1_234_567.0, "$1235k"),
    ] {
        assert_eq!(compact_usd(value), text, "{value}");
    }
}

#[test]
fn a_name_is_no_leaked_error() {
    assert_eq!(name_html("<Ana & Bob>"), "&lt;Ana &amp; Bob&gt;");
    assert_eq!(name_html("ERROR"), ERROR_SHOWN);
    assert_eq!(symbol("ERROR", "mint"), ERROR_SHOWN);
    // The length counts before the invisible characters.
    assert_eq!(symbol("ERRORERROR", "mint").replace('\u{2060}', ""), "ERRORERROR");
}

#[test]
fn an_exact_amount_hides_no_digit() {
    for (amount, shown) in [
        ("0", "0"),
        ("0.50", "0.5"),
        ("7.00", "7"),
        ("999", "999"),
        ("999.999999999999999999", "999.999999999999999999"),
        ("1000", "1k"),
        ("1000.000000001", "1,000.000000001"),
        ("1001", "1,001"),
        ("1250", "1,250"),
        ("1299.99", "1,299.99"),
        ("1500.0", "1.5k"),
        ("10000", "10k"),
        ("123400", "123.4k"),
        ("999999", "999,999"),
        ("1000000", "1M"),
        ("1050000", "1,050,000"),
        ("2500000000", "2.5B"),
        ("3000000000000", "3T"),
        ("18000000000000000000", "18E"),
        ("5000000000000000000000", "5,000,000,000,000,000,000,000"),
    ] {
        assert_eq!(exact(amount), shown);
    }
}

#[test]
fn times_match_typescript() {
    for row in rows("durations") {
        assert_eq!(duration(row[0].as_i64().unwrap()), row[1]);
    }
    for row in rows("dates") {
        let ms = row[0].as_i64().unwrap();
        assert_eq!(date_in(&Utc, ms), row[1]);
        assert_eq!(short_date_in(&Utc, ms), row[2]);
    }
    assert_eq!(date(i64::MAX), "Invalid Date");
    assert_eq!(short_date(i64::MAX), "Invalid Date");
}

#[test]
fn names_match_typescript() {
    for row in rows("symbols") {
        let pairs: Vec<(String, String)> = serde_json::from_value(row[0].clone()).unwrap();
        let tokens: Vec<(&str, &str)> = pairs.iter().map(|(ticker, mint)| (ticker.as_str(), mint.as_str())).collect();
        assert_eq!(Value::from(symbols(&tokens)), row[1], "{row}");
    }
    for row in rows("truncated") {
        assert_eq!(truncate(row[0].as_str().unwrap(), size(&row[1])), row[2], "{row}");
    }
    for row in rows("escaped") {
        let text = row[0].as_str().unwrap();
        assert_eq!(escape_html(text), row[1]);
        assert_eq!(copyable(text), format!("<code>{}</code>", row[1].as_str().unwrap()));
    }
}

#[test]
fn sorting_matches_javascript() {
    for row in rows("compared") {
        let expected = [Ordering::Less, Ordering::Equal, Ordering::Greater][(row[2].as_i64().unwrap() + 1) as usize];
        assert_eq!(compare(row[0].as_str().unwrap(), row[1].as_str().unwrap()), expected, "{row}");
    }
}

#[test]
fn invisible_characters_match_javascript() {
    let expected: Vec<u32> = serde_json::from_value(rows("invisible")[0].clone()).unwrap();
    let ours: Vec<u32> = ('\0'..=char::MAX).filter(|character| is_invisible(*character)).map(u32::from).collect();
    assert_eq!(ours, expected);
}

#[test]
fn blank_characters_match_javascript() {
    let ranges: Vec<(u32, u32)> = rows("blank").into_iter().map(|row| serde_json::from_value(row).unwrap()).collect();
    let expected: Vec<u32> = ranges.into_iter().flat_map(|(first, last)| first..=last).collect();
    let is_only_blank = |character: &char| is_blank(*character) && !is_invisible(*character);
    let ours: Vec<u32> = ('\0'..=char::MAX).filter(is_only_blank).map(u32::from).collect();
    assert_eq!(ours, expected);
}

#[test]
fn only_sol_has_the_tickers_of_sol() {
    const SOL: &str = "So11111111111111111111111111111111111111112";
    const OTHER: &str = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
    let copies =
        ["SOL", " wsol ", "$Sol", "$WSOL", "S\u{200b}OL", "S\u{fe0f}O\u{3164}L\u{2800}", "\u{ffa0}$SOL", "ＳＯＬ"];
    for name in copies {
        assert_eq!(own_ticker(name.into(), OTHER), "TOKEN_4VJ9JU1BJJE96FWSJKVHSMMFADCG4GPZQFF4P3BKLKI", "{name}");
        for mint in [SOL, "SOL"] {
            assert_eq!(own_ticker(name.into(), mint), name);
        }
    }
    for name in ["", "SOLAR", "S OL", "SOL2", "$", "stSOL", "S-OL"] {
        assert_eq!(own_ticker(name.into(), OTHER), name);
    }
}
