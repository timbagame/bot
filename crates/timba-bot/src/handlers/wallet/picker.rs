//! Buttons to pick a token of a wallet.

use super::balances::{Balances, HeldToken};
use crate::format::{amount, symbols};
use crate::keyboards::Keyboard;

/// The most tokens in one menu. Trusted ones come first, so the limit only hides the others.
pub const TOKEN_LIMIT: usize = 20;

/// One row for SOL, when `sol` has the data of its button, and one for each token with the data
/// that `token` gives. The caller adds its own rows below.
pub fn token_buttons(balances: &Balances, sol: Option<&str>, token: impl Fn(&HeldToken) -> String) -> Keyboard {
    let mut keyboard = Keyboard::new();
    if let Some(data) = sol {
        keyboard = keyboard.text(format!("SOL ({})", amount(balances.lamports, 9)), data).row();
    }
    let tokens = &balances.tokens[..balances.tokens.len().min(TOKEN_LIMIT)];
    let mints: Vec<String> = tokens.iter().map(|token| token.mint.to_base58()).collect();
    let names: Vec<(&str, &str)> =
        tokens.iter().zip(&mints).map(|(token, mint)| (token.ticker.as_str(), mint.as_str())).collect();
    for (held, name) in tokens.iter().zip(symbols(&names)) {
        keyboard = keyboard.text(format!("{name} ({})", held.amount_text()), token(held)).row();
    }
    keyboard
}

#[cfg(test)]
mod tests {
    use timba_protocol::Address;

    use super::*;
    use crate::handlers::wallet::testing::{unnamed, SOL};
    use crate::keyboards::buttons;

    fn balances(tokens: Vec<HeldToken>) -> Balances {
        Balances { owner: Address([0; 32]), lamports: SOL * 3 / 2, tokens }
    }

    fn token(number: u8, ticker: &str) -> HeldToken {
        HeldToken { mint: unnamed(number), ticker: ticker.into(), amount: 2_500_000, spendable: 0, decimals: 6 }
    }

    #[test]
    fn every_token_has_a_row_with_its_amount() {
        let balances = balances(vec![token(1, "CAT"), token(2, "CAT"), token(9, ""), token(4, "A\nB")]);
        let data = |token: &HeldToken| format!("pick_{}", token.ticker);
        let rows = buttons(&token_buttons(&balances, Some("pick_sol"), data).build());
        let expected = [
            ("SOL (1.5)", "pick_sol"),
            ("CAT (4vJ9…kLKi) (2.5)", "pick_CAT"),
            ("CAT (8qbH…VfeR) (2.5)", "pick_CAT"),
            ("cGfH…izuN (2.5)", "pick_"),
            ("AB (2.5)", "pick_A\nB"),
        ];
        assert_eq!(rows, expected.map(|(label, data)| vec![(label.to_string(), data.to_string())]));
        assert_eq!(buttons(&token_buttons(&balances, None, data).build()).len(), 4);
    }

    #[test]
    fn a_long_list_ends_after_its_first_tokens() {
        let balances = balances((1..=25).map(|number| token(number, &format!("T{number}"))).collect());
        let rows = buttons(&token_buttons(&balances, Some("sol"), |token| token.ticker.clone()).build());
        assert_eq!((rows.len(), rows[TOKEN_LIMIT][0].1.as_str()), (1 + TOKEN_LIMIT, "T20"));
    }
}
