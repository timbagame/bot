//! Shows what Telegram did not take the first time: the states of games, and menus that made no
//! game.
//!
//! The database knows which chats miss the last state of a game, so a restart loses nothing.

use std::sync::Arc;
use std::time::Duration;

use futures::{stream, StreamExt};
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::{error, warn, Shutdown};

use super::card::{is_over, Card};
use super::comeback::bring_back;
use super::messages::{edit_current, introduce, is_final, is_sending, show_new, End, CHATS_AT_ONCE};
use super::show::delete_placeholder;
use crate::app::App;
use crate::games::{self, parse_address, Place, Stage};
use crate::handlers::services;
use crate::store::games::LateChat;
use crate::store::{Keep, StoreError};
use crate::telegram::{patience, TgError};

/// After a day, nobody waits for the state of a game any more.
const PATIENCE_MS: i64 = 24 * 60 * 60 * 1000;

/// Takes what an error says about its chat: how long nobody can write to it, or its new ID as a
/// supergroup, also when the update about that is not here yet or came before this message was
/// saved. The move can be long ago, so the settings of the new ID stay. Returns the ID that the
/// chat has now.
pub fn learn(app: &App, chat_id: i64, error: &anyhow::Error) -> i64 {
    let Some(TgError::Refused { migrate_to_chat_id, retry_after, .. }) = error.downcast_ref() else { return chat_id };
    if let Some(seconds) = retry_after {
        app.states.games.limited.put(chat_id, (), Duration::from_secs(*seconds));
    }
    let Some(new) = *migrate_to_chat_id else { return chat_id };
    if let Err(error) = services::migrate_chat(app, chat_id, new, now_ms(), Keep::New) {
        error!("Could not move all of chat {chat_id} to {new}: {error:#}");
    }
    new
}

/// Whether Telegram takes no message for this chat now.
pub fn is_limited(app: &App, chat_id: i64) -> bool {
    app.states.games.limited.get(&chat_id).is_some()
}

/// Remembers whether a chat misses the last state of a game.
pub fn note(app: &App, game: &Address, chat_id: i64, shown: &anyhow::Result<()>) {
    let (games, address) = (&app.stores.games, game.to_base58());
    let saved = match shown {
        Err(error) if !is_final(error) => {
            let chat_id = learn(app, chat_id, error);
            games.save_late_chat(&address, chat_id, now_ms()).map(|is_new| {
                if is_new {
                    warn!("Chat {chat_id} misses the last state of game {address}: {error:#}");
                }
            })
        }
        shown => {
            if let Err(error) = shown {
                warn!("Chat {chat_id} takes no message of game {address}: {error:#}");
            }
            forget(app, &address, chat_id)
        }
    };
    if let Err(error) = saved {
        error!("Could not save whether chat {chat_id} misses a state of game {address}: {error}");
    }
}

/// The chat misses nothing of a game any more. Its first message replaces the one before it.
fn forget(app: &App, game_address: &str, chat_id: i64) -> Result<(), StoreError> {
    if let Some(LateChat { request, placeholder, .. }) = app.stores.games.forget_late_chat(game_address, chat_id)? {
        delete_placeholder(app, &Place { chat_id, request, placeholder });
    }
    Ok(())
}

/// One round over all that is late. A chat gets one message in each round, so that Telegram does not
/// limit it. No round waits for a chat that Telegram limits: that chat gets nothing until its time
/// is over. Nothing new starts once the bot stops.
pub async fn catch_up(app: Arc<App>, stop: Shutdown) -> anyhow::Result<()> {
    let ((), shown) = patience::none(async { tokio::join!(bring_back(&app, &stop), show_late(&app, &stop)) }).await;
    shown
}

async fn show_late(app: &Arc<App>, stop: &Shutdown) -> anyhow::Result<()> {
    let late = app.stores.games.late_chats(now_ms() - PATIENCE_MS)?;
    let show = async |games: &[LateChat]| {
        for late in games {
            if stop.is_triggered() || is_limited(app, late.chat_id) {
                return;
            }
            let is_enough = match show_again(app, late).await {
                Ok(is_shown) => is_shown,
                // A limit and a new ID count for the other games of the chat too.
                Err(error) => matches!(
                    error.downcast_ref(),
                    Some(TgError::Refused { code: 429, .. } | TgError::Refused { migrate_to_chat_id: Some(_), .. })
                ),
            };
            if is_enough {
                return;
            }
        }
    };
    let chats = late.chunk_by(|one, next| one.chat_id == next.chat_id);
    stream::iter(chats).for_each_concurrent(CHATS_AT_ONCE, show).await;
    Ok(())
}

/// Shows the last state of a game in a chat that misses it. The chat gets a message only when it
/// has none. Returns `false` when there is nothing to show now.
async fn show_again(app: &Arc<App>, late: &LateChat) -> anyhow::Result<bool> {
    let LateChat { game_address, chat_id, is_new, request, .. } = late;
    let view = match parse_address(game_address) {
        Some(game) => games::view(app, &game).await?,
        None => None,
    };
    if view.as_ref().is_some_and(|view| is_sending(app, &view.address, *chat_id)) {
        // Whoever does this also knows what the chat misses after it.
        return Ok(false);
    }
    let has_message = app.stores.games.messages(game_address)?.iter().any(|message| message.chat_id == *chat_id);
    // Nobody can join a game that is over.
    let Some(view) = view.filter(|view| *is_new || has_message || !is_over(view)) else {
        forget(app, game_address, *chat_id)?;
        return Ok(false);
    };
    if view.stage == Stage::Unknown {
        // Nobody can read the game now.
        return Ok(false);
    }
    if *is_new && !has_message {
        return show_new(app, &view, *chat_id, *request).await.map(|()| true);
    }
    if is_over(&view) {
        return End::read(app, &view).await.show(app, *chat_id).await.map(|()| true);
    }
    if !is_new && view.expires_at <= now_ms() {
        // Its end is on its way.
        return Ok(false);
    }
    if !has_message {
        return introduce(app, &view, *chat_id, *request).await.map(|()| true);
    }
    let version = app.states.games.board.newest_or(view);
    if is_over(&version.game) {
        // It ended while the bot read it.
        return End::read(app, &version.game).await.show(app, *chat_id).await.map(|()| true);
    }
    let card = Card::draw(app, &version.game).await;
    edit_current(app, &version, &card, *chat_id).await.map(|()| true)
}

#[cfg(test)]
mod tests;
