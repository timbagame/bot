//! What a user reads when something fails. Every other error stays in the logs, because network
//! and RPC errors can contain endpoints and API keys.

/// A sentence written for the user, in plain text.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct UserError(pub String);

impl UserError {
    /// The error as `anyhow::Error`, for `return Err(UserError::err("..."))`.
    pub fn err(text: impl Into<String>) -> anyhow::Error {
        anyhow::Error::new(Self(text.into()))
    }
}

/// A reply that its prompt refuses, with HTML that says what the prompt accepts. The prompt stays
/// open, so the user can reply again.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct PromptRefused(pub String);

impl PromptRefused {
    pub fn err(html: impl Into<String>) -> anyhow::Error {
        anyhow::Error::new(Self(html.into()))
    }
}

/// Context for an error that the user already read about: `error.context(Reported)`.
#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("the user knows")]
pub struct Reported;

/// For a failure without a text of its own. It also replaces any outgoing text that looks like a
/// diagnostic, which includes every text with the word "error".
pub const GENERIC_ERROR: &str =
    "❌ Something went wrong. Please try again in a moment. If this keeps happening, contact an admin.";

/// The sentence that was written for the user, or the generic one.
pub fn user_text(error: &anyhow::Error) -> String {
    written_text(error).unwrap_or(GENERIC_ERROR).to_string()
}

/// The sentence that was written for the user, when the error has one.
pub fn written_text(error: &anyhow::Error) -> Option<&str> {
    error.downcast_ref::<UserError>().map(|UserError(text)| text.as_str())
}

/// Shortens a text for a toast. Lengths are in UTF-16 units, as Telegram counts them.
pub fn toast(text: &str) -> String {
    const MAX: usize = 180;
    let length = |text: &str| text.encode_utf16().count();
    if length(text) <= MAX {
        return text.to_string();
    }
    if ["❌", "⚠️", "Error:", "Failed:", "Invalid:"].iter().any(|prefix| text.starts_with(prefix)) {
        if let Some((sentence, _)) = text.split_once(". ").filter(|(sentence, _)| length(sentence) < MAX - 3) {
            return format!("{sentence}.");
        }
    }
    let mut used = 0;
    let end = text
        .char_indices()
        .find(|(_, character)| {
            used += character.len_utf16();
            used > MAX - 3
        })
        .map_or(text.len(), |(index, _)| index);
    let cut = &text[..end];
    // End at a word unless that loses too much.
    let cut = cut.rsplit_once(' ').map(|(words, _)| words).filter(|words| length(words) > 126).unwrap_or(cut);
    format!("{cut}...")
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context;

    #[test]
    fn only_written_sentences_reach_the_user() {
        assert_eq!(user_text(&UserError::err("Not enough SOL")), "Not enough SOL");
        let wrapped = Err::<(), _>(UserError::err("Not enough SOL")).context("join game 7").unwrap_err();
        assert_eq!(user_text(&wrapped), "Not enough SOL", "context added for the logs stays in the logs");
        let secret = anyhow::anyhow!("https://rpc.example/?api-key=secret refused");
        assert_eq!((written_text(&secret), user_text(&secret)), (None, GENERIC_ERROR.to_string()));
        assert_eq!(PromptRefused::err("<b>no</b>").downcast::<PromptRefused>().unwrap().0, "<b>no</b>");
        assert!(UserError::err("told").context(Reported).downcast_ref::<Reported>().is_some());
    }

    #[test]
    fn a_long_toast_keeps_its_first_sentence_or_whole_words() {
        assert_eq!(toast("short"), "short");
        let exact = "x".repeat(180);
        assert_eq!(toast(&exact), exact);
        let long = "word ".repeat(50);
        assert_eq!(toast(&format!("❌ It failed. {long}")), "❌ It failed.");
        assert_eq!(toast(&format!("It failed. {long}")).len(), "It failed. ".len() + 33 * 5 - 1 + 3);
        let sentence = |length: usize| format!("❌{}. {long}", "x".repeat(length - 1));
        assert_eq!(toast(&sentence(176)).encode_utf16().count(), 177);
        assert!(toast(&sentence(177)).ends_with("x..."));
        assert_eq!(toast(&format!("{} {}", "a".repeat(126), "b".repeat(100))).len(), 180);
        assert_eq!(toast(&format!("{} {}", "a".repeat(127), "b".repeat(100))).len(), 130);
        // A character of two units is never cut in half.
        assert_eq!(toast(&"🎲".repeat(100)), format!("{}...", "🎲".repeat(88)));
    }
}
