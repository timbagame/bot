//! The two tokens of a swap, from the first button until the end.

use super::State;
use crate::app::App;
use crate::format::symbol;
use crate::tokens::Token;

/// Tokens that every menu offers. Their tickers always mean the same mints.
pub(super) const OFFERED: [&str; 4] = ["SOL", "USDC", "WSOL", "TIMBA"];

/// A token that a user picked. The mint stays the same until the swap ends: other tokens can have
/// the same ticker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Side {
    /// What the buttons carry: a ticker of [`OFFERED`], or a short ID, because the data of a
    /// button has little room.
    pub id: String,
    pub token: Token,
}

impl Side {
    /// The name of the token in plain text.
    pub fn name(&self) -> String {
        symbol(&self.token.ticker, &self.token.mint.to_base58())
    }

    /// Whether both are the same token. SOL and wrapped SOL share a mint and are two tokens here.
    pub fn is_same(&self, other: &Self) -> bool {
        (self.token.mint, self.token.native) == (other.token.mint, other.token.native)
    }
}

/// A name for a button, whose data can have only 64 bytes. Nobody can guess it.
pub(super) fn short_id() -> String {
    (0..13).filter_map(|_| char::from_digit(rand::random_range(0..36), 36)).collect()
}

impl State {
    /// Gives a token a short ID for buttons.
    pub(super) fn pick(&self, token: Token) -> Side {
        let side = Side { id: short_id(), token };
        self.keep(&side);
        side
    }

    /// Lets the buttons with this token work for another 15 minutes.
    pub(super) fn keep(&self, side: &Side) {
        if !OFFERED.contains(&side.id.as_str()) {
            self.picked.insert(side.id.clone(), side.token.clone());
        }
    }
}

/// The token of a button. `None` when its ID expired: the text of an ID is never a ticker.
pub(super) async fn read(app: &App, id: &str) -> Option<Side> {
    if OFFERED.contains(&id) {
        let token = app.tokens.find(id).await.ok()?;
        return Some(Side { id: id.into(), token });
    }
    let state = &app.states.swaps;
    let side = Side { id: id.into(), token: state.picked.get(&id.to_string())? };
    state.keep(&side);
    Some(side)
}

#[cfg(test)]
mod tests {
    use timba_protocol::Address;

    use super::*;
    use crate::testing::test_app;

    #[tokio::test]
    async fn a_button_leads_back_to_the_same_token() {
        let test = test_app();
        // The ticker of a listed token does not make it that token.
        let token = Token { mint: Address([5; 32]), ticker: "USDC".into(), decimals: 3, native: false };
        let side = test.app.states.swaps.pick(token.clone());
        assert_eq!((side.id.len(), side.name()), (13, "USDC".to_string()));
        assert_eq!(read(&test.app, &side.id).await, Some(side.clone()));
        assert_ne!(test.app.states.swaps.pick(token).id, side.id);
        for id in OFFERED {
            assert_eq!(read(&test.app, id).await.unwrap().id, id);
        }
        assert!(!side.is_same(&read(&test.app, "USDC").await.unwrap()));
        assert_eq!(read(&test.app, "USDT").await, None);
    }

    #[tokio::test]
    async fn sol_and_wrapped_sol_are_two_tokens() {
        let test = test_app();
        let (sol, wrapped) = (read(&test.app, "SOL").await.unwrap(), read(&test.app, "WSOL").await.unwrap());
        assert_eq!(sol.token.mint, wrapped.token.mint);
        assert!(sol.is_same(&sol) && !sol.is_same(&wrapped));
    }
}
