//! Coinflips and giveaways on Solana, their setup menus and their lists.

mod board;
mod card;
mod challenge;
mod command;
mod create;
mod menus;
mod messages;
mod names;
mod setup;
mod show;
#[cfg(test)]
mod testing;

use std::time::Duration;

use timba_protocol::Address;

pub use command::{coinflip, giveaway};
pub use setup::{expects_reply, press as setup_press, reply as setup_reply};
pub use show::show;

use super::not_ported;
use crate::app::App;
use crate::limits::RateLimiter;
use crate::telegram::timed::Timed;
use crate::telegram::{Ctx, EditQueue, MessageRef};
use board::Board;
use setup::Setup;

pub struct State {
    board: Board,
    /// The edits of the message of a game in a chat.
    edits: EditQueue<(Address, i64)>,
    /// The people whose name the bot asked for.
    asked_names: Timed<u64, ()>,
    /// The messages about new players in each chat.
    join_notices: RateLimiter<i64>,
    /// The open menus for new games.
    setups: Timed<MessageRef, Setup>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            board: Board::default(),
            edits: EditQueue::default(),
            asked_names: Timed::default(),
            join_notices: RateLimiter::new(Duration::from_secs(60)),
            setups: Timed::default(),
        }
    }
}

/// Lets the bot send again what it did not finish before it stopped.
pub fn start(app: &App) -> anyhow::Result<()> {
    app.stores.games.release_deliveries()?;
    Ok(())
}

/// The most players that a game can have.
pub fn player_limit(app: &App) -> u32 {
    app.games.program.max_players()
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
