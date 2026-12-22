//! Reading games for messages and lists.

use std::sync::Arc;

use timba_protocol::Address;

use super::GameView;
use crate::app::App;

/// One game, from the chain while it is open and from the database after that. `None` for a game
/// that nobody knows. A game of another app is saved, so that players can join it here.
pub async fn view(app: &Arc<App>, game: &Address) -> anyhow::Result<Option<GameView>> {
    let _ = (app, game);
    anyhow::bail!("games::view is not ported yet")
}

/// The open games that a user created or joined, for `/active` in a private chat.
pub async fn active_games(app: &Arc<App>, telegram_id: u64) -> anyhow::Result<Vec<GameView>> {
    let _ = (app, telegram_id);
    anyhow::bail!("games::active_games is not ported yet")
}

/// The open games of a chat, for `/active` in a group.
pub async fn chat_games(app: &Arc<App>, chat_id: i64) -> anyhow::Result<Vec<GameView>> {
    let _ = (app, chat_id);
    anyhow::bail!("games::chat_games is not ported yet")
}

/// Every public game that takes players, also those of other apps. The first one ends first. The
/// list is at most 8 seconds old.
pub async fn public_games(app: &Arc<App>) -> anyhow::Result<Arc<Vec<GameView>>> {
    let _ = app;
    anyhow::bail!("games::public_games is not ported yet")
}
