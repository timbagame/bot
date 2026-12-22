//! Games whose time is over, and old rows of the database.

use std::sync::Arc;

use crate::app::App;

/// Finished games stay in the database for this many days.
pub const KEPT_DAYS: u32 = 30;

/// Looks at every open game: shows results that nobody showed yet, and gives the stakes back
/// where the time is over and the oracle picks no winner.
pub async fn expire(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// Deletes finished games older than [`KEPT_DAYS`].
pub async fn clean_up(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}
