//! The buttons below a game: join and refresh.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::Address;
use timba_runtime::{error, warn};

use super::card::is_over;
use super::create::person;
use super::messages::{introduce, is_sending, message_in, redraw, update};
use crate::app::App;
use crate::games::{self, GameView, JoinError, JoinRequest, Stage};
use crate::telegram::{Ctx, MessageRef};

const NOT_FOUND: &str = "Game not found or has expired.";
const UNREADABLE: &str = "The status of this game is not available. Try again in a moment.";
const JOINING: &str = "⏳ Joining…";
/// A second tap on the join button within this time does not replace the first answer.
const SECOND_TAP: Duration = Duration::from_secs(7);

/// The game of a button, and the message with the button.
fn pressed(ctx: &Ctx, address: &str) -> Option<(Address, MessageRef)> {
    Some((games::parse_address(address)?, ctx.at()?))
}

pub async fn join(ctx: &Ctx, address: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let Some((game, at)) = pressed(ctx, address) else {
        ctx.refuse(NOT_FOUND).await;
        return Ok(());
    };
    let request = JoinRequest { game, player: person(ctx, user), chat_id: at.chat_id };
    ctx.with_grace(JOINING, async {
        if let Err(error) = bring(&ctx.app, &game, at).await {
            warn!("Could not show game {game} before a join: {error:#}");
        }
        let joined = &ctx.app.states.games.joined;
        // The message of the game shows who is in it. So these answers matter only while they are quick.
        match games::join(&ctx.app, request).await {
            Ok(result) => {
                joined.put((game, user), (), SECOND_TAP);
                ctx.answer(&result.text()).await;
            }
            Err(_) if joined.get(&(game, user)).is_some() => {}
            Err(problem @ JoinError::AlreadyJoined) => ctx.answer(&problem.text()).await,
            Err(problem @ JoinError::Completed) => match games::view(&ctx.app, &game).await? {
                Some(game) if is_over(&game) => show_end(ctx, &game, at).await,
                _ => ctx.refuse(&problem.text()).await,
            },
            Err(problem) => ctx.refuse(&problem.text()).await,
        }
        Ok(())
    })
    .await
}

/// A list can offer a game that has no message in this chat. The player needs one to see the
/// result.
async fn bring(app: &Arc<App>, game: &Address, at: MessageRef) -> anyhow::Result<()> {
    let has_message = message_in(app, game, at.chat_id)?.is_some_and(|message| !message.is_lost());
    // The join does not wait for a message that is on its way.
    if has_message || is_sending(app, game, at.chat_id) {
        return Ok(());
    }
    let Some(game) = games::view(app, game).await? else { return Ok(()) };
    // Other chats must not see a private game.
    if game.stage == Stage::Open && (!game.is_private || game.chat_id == Some(at.chat_id)) {
        introduce(app, &game, at.chat_id, Some(at.message_id)).await?;
    }
    Ok(())
}

pub async fn refresh(ctx: &Ctx, address: &str) -> anyhow::Result<()> {
    let Some((address, at)) = pressed(ctx, address) else {
        ctx.refuse(NOT_FOUND).await;
        return Ok(());
    };
    let app = &ctx.app;
    ctx.with_grace("", async {
        let newest = || app.states.games.board.newest(&address).map(|version| version.number);
        let before = newest();
        match games::refresh(app, &address).await {
            Ok(Some(game)) if is_over(&game) => show_end(ctx, &game, at).await,
            Ok(Some(game)) if game.stage == Stage::Open => {
                // News that came in the meantime are at least as new.
                if newest() == before {
                    update(app, game);
                }
                ctx.answer("Game status refreshed!").await;
            }
            Ok(Some(_)) => ctx.refuse(UNREADABLE).await,
            Ok(None) => ctx.refuse(NOT_FOUND).await,
            Err(error) => {
                error!("Could not refresh game {address}: {error:#}");
                ctx.refuse(UNREADABLE).await;
            }
        }
        Ok(())
    })
    .await
}

/// Shows the end of a game to somebody who still sees it as open.
async fn show_end(ctx: &Ctx, game: &GameView, at: MessageRef) {
    let ending = if game.stage == Stage::Cancelled { "cancelled" } else { "completed" };
    match redraw(&ctx.app, game, at.chat_id).await {
        Ok(()) => ctx.answer(&format!("Game {ending} - message updated!")).await,
        Err(error) => {
            warn!("Could not show the end of game {} in chat {}: {error:#}", game.address, at.chat_id);
            ctx.refuse("Failed to update game message").await;
        }
    }
}
