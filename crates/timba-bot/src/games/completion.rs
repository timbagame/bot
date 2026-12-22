//! The results of games.

use std::sync::Arc;

use crate::app::App;

/// A game that the oracle says is over. Only the address counts: the bot reads the result from
/// the chain.
#[derive(Debug, Clone, PartialEq)]
pub struct CompletedGame {
    pub game: String,
    pub winner: String,
    pub pot: f64,
    pub signature: String,
}

/// Reads the result of a game from the chain, shows it and saves it. An error means that the
/// oracle has to ask again.
pub async fn completed(app: &Arc<App>, game: CompletedGame) -> anyhow::Result<()> {
    let _ = (app, game);
    anyhow::bail!("games::completed is not ported yet")
}
