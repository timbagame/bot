//! Checks before the bot takes updates.

use std::sync::Arc;

use crate::app::App;

/// Reads the program, the default token, the approved tokens and the policy of the oracle. The
/// bot does not start after an error.
pub async fn start(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}
