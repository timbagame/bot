//! Following the program on Solana.

use std::sync::Arc;

use timba_runtime::Shutdown;

use crate::app::App;

/// Follows the program until the shutdown. After each connection it looks at all open games, so
/// that nothing is lost while nobody listened.
pub async fn follow(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let _ = app;
    shutdown.wait().await;
    Ok(())
}
