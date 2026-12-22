//! Finishing game creations that a stop or an unclear answer interrupted. The rules are in
//! `docs/game-creation-recovery.md`.

use std::sync::Arc;

use crate::app::App;

/// Lets the automatic recovery look again at the creations that wait, after a start.
pub fn resume_recovery(app: &App) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// One round over the creations that are due.
pub async fn recover(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}
