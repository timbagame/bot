//! What can go wrong when the bot calls Telegram, and what each refusal means.

use std::time::Duration;

/// A failed Bot API call. The text never contains the request URL, which holds the bot token.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TgError {
    /// Telegram answered and refused the request.
    #[error("Telegram refused {method}: {description} ({code})")]
    Refused {
        method: String,
        code: u64,
        description: String,
        retry_after: Option<u64>,
        migrate_to_chat_id: Option<i64>,
    },
    /// No answer arrived, so the request may still have worked.
    #[error("Telegram did not answer {method}: {reason}")]
    NoAnswer { method: String, reason: String },
    #[error("Telegram sent an unexpected answer to {method}: {reason}")]
    Decode { method: String, reason: String },
    /// The bot stopped wanting this message before it was sent.
    #[error("{method} is no longer wanted")]
    Unwanted { method: String },
}

impl TgError {
    pub(super) fn decode(method: &str, reason: impl ToString) -> Self {
        Self::Decode { method: method.to_string(), reason: reason.to_string() }
    }

    pub fn code(&self) -> Option<u64> {
        match self {
            Self::Refused { code, .. } => Some(*code),
            _ => None,
        }
    }

    /// What Telegram said about a refused request, or an empty text.
    pub fn description(&self) -> &str {
        match self {
            Self::Refused { description, .. } => description,
            _ => "",
        }
    }

    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::Refused { retry_after, .. } => retry_after.map(Duration::from_secs),
            _ => None,
        }
    }

    /// Whether the description contains one of these lowercase phrases.
    fn mentions(&self, phrases: &[&str]) -> bool {
        let description = self.description().to_lowercase();
        phrases.iter().any(|phrase| description.contains(phrase))
    }

    /// Telegram certainly did not do it, unlike after a lost answer.
    pub fn is_refused(&self) -> bool {
        matches!(self.code(), Some(400 | 403))
    }

    /// Telegram has problems of its own, or nobody can reach it.
    pub fn is_outage(&self) -> bool {
        matches!(self, Self::NoAnswer { .. } | Self::Refused { code: 500.., .. })
    }

    pub fn is_rate_limited(&self) -> bool {
        self.code() == Some(429)
    }

    /// The message already shows this content.
    pub fn is_not_modified(&self) -> bool {
        self.mentions(&["message is not modified"])
    }

    pub fn is_message_missing(&self) -> bool {
        self.mentions(&["message to edit not found", "message to delete not found", "message not found"])
    }

    pub fn is_edit_prohibited(&self) -> bool {
        self.mentions(&["message can't be edited", "message cant be edited"])
    }

    pub fn is_chat_inaccessible(&self) -> bool {
        self.mentions(&["have no access to the chat", "bot was blocked by the user"])
    }

    /// Telegram knows no such person, or not in this chat. Other refusals say nothing about them.
    pub fn is_unknown_person(&self) -> bool {
        self.mentions(&[
            "user not found",
            "member not found",
            "user_id",
            "user_not_participant",
            "participant_id_invalid",
        ])
    }

    /// The user never opened a chat with the bot, or blocked it.
    pub fn is_private_chat_closed(&self) -> bool {
        self.code() == Some(403) && (self.mentions(&["bot can't initiate conversation"]) || self.is_chat_inaccessible())
    }

    /// The message has no text, or no caption, that this edit could change.
    pub fn has_nothing_to_edit(&self) -> bool {
        self.mentions(&[
            "there is no text in the message to edit",
            "message is not a text message",
            "there is no caption in the message to edit",
        ])
    }

    /// The file or the message cannot carry this media. The same content as text may still work.
    pub fn is_bad_media(&self) -> bool {
        self.mentions(&[
            "wrong file identifier",
            "wrong file id",
            "http url specified",
            "file reference",
            "message is not a media message",
            "there is no text in the message",
            "there is no caption in the message",
        ])
    }

    pub(super) fn is_reply_target_missing(&self) -> bool {
        self.code() == Some(400) && self.mentions(&["message to be replied not found"])
    }

    /// Telegram refuses ephemeral messages that need admin rights the bot lacks.
    pub fn needs_admin(&self) -> bool {
        self.mentions(&["bot_not_admin"])
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn refused(code: u64, description: &str) -> TgError {
        TgError::Refused {
            method: "sendMessage".into(),
            code,
            description: description.into(),
            retry_after: None,
            migrate_to_chat_id: None,
        }
    }

    #[test]
    fn each_refusal_has_its_meaning() {
        type Check = fn(&TgError) -> bool;
        let cases: &[(Check, u64, &str)] = &[
            (TgError::is_not_modified, 400, "Bad Request: message is not modified: same content"),
            (TgError::is_message_missing, 400, "Bad Request: message to edit not found"),
            (TgError::is_message_missing, 400, "Bad Request: message to delete not found"),
            (TgError::is_message_missing, 400, "Bad Request: MESSAGE NOT FOUND"),
            (TgError::is_edit_prohibited, 400, "Bad Request: message can't be edited"),
            (TgError::is_edit_prohibited, 400, "message cant be edited"),
            (TgError::is_chat_inaccessible, 400, "Bad Request: have no access to the chat"),
            (TgError::is_chat_inaccessible, 403, "Forbidden: bot was blocked by the user"),
            (TgError::is_unknown_person, 400, "Bad Request: user not found"),
            (TgError::is_unknown_person, 400, "Bad Request: member not found"),
            (TgError::is_unknown_person, 400, "Bad Request: invalid user_id specified"),
            (TgError::is_unknown_person, 400, "Bad Request: USER_NOT_PARTICIPANT"),
            (TgError::is_unknown_person, 400, "Bad Request: PARTICIPANT_ID_INVALID"),
            (TgError::is_private_chat_closed, 403, "Forbidden: bot can't initiate conversation with a user"),
            (TgError::is_private_chat_closed, 403, "Forbidden: bot was blocked by the user"),
            (TgError::has_nothing_to_edit, 400, "Bad Request: there is no text in the message to edit"),
            (TgError::has_nothing_to_edit, 400, "Bad Request: message is not a text message"),
            (TgError::has_nothing_to_edit, 400, "Bad Request: there is no caption in the message to edit"),
            (TgError::is_bad_media, 400, "Bad Request: wrong file identifier/HTTP URL specified"),
            (TgError::is_bad_media, 400, "Bad Request: wrong file id"),
            (TgError::is_bad_media, 400, "Bad Request: failed to get HTTP URL specified"),
            (TgError::is_bad_media, 400, "Bad Request: file reference expired"),
            (TgError::is_bad_media, 400, "Bad Request: message is not a media message"),
            (TgError::is_bad_media, 400, "Bad Request: there is no text in the message to edit"),
            (TgError::is_bad_media, 400, "Bad Request: there is no caption in the message to edit"),
            (TgError::is_reply_target_missing, 400, "Bad Request: message to be replied not found"),
            (TgError::needs_admin, 400, "Bad Request: BOT_NOT_ADMIN"),
            (TgError::is_refused, 400, "anything"),
            (TgError::is_refused, 403, "anything"),
            (TgError::is_rate_limited, 429, "anything"),
        ];
        for (check, code, description) in cases {
            assert!(check(&refused(*code, description)), "{code} {description}");
            assert!(!check(&refused(500, "Internal")), "{description}");
        }
        assert!(!refused(400, "bot was blocked by the user").is_private_chat_closed(), "only a 403 says so");
        assert!(!refused(403, "message to be replied not found").is_reply_target_missing());
    }

    #[test]
    fn an_error_without_an_answer_has_no_details() {
        let lost = TgError::NoAnswer { method: "sendMessage".into(), reason: "connection reset".into() };
        assert_eq!((lost.code(), lost.description(), lost.retry_after()), (None, "", None));
        assert!(!lost.is_refused() && lost.is_outage());
        assert_eq!([499, 500, 502].map(|code| refused(code, "").is_outage()), [false, true, true]);
        assert_eq!(refused(400, "Bad Request").to_string(), "Telegram refused sendMessage: Bad Request (400)");
    }
}
