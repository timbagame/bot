//! Messages that say that a game is on its way, although there is none. They wait here while
//! Telegram does not take the menu that replaces them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use futures::{stream, StreamExt};
use timba_runtime::{warn, Shutdown};

use super::late::{is_limited, learn};
use super::messages::CHATS_AT_ONCE;
use super::setup::{replace, Setup, INTERRUPTED};
use crate::app::App;
use crate::games;
use crate::telegram::{Ctx, MessageRef, Outgoing, TgError};

/// A menu whose choices made no game. It has the reason, and all choices.
#[derive(Clone)]
pub struct Comeback {
    pub ctx: Ctx,
    pub setup: Setup,
    pub menu: Outgoing,
}

/// The messages that have to change. One without a menu is from before the start of the bot.
#[derive(Default)]
pub struct Comebacks(Mutex<HashMap<MessageRef, Option<Comeback>>>);

impl Comebacks {
    fn lock(&self) -> MutexGuard<'_, HashMap<MessageRef, Option<Comeback>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn insert(&self, at: MessageRef, comeback: Option<Comeback>) {
        self.lock().insert(at, comeback);
    }

    pub fn contains(&self, at: &MessageRef) -> bool {
        self.lock().contains_key(at)
    }

    fn all(&self) -> Vec<(MessageRef, Option<Comeback>)> {
        self.lock().iter().map(|(at, comeback)| (*at, comeback.clone())).collect()
    }
}

/// Whether the same request can work later.
pub fn is_passing(error: &TgError) -> bool {
    error.is_outage() || error.is_rate_limited()
}

impl Comeback {
    /// Replaces the message with the menu, which then takes presses again. An error means that the
    /// chat can get it later.
    pub async fn show(self, at: MessageRef) -> anyhow::Result<()> {
        let Self { ctx, setup, menu } = self;
        let app = &ctx.app;
        let now = match replace(&ctx, at, menu).await {
            Err(error) if is_passing(&error) => return Err(error.into()),
            now => now,
        };
        app.stores.games.forget_creating_message(at)?;
        games::refusal_told(app, setup.creator, at.chat_id, setup.request)?;
        match now {
            Ok(now) => app.states.games.setups.insert(now, setup),
            Err(error) => warn!("Chat {} does not take a game setup: {error}", at.chat_id),
        }
        Ok(())
    }
}

/// Says that a stop of the bot interrupted the creation.
async fn end(app: &App, at: MessageRef) -> anyhow::Result<()> {
    match app.tg.edit_menu(at, false, &Outgoing::html(INTERRUPTED)).await {
        Err(error) if is_passing(&error) => return Err(error.into()),
        // Usually somebody deleted the message.
        Err(error) => warn!("Chat {} keeps the message of an interrupted game: {error}", at.chat_id),
        Ok(()) => {}
    }
    Ok(app.stores.games.forget_creating_message(at)?)
}

/// One round over the messages that wait, except in chats that Telegram limits.
pub async fn bring_back(app: &Arc<App>, stop: &Shutdown) {
    let comebacks = &app.states.games.comebacks;
    let bring = async |(at, comeback): (MessageRef, Option<Comeback>)| {
        if stop.is_triggered() || is_limited(app, at.chat_id) {
            return;
        }
        let shown = match comeback {
            Some(comeback) => comeback.show(at).await,
            None => end(app, at).await,
        };
        match shown {
            Ok(()) => drop(comebacks.lock().remove(&at)),
            Err(error) => {
                learn(app, at.chat_id, &error);
                warn!("A game setup in chat {} waits for the next try: {error:#}", at.chat_id);
            }
        }
    };
    stream::iter(comebacks.all()).for_each_concurrent(CHATS_AT_ONCE, bring).await;
}
