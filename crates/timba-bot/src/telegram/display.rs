//! Names of people as messages show them.

use frankenstein::types::User;
use timba_runtime::env::js_trim;

use super::guard::WORD_JOINER;

/// `@username`, else the full name, else `fallback`. Not escaped for HTML.
pub fn display_name(user: Option<&User>, fallback: &str) -> String {
    let username = user.and_then(|user| user.username.as_deref()).map(|name| js_trim(name).trim_start_matches('@'));
    if let Some(username) = username.filter(|name| !name.is_empty()) {
        return format!("@{username}");
    }
    let part = |name: Option<&str>| js_trim(name.unwrap_or_default()).to_string();
    let first = part(user.map(|user| user.first_name.as_str()));
    let last = part(user.and_then(|user| user.last_name.as_deref()));
    clean_name(&format!("{first} {last}"), fallback)
}

/// A name without outer spaces, or the fallback when nothing is left.
pub fn clean_name(name: &str, fallback: &str) -> String {
    let name = js_trim(name);
    if name.is_empty() { fallback } else { name }.to_string()
}

/// Text for a message with HTML, also inside quotes.
pub fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Keeps a name from notifying its owner: an invisible character after `@` breaks the mention.
pub fn without_mention(name: &str) -> String {
    let mut quiet = String::with_capacity(name.len());
    let mut characters = name.chars().peekable();
    while let Some(character) = characters.next() {
        quiet.push(character);
        if character == '@' && characters.peek() != Some(&'@') {
            quiet.push(WORD_JOINER);
        }
    }
    quiet
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(first: &str, last: Option<&str>, username: Option<&str>) -> User {
        User::builder()
            .id(7)
            .is_bot(false)
            .first_name(first)
            .maybe_last_name(last.map(str::to_string))
            .maybe_username(username.map(str::to_string))
            .build()
    }

    #[test]
    fn prefers_the_username() {
        assert_eq!(display_name(Some(&user("Ana", None, Some(" @@ana "))), "User"), "@ana");
        assert_eq!(display_name(Some(&user(" Ana ", Some(" Paz"), Some("@"))), "User"), "Ana Paz");
        assert_eq!(display_name(Some(&user("Ana", None, None)), "User"), "Ana");
        assert_eq!(display_name(Some(&user(" ", Some(""), None)), "User"), "User");
        assert_eq!(display_name(None, "Player"), "Player");
    }

    #[test]
    fn a_name_cannot_add_markup() {
        assert_eq!(escape_html("<b>\"A&B\"</b>"), "&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;");
        assert_eq!(escape_html("&lt;"), "&amp;lt;");
    }

    #[test]
    fn a_quiet_name_mentions_nobody() {
        assert_eq!(without_mention("@ana and @@bob"), "@\u{2060}ana and @@\u{2060}bob");
        assert_eq!(without_mention("a@"), "a@\u{2060}");
        assert_eq!(without_mention("Ana"), "Ana");
    }
}
