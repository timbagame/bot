//! The only error type whose text may reach a Telegram user.

/// A sentence written for the user. Every other error stays in the logs, and the user gets
/// [`GENERIC_ERROR`]: network and RPC errors can contain endpoints and API keys.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct UserError(pub String);

impl UserError {
    /// The error as `anyhow::Error`, for `return Err(UserError::err("..."))`.
    pub fn err(text: impl Into<String>) -> anyhow::Error {
        anyhow::Error::new(Self(text.into()))
    }
}

pub const GENERIC_ERROR: &str =
    "❌ Something went wrong. Please try again in a moment. If this keeps happening, contact an admin.";

/// The text to show for an error: its own sentence when it was written for the user.
pub fn user_text(error: &anyhow::Error) -> &str {
    error.downcast_ref::<UserError>().map_or(GENERIC_ERROR, |UserError(text)| text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context;

    #[test]
    fn only_user_errors_show_their_text() {
        assert_eq!(user_text(&UserError::err("Not enough SOL")), "Not enough SOL");
        let wrapped = Err::<(), _>(UserError::err("Not enough SOL")).context("join game 7").unwrap_err();
        assert_eq!(user_text(&wrapped), "Not enough SOL", "context added for the logs stays in the logs");
        assert_eq!(user_text(&anyhow::anyhow!("https://rpc.example/?api-key=secret refused")), GENERIC_ERROR);
    }
}
