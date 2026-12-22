//! Checks who opened the mini app, from the data that Telegram signs.

use std::collections::BTreeMap;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::Value;
use timba_protocol::schema::is_js_whitespace;
use unicode_normalization::UnicodeNormalization;

const MAX_LENGTH: usize = 16_384;
/// Clocks can differ by this many seconds.
const MAX_SKEW: i64 = 30;
const NAME_LENGTH: usize = 24;
/// The largest integer that JavaScript, and so Telegram, promises to keep exact.
const MAX_ID: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Visitor {
    pub id: u64,
    /// `@username`, else the first name. Empty when they have neither.
    pub name: String,
}

/// The visitor that Telegram names, or `None` for data that is forged, broken or older than
/// `max_age` seconds. `now` is in Unix seconds.
pub fn verify(raw: &str, bot_id: u64, now: i64, max_age: i64, key: &[u8; 32]) -> Option<Visitor> {
    if raw.encode_utf16().count() > MAX_LENGTH || has_broken_escape(raw) {
        return None;
    }
    let mut fields = BTreeMap::new();
    for (name, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        let is_name = !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
        // With a line break, one field could pass for two in the signed text.
        if !is_name || value.contains(['\r', '\n', '\0']) || fields.insert(name, value).is_some() {
            return None;
        }
    }
    let signature = fields.remove("signature")?;
    // Made with the bot token, for servers that know it.
    fields.remove("hash");
    let signed: Vec<_> = fields.iter().map(|(name, value)| format!("{name}={value}")).collect();
    let signed = format!("{bot_id}:WebAppData\n{}", signed.join("\n"));
    let signature = URL_SAFE_NO_PAD.decode(signature.strip_suffix("==").unwrap_or(&signature)).ok()?;
    let signature = Signature::from_slice(&signature).ok()?;
    VerifyingKey::from_bytes(key).ok()?.verify_strict(signed.as_bytes(), &signature).ok()?;

    let signed_at: i64 = fields.get("auth_date")?.parse().ok()?;
    let age = now.checked_sub(signed_at)?;
    if signed_at <= 0 || age > max_age || age < -MAX_SKEW {
        return None;
    }
    let user: Value = serde_json::from_str(fields.get("user")?).ok()?;
    let id = user.get("id")?.as_u64().filter(|id| (1..=MAX_ID).contains(id))?;
    let is_bot = user.get("is_bot").is_some_and(|is_bot| *is_bot != Value::Bool(false));
    (!is_bot).then(|| Visitor { id, name: display_name(&user) })
}

/// Whether a `%` does not start a valid escape, which parsers read in different ways.
fn has_broken_escape(raw: &str) -> bool {
    raw.split('%').skip(1).any(|after| !after.bytes().take(2).filter(u8::is_ascii_hexdigit).count().eq(&2))
}

fn display_name(user: &Value) -> String {
    let text = |key: &str| user.get(key).and_then(Value::as_str).unwrap_or_default();
    let username = text("username");
    if (1..=32).contains(&username.len()) && username.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') {
        return format!("@{username}");
    }
    let visible: String =
        text("first_name").nfc().filter(|character| *character != '@' && !is_invisible(*character)).collect();
    visible.trim_matches(is_js_whitespace).chars().take(NAME_LENGTH).collect()
}

/// Control, format, private and unassigned characters, which can hide or reorder text.
fn is_invisible(character: char) -> bool {
    static OTHER: std::sync::LazyLock<Option<regex::Regex>> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^\p{C}$").ok());
    let mut buffer = [0; 4];
    let text = character.encode_utf8(&mut buffer);
    OTHER.as_ref().is_none_or(|other| other.is_match(text))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    const NOW: i64 = 1_797_600_000;
    const BOT: u64 = 99;

    fn signer() -> SigningKey {
        SigningKey::from_bytes(&[7; 32])
    }

    pub(in crate::wrapped) fn key() -> [u8; 32] {
        signer().verifying_key().to_bytes()
    }

    /// Fields with a valid signature, as the mini app sends them.
    pub(in crate::wrapped) fn signed(fields: &[(&str, &str)]) -> String {
        let mut sorted = fields.to_vec();
        sorted.sort();
        let lines: Vec<_> = sorted.iter().map(|(name, value)| format!("{name}={value}")).collect();
        let signature = signer().sign(format!("{BOT}:WebAppData\n{}", lines.join("\n")).as_bytes());
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("signature", &URL_SAFE_NO_PAD.encode(signature.to_bytes()));
        query.extend_pairs(fields).finish()
    }

    pub(in crate::wrapped) fn launch(user: Value, signed_at: i64) -> String {
        signed(&[("query_id", "q"), ("user", &user.to_string()), ("auth_date", &signed_at.to_string())])
    }

    fn check(raw: &str) -> Option<Visitor> {
        verify(raw, BOT, NOW, 300, &key())
    }

    #[test]
    fn telegram_names_the_visitor() {
        let raw = launch(json!({ "id": 42, "username": "alice_1", "first_name": "Alice", "is_bot": false }), NOW);
        let alice = Some(Visitor { id: 42, name: "@alice_1".into() });
        assert_eq!(check(&raw), alice);
        assert_eq!(check(&format!("{raw}&hash=deadbeef")), alice, "nobody signs the hash");
        let padded = raw.replacen('&', "%3D%3D&", 1);
        assert_eq!(check(&padded), alice);
        assert_eq!(verify(&raw, BOT + 1, NOW, 300, &key()), None, "another bot");
        assert_eq!(verify(&raw, BOT, NOW, 300, &super::super::TELEGRAM_KEY), None, "not signed by Telegram");
        assert_eq!(verify(&raw, BOT, NOW, 300, &[2; 32]), None);
        assert_eq!(check(&raw.replace("alice_1", "alice_2")), None);
        assert!(VerifyingKey::from_bytes(&super::super::TELEGRAM_KEY).is_ok());
    }

    #[test]
    fn a_launch_is_valid_for_a_short_time() {
        let raw = launch(json!({ "id": 42 }), NOW);
        let at = |now| verify(&raw, BOT, now, 300, &key()).is_some();
        assert_eq!([at(NOW + 300), at(NOW + 301), at(NOW - 30), at(NOW - 31)], [true, false, true, false]);
        for date in ["0", "-1", "1.5", "", "x"] {
            let raw = signed(&[("auth_date", date), ("user", r#"{"id":42}"#)]);
            assert_eq!(verify(&raw, BOT, 1, 300, &key()), None, "{date}");
        }
        let earliest = signed(&[("auth_date", &i64::MIN.to_string()), ("user", r#"{"id":42}"#)]);
        assert_eq!(check(&earliest), None);
        assert!(verify(&launch(json!({ "id": 42 }), 1), BOT, 1, 300, &key()).is_some());
    }

    #[test]
    fn broken_fields_are_refused_even_when_signed() {
        let user = ("user", r#"{"id":42}"#);
        let now = NOW.to_string();
        let date = ("auth_date", now.as_str());
        assert!(check(&signed(&[user, date, ("Extra_1", "a")])).is_some());
        for extra in [("!bad", "1"), ("bad-key", "1"), ("", "1"), ("a", "a\nb"), ("a", "a\rb"), ("a", "a\0b"), date] {
            assert_eq!(check(&signed(&[user, date, extra])), None, "{extra:?}");
        }
        assert_eq!(check(&signed(&[date])), None);
        assert_eq!(check(&signed(&[user])), None);
        for user in [
            "null",
            "{",
            r#"{"id":0}"#,
            r#"{"id":-1}"#,
            r#"{"id":1.5}"#,
            r#"{"id":9007199254740992}"#,
            r#"{"id":"42"}"#,
            r#"{"id":42,"is_bot":true}"#,
            r#"{"id":42,"is_bot":1}"#,
        ] {
            assert_eq!(check(&signed(&[("user", user), date])), None, "{user}");
        }
        assert_eq!(check(&signed(&[("user", r#"{"id":9007199254740991}"#), date])).unwrap().id, MAX_ID);
    }

    #[test]
    fn the_text_must_be_well_formed() {
        let valid = launch(json!({ "id": 42 }), NOW);
        let full = format!("{valid}&hash={}", "a".repeat(MAX_LENGTH - valid.len() - 6));
        assert!(check(&full).is_some());
        assert_eq!(check(&format!("{full}a")), None);
        for suffix in ["&hash=%ZZ", "&hash=%2", "&hash=%", "&hash=a&hash=b", "&auth_date=1", "!"] {
            assert_eq!(check(&format!("{valid}{suffix}")), None, "{suffix}");
        }
        assert!(check(&format!("{valid}&hash=%2f%2F")).is_some());
        let (signature, rest) = valid.split_once('&').unwrap();
        for signature in ["signature=short", "signature=", "x=1", &signature[..signature.len() - 1]] {
            assert_eq!(check(&format!("{signature}&{rest}")), None, "{signature}");
        }
        assert_eq!(check(""), None);
    }

    #[test]
    fn names_are_short_and_visible() {
        let name = |user: Value| check(&launch(user, NOW)).unwrap().name;
        assert_eq!(name(json!({ "id": 42, "username": "!alice", "first_name": "  Alice  " })), "Alice");
        assert_eq!(name(json!({ "id": 42, "username": "x".repeat(33), "first_name": "Al\u{202e}i@ce\u{7}" })), "Alice");
        assert_eq!(name(json!({ "id": 42, "username": "x".repeat(32) })), format!("@{}", "x".repeat(32)));
        assert_eq!(name(json!({ "id": 42, "first_name": "e\u{301}".repeat(30) })), "é".repeat(24));
        assert_eq!(name(json!({ "id": 42, "first_name": 5 })), "");
    }
}
