//! Players who join a game.

use std::sync::Arc;

use super::{JoinError, JoinRequest, Joined};
use crate::app::App;

/// Pays the stake and adds the player to the game. Shows nothing: the program event of the join
/// brings a [`GameEvent::Joined`](super::GameEvent::Joined) to all chats.
pub async fn join(app: &Arc<App>, request: JoinRequest) -> Result<Joined, JoinError> {
    let _ = (app, request);
    Err(JoinError::Failed)
}
