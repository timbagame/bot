//! Coinflips and giveaways on Solana, their setup menus and their lists.

use std::sync::Arc;

use super::{not_ported, not_running};
use crate::app::App;
use crate::games::GameEvent;
use crate::telegram::Ctx;

#[derive(Default)]
pub struct State {}

/// The most players that a game can have.
pub fn player_limit(app: &App) -> u32 {
    app.games.program.max_players()
}

/// Shows something that happened to a game in its chats. Only one event of a game runs at a time,
/// and players wait for it: start pauses between edits in a task.
///
/// An error means that no chat has the message. The same event then comes again, also after a
/// restart, so an event that a chat already has must be `Ok`.
pub async fn show(app: &Arc<App>, event: &GameEvent) -> anyhow::Result<()> {
    let _ = app;
    not_running("games::show")?;
    timba_runtime::info!("Game {} changed", event.address());
    Ok(())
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
