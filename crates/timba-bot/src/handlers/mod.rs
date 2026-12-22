//! What the bot does for each command, button and reply. The router calls these functions; see
//! [`crate::router`] for when.
//!
//! Each module keeps its own `State` in [`crate::App`]. Other modules call its functions and never
//! read its state.

pub mod evm;
pub mod games;
pub mod help;
pub mod services;
pub mod swaps;
pub mod wallet;

/// Stands in for a handler that still has to be ported.
fn not_ported(handler: &'static str) -> anyhow::Result<()> {
    anyhow::bail!("{handler} is not ported yet")
}

/// Stands in for work in the background that still has to be ported.
fn not_running(work: &'static str) -> anyhow::Result<()> {
    timba_runtime::warn!("{work} is not ported yet");
    Ok(())
}
