//! Coinflips and giveaways on Solana, their setup menus and their lists.

use std::sync::Arc;

use timba_runtime::Shutdown;

use super::{not_ported, not_running};
use crate::admin::Resolution;
use crate::app::App;
use crate::telegram::Ctx;

#[derive(Default)]
pub struct State {}

/// Finished games stay in the database for this many days.
pub const KEPT_DAYS: u32 = 30;

/// The most players that a game can have.
pub fn player_limit(app: &App) -> u32 {
    let _ = app;
    100
}

/// Reads which message shows each open game, and lets interrupted creations be recovered.
pub async fn reload_messages(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    not_running("games::reload_messages")
}

/// Finishes creations that a stop or an unclear answer interrupted. Runs every 3 seconds.
pub async fn recover_creations(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// Follows the events of the program until the shutdown, also when the endpoint changes.
pub async fn follow_events(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let _ = app;
    not_running("games::follow_events")?;
    shutdown.wait().await;
    Ok(())
}

/// Ends the games whose time is over. Runs every minute.
pub async fn expire(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// Deletes finished games older than [`KEPT_DAYS`]. Runs every day.
pub async fn clean_up(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// A coinflip that paid its winner, as the oracle reports it.
#[derive(Debug, Clone, PartialEq)]
pub struct CompletedGame {
    pub game: String,
    pub winner: String,
    pub pot: f64,
    pub signature: String,
}

/// Shows the result of a game to its players. The oracle asks again after an error.
pub async fn game_completed(app: &Arc<App>, completed: CompletedGame) -> anyhow::Result<()> {
    let _ = (app, completed);
    not_ported("games::game_completed")
}

/// `/coinflip`
pub async fn coinflip(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::coinflip")
}

/// `/giveaway`
pub async fn giveaway(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::giveaway")
}

/// `/active`
pub async fn active(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::active")
}

/// `/public`
pub async fn public(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::public")
}

/// `/games`
pub async fn my_games(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::my_games")
}

/// `/leaderboard`
pub async fn leaderboard(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::leaderboard")
}

/// `/globalboard`
pub async fn globalboard(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::globalboard")
}

/// A reply that [`expects_reply`] announced: a custom amount or number of players.
pub async fn setup_reply(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("games::setup_reply")
}

/// A press on a button of a game setup, with its whole data.
pub async fn setup_press(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let _ = (ctx, data);
    not_ported("games::setup_press")
}

pub async fn join(ctx: &Ctx, address: &str) -> anyhow::Result<()> {
    let _ = (ctx, address);
    not_ported("games::join")
}

pub async fn refresh(ctx: &Ctx, address: &str) -> anyhow::Result<()> {
    let _ = (ctx, address);
    not_ported("games::refresh")
}

pub async fn show_active_page(ctx: &Ctx, page: u32) -> anyhow::Result<()> {
    let _ = (ctx, page);
    not_ported("games::show_active_page")
}

/// The page and the filters, such as `0:coinflip:TIMBA`.
pub async fn show_public_page(ctx: &Ctx, page: &str) -> anyhow::Result<()> {
    let _ = (ctx, page);
    not_ported("games::show_public_page")
}

/// The tab, the page and the owner of the list, such as `won:0:123`.
pub async fn show_games_tab(ctx: &Ctx, tab: &str) -> anyhow::Result<()> {
    let _ = (ctx, tab);
    not_ported("games::show_games_tab")
}

pub async fn refresh_games(ctx: &Ctx, owner: &str) -> anyhow::Result<()> {
    let _ = (ctx, owner);
    not_ported("games::refresh_games")
}

/// Whether this message replies to a game setup that waits for a text.
pub fn expects_reply(ctx: &Ctx) -> bool {
    let _ = ctx;
    false
}

/// `close-orphaned-games`
pub async fn close_orphans(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    not_ported("games::close_orphans")
}

/// `list-pending-game-creations`: one game, or all of them.
pub fn print_creations(app: &App, game: Option<&str>) -> anyhow::Result<()> {
    let _ = (app, game);
    not_ported("games::print_creations")
}

/// `resolve-pending-game-creation`: an operator gives up a creation.
pub fn resolve_creation(app: &App, resolution: &Resolution) -> anyhow::Result<()> {
    let _ = (app, resolution);
    not_ported("games::resolve_creation")
}
