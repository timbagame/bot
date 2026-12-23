//! Last defense at the Telegram boundary: no diagnostic text in any outgoing payload. The
//! first defense is [`crate::error::UserError`]; this one catches what slips past it.

use std::borrow::Cow;
use std::sync::OnceLock;

use regex::RegexSet;
use serde_json::Value;

use crate::error::GENERIC_ERROR;

/// Nobody sees this character, and it keeps the letters around it on one line.
pub const WORD_JOINER: char = '\u{2060}';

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

/// The border of a word, as in the JavaScript rules that these patterns come from. With the letters
/// of all languages, a text with one `é` takes hundreds of times longer.
const WORD_BORDER: &str = r"(?-u:\b)";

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

/// An `@username` is a name, whatever it says. Word joiners can follow the `@`: one from
/// [`super::display::without_mention`], and those that somebody copied.
fn without_usernames(text: &str) -> Cow<'_, str> {
    if !text.contains('@') {
        return text.into();
    }
    let mut parts = text.split('@');
    let first = parts.next().unwrap_or_default().to_string();
    let rest = |part: &str| {
        let part = part.trim_start_matches(WORD_JOINER);
        format!("@{}", part.trim_start_matches(|character: char| character.is_ascii_alphanumeric() || character == '_'))
    };
    parts.fold(first, |kept, part| kept + &rest(part)).into()
}

fn diagnostics() -> impl Iterator<Item = String> {
    DIAGNOSTICS.iter().map(|pattern| pattern.replace(r"\b", WORD_BORDER))
}

fn contains_raw_error_details(text: &str) -> bool {
    static PATTERNS: OnceLock<Option<RegexSet>> = OnceLock::new();
    let text = &without_usernames(text);
    let patterns = PATTERNS.get_or_init(|| RegexSet::new(diagnostics()).ok());
    // Without its patterns the guard cannot tell, so it lets nothing through.
    patterns.as_ref().is_none_or(|patterns| patterns.is_match(text))
        || serde_json::from_str(text).is_ok_and(|value| has_diagnostic_key(&value, 0))
}

/// The name of a person, a chat or a token as a message can show it. The guard replaces a whole
/// message for a word like "Error" in it. It cannot read a name with word joiners between the
/// letters, and people see the same name.
pub fn harmless(name: &str) -> String {
    // The text around a name counts too, as in "STATUS: 500", or in a link to "x/b.rs:1".
    let around = format!(
        "{name}: 500\n{name} 500\n/a/{name}:5\n{name} failed {name}\nrequest {name}\nJupiter {name}\n\
         <a href=\"https://a/b/c\">{name}</a>"
    );
    if !contains_raw_error_details(name) && !contains_raw_error_details(&around) {
        return name.into();
    }
    let mut joined = String::with_capacity(name.len());
    let mut characters = name.chars().peekable();
    while let Some(character) = characters.next() {
        joined.push(character);
        // Every diagnostic has a word, so the numbers stay as they are. People copy them.
        if character.is_alphabetic() && characters.peek().is_some_and(|next| next.is_alphabetic()) {
            joined.push(WORD_JOINER);
        }
    }
    joined
}

/// The name that [`harmless`] got. People copy tickers from messages.
pub fn without_joiners(name: &str) -> String {
    name.replace(WORD_JOINER, "")
}

/// Replaces every text in a payload that looks like a diagnostic. Nobody reads the data of a
/// button, and the bot needs it back as it was.
pub fn guard_payload(mut value: Value) -> Value {
    match &mut value {
        Value::String(text) if contains_raw_error_details(text) => *text = GENERIC_ERROR.to_string(),
        Value::Array(entries) => entries.iter_mut().for_each(|entry| *entry = guard_payload(entry.take())),
        Value::Object(fields) => {
            let shown = fields.iter_mut().filter(|(key, _)| *key != "callback_data");
            shown.for_each(|(_, field)| *field = guard_payload(field.take()));
        }
        _ => {}
    }
    value
}

#[cfg(test)]
mod tests {
    use super::super::display::without_mention;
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
        for (index, (pattern, sample)) in diagnostics().zip(samples).enumerate() {
            assert!(regex::Regex::new(&pattern).unwrap().is_match(sample), "pattern {index}");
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
            "Falló: éTypeError",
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
            "Tip of 1 SOL to @error sent",
            "1. 🥇 <b>@\u{2060}Exception</b>\n+$5.00",
            "@bad_status 500",
        ] {
            assert!(!contains_raw_error_details(text), "{text}");
        }
    }

    #[test]
    fn a_username_hides_no_diagnostic_next_to_it() {
        for text in ["Tip to @error: TypeError", "TypeError @ana", "failed\n  at @settle (x)", "@", "@ana@ error"] {
            assert_eq!(contains_raw_error_details(text), text != "@", "{text}");
        }
    }

    #[test]
    fn a_name_like_an_error_looks_the_same_and_passes() {
        assert_eq!(harmless("Error 404"), "E\u{2060}r\u{2060}r\u{2060}o\u{2060}r 404", "people copy numbers");
        assert_eq!(harmless("too_big"), "t\u{2060}o\u{2060}o_b\u{2060}i\u{2060}g");
        assert_eq!(harmless("x/b.rs:1"), "x/b.r\u{2060}s:1");
        assert_eq!(harmless("ñError"), "ñ\u{2060}E\u{2060}r\u{2060}r\u{2060}o\u{2060}r");
        for name in ["", "Ana", "Terror", "@error", "Error_x", "SOL", "status_1", "José", "Иван"] {
            assert_eq!(harmless(name), name);
        }
    }

    /// The messages of the bot around a name.
    const SENTENCES: &[&str] = &[
        "{}",
        "{}: 500",
        "{} (5)",
        "1. 🥇 <b>{}</b> $1.0k • 3 tips",
        "Got: <code>5</code> {}\nDEX: 🪐 Jupiter {}",
        "❌ Not enough {}. The request needs more {}.",
        "🔍 <b>Looking up token…</b>\n\n<b>Input:</b> {}\n\n{}",
        "Failed to send {}",
        "{} vs []",
        "99. {}\n100. []\nStatus: ▰▰▱ Ready",
        "Waiting for {} and [] to accept\n{}",
        "Tip of 1 SOL to <a href=\"tg://user?id=7\">{}</a>",
        "Collectors: <a href=\"tg://user?id=7\">[]</a>, <a href=\"tg://user?id=8\">{}</a>",
        "<b>{}</b>/{}:5",
    ];

    const SAMPLES: &[&str] = &[
        "Ana",
        "Error",
        "exception",
        "at",
        "caused by: x",
        "caused by",
        "/src/a.ts:1",
        "x/b.rs:1",
        "b.py:1",
        "x/b.js",
        "too_small",
        "\"code\":",
        "ECONNRESET",
        "UND_ERR_A",
        "HTTP",
        "HTTP 500",
        "Status",
        "status code was",
        "Unauthorized",
        "bad gateway",
        "failed",
        "request",
        "response",
        "endpoint",
        "invalid",
        "unexpected",
        "unavailable",
        "RPC error",
        "Jupiter",
        "missing",
        "dns error",
        "os error",
        "?api-key=1",
        "{\"stack\":1}",
        "re\u{17f}ponse",
        "éError",
        "failedñ",
        // The name that somebody copied from a list, with one more letter that nobody sees.
        "@\u{2060}Error",
        "@\u{2060}\u{2060}Error",
        "@\u{200b}Error",
    ];

    proptest::proptest! {
        #[test]
        fn no_name_hides_the_message_around_it(
            sample in proptest::sample::select(SAMPLES),
            other in proptest::sample::select(SAMPLES),
            before in "[a-z ]{0,3}",
            after in "[ a-z0-9.:]{0,3}",
            sentence in proptest::sample::select(SENTENCES),
        ) {
            let name = format!("{before}{sample}{after}");
            let shown = harmless(&name);
            proptest::prop_assert_eq!(without_joiners(&shown), without_joiners(&name));
            for quiet in [String::clone, |name: &String| without_mention(name)] {
                let message = sentence.replace("{}", &quiet(&shown)).replace("[]", &harmless(other));
                proptest::prop_assert!(!contains_raw_error_details(&message), "{:?}", message);
            }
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
        let button = |text: &str| json!([{ "text": text, "callback_data": "public_page:0:*:ERROR" }]);
        assert_eq!(guard_payload(button("ERROR")), button(GENERIC_ERROR));
    }
}
