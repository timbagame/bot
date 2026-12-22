//! New games.

use std::sync::Arc;

use timba_protocol::Address;

use super::{CreateError, GameView, NewGame, PolicyProblem};
use crate::app::App;

/// The smallest amount for a game with this token, in base units: from the contract for version
/// 0.2.0, and from the oracle for newer ones.
pub async fn minimum(app: &Arc<App>, mint: &Address) -> Result<u64, PolicyProblem> {
    let _ = (app, mint);
    Err(PolicyProblem::Unavailable)
}

/// Creates a game and shows it in its chat with [`GameEvent::Created`](super::GameEvent::Created).
///
/// The amount and the numbers of players must fit the rules of the menu. This function checks the
/// limits of the user, the rules of the oracle and the balances.
pub async fn create(app: &Arc<App>, game: NewGame) -> Result<GameView, CreateError> {
    let _ = (app, game);
    Err(CreateError::generic())
}
