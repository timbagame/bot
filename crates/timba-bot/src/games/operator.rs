//! Commands for operators.

use std::sync::Arc;

use crate::admin::Resolution;
use crate::app::App;

/// `close-orphaned-games`: settles all games on the chain that this bot created and the oracle left behind.
pub async fn close_orphans(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    anyhow::bail!("games::close_orphans is not ported yet")
}

/// `list-pending-game-creations`: one game, or all of them.
pub fn print_creations(app: &App, game: Option<&str>) -> anyhow::Result<()> {
    let _ = (app, game);
    anyhow::bail!("games::print_creations is not ported yet")
}

/// `resolve-pending-game-creation`: gives up a creation that an operator checked by hand.
pub fn resolve_creation(app: &App, resolution: &Resolution) -> anyhow::Result<()> {
    let _ = (app, resolution);
    anyhow::bail!("games::resolve_creation is not ported yet")
}
