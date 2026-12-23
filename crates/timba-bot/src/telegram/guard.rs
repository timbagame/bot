//! Last defense at the Telegram boundary: no diagnostic text in any outgoing payload. The
//! first defense is [`crate::error::UserError`]; this one catches what slips past it.

use std::sync::OnceLock;

use regex::RegexSet;
use serde_json::Value;

use crate::error::GENERIC_ERROR;

const DIAGNOSTIC_KEYS: &[&str] = &["cause", "errormessage", "message", "stack", "status", "statustext"];

/// Text of errors, which people must not see. Services answer with the errors of other languages.
const DIAGNOSTICS: &[&str] = &[
    r"(?i)\b(?:Aggregate|Assertion|Eval|Internal|ProtocolHttp|ProtocolResponse|Range|Reference|Syntax|Type|URI|Zod)?Error\b|\bException\b",
    r"(?im)^\s*(?:at\s+\S|caused by\s*:)",
    r"(?i)(?:file://|/[^\s/:]+/[^\s/:]+\.(?:[cm]?[jt]sx?|rs|py)):\d",
    r#"(?i)\b(?:invalid_type|invalid_union|invalid_value|unrecognized_keys|too_small|too_big)\b|"(?:expected|received|code|path|issues)"\s*:"#,
    r"(?i)\b(?:ECONNABORTED|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ETIMEDOUT|UND_ERR_[A-Z_]+)\b",
    r"(?i)\b(?:HTTP(?:/\d(?:\.\d)?)?\s*|status(?:\s+code)?\s*(?:was|is|of|:|=)?\s*)[1-5]\d\d\b|\b(?:Bad Gateway|Gateway Timeout|Internal Server Error|Service Unavailable|Unauthorized)\b",
    r"(?i)\b(?:request|response|fetch|endpoint)\b[^\n]{0,80}\b(?:failed|failure|invalid|unexpected|unavailable)\b|\b(?:failed|unexpected)\b[^\n]{0,40}\b(?:request|response|status)\b",
    r"(?i)\b(?:transaction simulation failed|custom program error|instruction error|blockhash not found|failed to send transaction|JSON-RPC|RPC (?:request|response|error))\b",
    r"(?i)\bJupiter\b[^\n]{0,100}\b(?:error|failed|failure|invalid|missing|request|response|status)\b|\b(?:failed|error)\b[^\n]{0,80}\bJupiter\b",
    // reqwest, hyper, rustls, rusqlite, serde and panics.
    r"(?i)\berror (?:sending|decoding|trying|reading|for url)\b|\b(?:dns|tls|client|connection|connect) error\b|\binvalid (?:peer )?certificate\b|\b(?:os error|rusqlite|sqlite)\b|\bat line \d+ column \d+\b|\bpanicked at\b|[?&]api[-_]?key=",
];

fn has_diagnostic_key(value: &Value, depth: usize) -> bool {
    if depth > 5 {
        return false;
    }
    match value {
        Value::Object(fields) => fields.iter().any(|(key, value)| {
            DIAGNOSTIC_KEYS.contains(&key.to_lowercase().as_str()) || has_diagnostic_key(value, depth + 1)
        }),
        Value::Array(entries) => entries.iter().any(|entry| has_diagnostic_key(entry, depth + 1)),
        _ => false,
    }
}

pub fn contains_raw_error_details(text: &str) -> bool {
    static PATTERNS: OnceLock<Option<RegexSet>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| RegexSet::new(DIAGNOSTICS).ok());
    // Without its patterns the guard cannot tell, so it lets nothing through.
    patterns.as_ref().is_none_or(|patterns| patterns.is_match(text))
        || serde_json::from_str(text).is_ok_and(|value| has_diagnostic_key(&value, 0))
}

/// Replaces every text in a payload that looks like a diagnostic.
pub fn guard_payload(mut value: Value) -> Value {
    match &mut value {
        Value::String(text) if contains_raw_error_details(text) => *text = GENERIC_ERROR.to_string(),
        Value::Array(entries) => entries.iter_mut().for_each(|entry| *entry = guard_payload(entry.take())),
        Value::Object(fields) => fields.values_mut().for_each(|field| *field = guard_payload(field.take())),
        _ => {}
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_pattern_compiles_and_catches_its_diagnostic() {
        let samples = [
            "TypeError: x is undefined",
            "failed\n  at async run",
            "see /src/utils/game.ts:12",
            "invalid_type for field",
            "connect ECONNREFUSED 127.0.0.1",
            "status code 503",
            "The request to the server failed",
            "Transaction simulation failed",
            "Jupiter quote failed",
            "error sending something",
        ];
        for (index, (pattern, sample)) in DIAGNOSTICS.iter().zip(samples).enumerate() {
            assert!(regex::Regex::new(pattern).unwrap().is_match(sample), "pattern {index}");
            assert!(contains_raw_error_details(sample), "{sample}");
        }
        assert_eq!(DIAGNOSTICS.len(), samples.len());
    }

    #[test]
    fn catches_rust_errors_and_keys() {
        for text in [
            "error sending request for url (https://x)",
            "https://rpc.example/?api-key=abc",
            "expected value at line 1 column 2",
            "database is locked (rusqlite)",
            "client error (Connect)",
            r#"{"a":[{"Stack":1}]}"#,
        ] {
            assert!(contains_raw_error_details(text), "{text}");
        }
    }

    #[test]
    fn keeps_normal_messages() {
        for text in [
            "❌ Not enough SOL to swap this amount and pay fees",
            "🎮 Active games",
            GENERIC_ERROR,
            "<b>Coinflip</b> 10 TIMBA (~$1.20) at 12:30",
            r#"{"a":[{"b":1}]}"#,
            "42",
        ] {
            assert!(!contains_raw_error_details(text), "{text}");
        }
    }

    #[test]
    fn looks_for_keys_five_levels_deep() {
        let rows = |depth| (0..depth).fold(json!({ "stack": 1 }), |inner, _| json!([inner])).to_string();
        let fields = |depth| (0..depth).fold(json!({ "stack": 1 }), |inner, _| json!({ "a": inner })).to_string();
        assert!(contains_raw_error_details(&rows(5)) && contains_raw_error_details(&fields(5)));
        assert!(!contains_raw_error_details(&rows(6)) && !contains_raw_error_details(&fields(6)));
    }

    #[test]
    fn guards_nested_text_and_nothing_else() {
        let payload = json!({ "chat_id": 5, "text": "HTTP 500", "rows": [["ok", "RPC error"]], "none": null });
        assert_eq!(
            guard_payload(payload),
            json!({ "chat_id": 5, "text": GENERIC_ERROR, "rows": [["ok", GENERIC_ERROR]], "none": null })
        );
    }
}
