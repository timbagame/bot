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

const UNKNOWN_FAILURE: &str =
    "❌ Something went wrong\nThat didn't go through. Try again in a moment, or ask an admin if it keeps happening.";

/// Why a payment, a swap or a game action failed. Services decide which one it is from the
/// answer they got, so no text needs to be searched here. The `log` text never has secrets.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Failure {
    /// The transaction was sent, but nobody knows whether it landed. Never send it again before
    /// that is known.
    #[error("the result of the transaction is unknown")]
    OutcomeUnknown { signature: Option<String> },
    /// The network dropped the transaction, so it certainly did nothing.
    #[error("the transaction expired")]
    Expired { signature: Option<String> },
    #[error("the network rejected the transaction")]
    Rejected,
    #[error("{missing} lamports are missing")]
    NotEnoughSol { missing: u64 },
    #[error("not enough SOL for fees, {keep} lamports are needed")]
    NoSolForFees { keep: u64 },
    #[error("not enough SOL for the rent of an account, {keep} lamports are needed")]
    NoSolForRent { keep: u64 },
    #[error("a token account does not exist, {keep} lamports are needed")]
    AccountMissing { keep: u64 },
    #[error("not enough tokens")]
    NotEnoughTokens,
    #[error("the percentage leaves nothing after fees")]
    ZeroPercentage,
    #[error("the WSOL balance changed since the confirmation")]
    WsolChanged,
    #[error("the token decimals changed")]
    DecimalsChanged,
    #[error("the token program refused WSOL")]
    WsolLeftover,
    #[error("SOL could not be wrapped")]
    WrapFailed,
    #[error("the swap amount is too small")]
    SwapTooSmall,
    #[error("no route for the swap")]
    NoRoute,
    #[error("the route needs a lookup table that is not available")]
    RouteUnusable,
    #[error("the price moved more than the tolerance")]
    Slippage,
    #[error("the price impact is too high")]
    PriceImpact,
    #[error("the swap service could not be reached")]
    SwapsUnreachable,
    #[error("no quote for the swap")]
    NoQuote,
    #[error("the token is not tradable")]
    NotTradable,
    #[error("both tokens of the swap are the same")]
    SameToken,
    /// The account of the game is gone from the chain.
    #[error("the game is no longer active")]
    GameGone,
}

impl Failure {
    pub fn text(&self) -> String {
        let with_signature = |signature: &Option<String>| {
            signature.as_ref().map_or_else(String::new, |signature| format!("Signature: {signature}\n"))
        };
        let text = match self {
            Self::OutcomeUnknown { signature } => {
                return format!(
                    "⏳ Still confirming\nThe network is slow, so this may still go through.\n{}Check it on Solscan before you retry.",
                    with_signature(signature)
                )
            }
            Self::Expired { signature } => {
                return format!(
                    "⛔ Transaction dropped\nThe network dropped it before it was confirmed.\n{}Try again to send a fresh transaction.",
                    with_signature(signature)
                )
            }
            Self::NotEnoughSol { missing } => {
                return format!(
                    "💰 Not enough SOL\nThis needs about {} SOL more. Top up with /deposit and try again.",
                    sol_rounded_up(*missing)
                )
            }
            Self::NoSolForFees { keep } => {
                return format!(
                    "💰 Not enough SOL for fees\nKeep at least {} SOL in your wallet, or top up with /deposit.",
                    sol_rounded_up(*keep)
                )
            }
            Self::NoSolForRent { keep } => {
                return format!(
                    "💰 Not enough SOL\nOpening a token account needs a small deposit. Keep at least {} SOL in your wallet and try again.",
                    sol_rounded_up(*keep)
                )
            }
            Self::AccountMissing { keep } => {
                return format!(
                    "🏗️ Account setup needed\nKeep at least {} SOL in your wallet to cover the setup fee.",
                    sol_rounded_up(*keep)
                )
            }
            Self::Rejected => "❌ Transaction failed\nThe network rejected it. Try again shortly, or ask an admin if it keeps happening.",
            Self::NotEnoughTokens => "💰 Not enough tokens\nCheck your balance with /balance and top up before trying again.",
            Self::ZeroPercentage => "⚠️ Amount too small\nThat percentage leaves nothing after fees. Pick a larger one or type a custom amount.",
            Self::WsolChanged => "⚠️ WSOL balance changed\nOpen Unwrap again to review the new balance.",
            Self::DecimalsChanged => "⚠️ Token decimals changed\nOpen Withdraw again to review the token.",
            Self::WsolLeftover => "🪙 Couldn't convert SOL\nUnwrap any leftover WSOL from wallet ⚙️ Settings, then try again. Ask an admin if it keeps happening.",
            Self::WrapFailed => "🪙 Couldn't convert SOL\nTry again in a moment, or add more SOL if it keeps happening.",
            Self::SwapTooSmall => "⚠️ Amount too small\nIncrease the swap amount and try again.",
            Self::NoRoute => "🛣️ No swap route\nThere's no way to trade this pair right now. Try a smaller amount, another pair, or later.\nKeep some SOL in your wallet for fees.",
            Self::RouteUnusable => "🔗 No swap route\nThis trade needs a route we can't use here. Try a smaller amount or another pair.",
            Self::Slippage => "📊 Price moved\nThe price changed too much while swapping. Try a smaller amount or a slightly higher tolerance.",
            Self::PriceImpact => "💹 Price impact too high\nThis swap would move the price too much. Try a smaller amount or split it into several trades.",
            Self::SwapsUnreachable => "🌐 Swaps temporarily unavailable\nWe can't reach the price service right now. Wait a moment and try again.",
            Self::NoQuote => "📋 No price available\nWe couldn't price this swap. Try again shortly or pick another pair.",
            Self::NotTradable => "🚫 Token can't be swapped\nThis token isn't tradable yet. Try a more liquid pair like SOL or USDC.",
            Self::SameToken => "🔄 Same token\nYou can't swap a token for itself. Pick a different token to receive.",
            Self::GameGone => "This game is no longer active!",
        };
        text.to_string()
    }
}

/// The sentence for a user who lacks SOL, with an own reason and advice.
pub fn shortfall_text(missing: u64, reason: &str, advice: Option<&str>) -> String {
    let reason = timba_runtime::env::js_trim(reason).trim_end_matches(['.', '?', '!']);
    let reason = if reason.is_empty() { String::new() } else { format!("{reason}. ") };
    let advice = advice.unwrap_or("Add SOL or reduce the amount and try again.");
    format!("💰 Not enough SOL\n{reason}You need about {} SOL more.\n{advice}", sol_rounded_up(missing))
}

/// Rounds up to 6 decimals, so that the amount is enough when the user copies it.
fn sol_rounded_up(lamports: u64) -> String {
    let millionths = lamports.div_ceil(1_000);
    let text = format!("{}.{:06}", millionths / 1_000_000, millionths % 1_000_000);
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// The sentence that was written for the user, when the error has one.
pub fn written_text(error: &anyhow::Error) -> Option<String> {
    let user = error.downcast_ref::<UserError>().map(|UserError(text)| text.clone());
    user.or_else(|| error.downcast_ref::<Failure>().map(Failure::text))
}

/// The text to show for a payment, a swap or a game action that failed.
pub fn user_text(error: &anyhow::Error) -> String {
    written_text(error).unwrap_or_else(|| UNKNOWN_FAILURE.to_string())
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
        assert_eq!(user_text(&anyhow::anyhow!("https://rpc.example/?api-key=secret refused")), UNKNOWN_FAILURE);
        let failure = anyhow::Error::new(Failure::SameToken).context("swap");
        assert!(user_text(&failure).starts_with("🔄 Same token\n"));
        assert_eq!(PromptRefused::err("<b>no</b>").downcast::<PromptRefused>().unwrap().0, "<b>no</b>");
    }

    #[test]
    fn a_failure_names_what_the_user_needs() {
        let signature = Some("5xSig".to_string());
        assert_eq!(
            Failure::OutcomeUnknown { signature: signature.clone() }.text(),
            "⏳ Still confirming\nThe network is slow, so this may still go through.\nSignature: 5xSig\nCheck it on Solscan before you retry."
        );
        assert_eq!(
            Failure::OutcomeUnknown { signature: None }.text(),
            "⏳ Still confirming\nThe network is slow, so this may still go through.\nCheck it on Solscan before you retry."
        );
        assert_eq!(
            Failure::Expired { signature }.text(),
            "⛔ Transaction dropped\nThe network dropped it before it was confirmed.\nSignature: 5xSig\nTry again to send a fresh transaction."
        );
        for (failure, amount) in [
            (Failure::NotEnoughSol { missing: 1 }, "0.000001 SOL"),
            (Failure::NoSolForFees { keep: 5_000 }, "0.000005 SOL"),
            (Failure::NoSolForRent { keep: 2_039_280 }, "0.00204 SOL"),
            (Failure::AccountMissing { keep: 12_000_000_000 }, "12 SOL"),
        ] {
            assert!(failure.text().contains(&format!(" {amount}")), "{}", failure.text());
        }
        assert_eq!(sol_rounded_up(0), "0");
        assert_eq!(sol_rounded_up(u64::MAX), "18446744073.709552");
    }

    #[test]
    fn a_shortfall_has_a_reason_and_advice() {
        assert_eq!(
            shortfall_text(1_500_000, " Swaps need fees.!", None),
            "💰 Not enough SOL\nSwaps need fees. You need about 0.0015 SOL more.\nAdd SOL or reduce the amount and try again."
        );
        let text = shortfall_text(1_000, "", Some("Top up."));
        assert_eq!(text, "💰 Not enough SOL\nYou need about 0.000001 SOL more.\nTop up.");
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
