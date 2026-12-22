//! What a user reads after a payment.

use crate::app::App;
use crate::format::copyable;

/// The link to a transaction in HTML, or its signature on a cluster that Solscan cannot show.
pub fn transaction_link(app: &App, signature: &str) -> String {
    match app.explorer().transaction_url(signature) {
        Some(url) => format!("<a href=\"{url}\">🔗 View transaction</a>"),
        None => copyable(signature),
    }
}

/// HTML for a transaction of more than a day ago that no node knows. The bot stopped looking.
pub fn never_known(app: &App, signature: &str) -> String {
    format!(
        "❓ <b>Result unknown</b>\n\nThe bot found no result for this transaction in a day, so it stopped looking. Check the transaction and your balance before you try again.\n\n{}",
        transaction_link(app, signature)
    )
}

/// The text of a payment that went through: its title, the details in one line each, and the link
/// to the transaction. Everything is HTML.
pub fn finished(app: &App, title: &str, details: &[&str], signature: &str) -> String {
    format!("{title}\n\n{}\n\n{}", details.join("\n"), transaction_link(app, signature))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::test_app_with;

    #[tokio::test]
    async fn a_receipt_ends_with_the_transaction() {
        let text = |endpoint: &str| {
            let test = test_app_with(|config| config.explorer_endpoint = Some(endpoint.into()));
            finished(&test.app, "✅ <b>Done</b>", &["Sent 1 SOL", "To: Bob"], "Sig1")
        };
        assert_eq!(
            text("https://rpc.example"),
            "✅ <b>Done</b>\n\nSent 1 SOL\nTo: Bob\n\n<a href=\"https://solscan.io/tx/Sig1\">🔗 View transaction</a>"
        );
        assert!(
            text("devnet").ends_with("<a href=\"https://solscan.io/tx/Sig1?cluster=devnet\">🔗 View transaction</a>")
        );
        assert!(text("http://localhost:8899").ends_with("\n\n<code>Sig1</code>"));
    }
}
