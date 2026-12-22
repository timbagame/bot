//! The results that the oracle reports.

use std::sync::Arc;

use timba_runtime::warn;

use super::{parse_address, progress};
use crate::app::App;

/// A game that the oracle says is over. Anybody can say so: the bot reads the result from the
/// chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletedGame {
    pub game: String,
    /// The transaction in which the result should be.
    pub signature: String,
}

/// Reads the result of a game from the chain, shows it and saves it. An error means that the
/// oracle has to ask again. The caller runs this as a task.
pub async fn completed(app: &Arc<App>, completed: CompletedGame) -> anyhow::Result<()> {
    let CompletedGame { game: address, signature } = completed;
    let game = parse_address(&address).ok_or_else(|| anyhow::anyhow!("{address} is not an address"))?;
    let _turn = progress::turn(app, &game).await;
    if let Err(error) = progress::note_transaction(app, &game, &signature).await {
        warn!("The result of game {game} is not in {signature}: {error:#}");
    }
    if progress::open_row(app, &address)?.is_some() {
        progress::look(app, &game).await?;
        anyhow::ensure!(progress::open_row(app, &address)?.is_none(), "game {game} has no result on the chain yet");
    }
    Ok(())
}
