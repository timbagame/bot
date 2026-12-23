//! Who is still in a group, for the lists that show only its members.

use std::collections::HashMap;

use futures::{stream, StreamExt};
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use crate::app::App;
use crate::store::Result;

pub const CHECKED_AT_ONCE: usize = 8;
const IN_VAIN: usize = 5;
/// How long the bot trusts what Telegram said about a member.
const MEMBERSHIP_LIFE_MS: i64 = 30 * 60 * 1000;

/// Goes with a list when [`Members::is_unclear`].
pub const UNCHECKED: &str =
    "⚠️ I couldn't check if some people are still in this group, so they may be missing. Try again in a moment.";

/// What the bot knows about the people of a list.
pub struct Members<'a> {
    app: &'a App,
    chat_id: i64,
    known: HashMap<String, bool>,
    /// Telegram gave no clear answer about someone, who then counts as not in the group.
    pub is_unclear: bool,
    /// The people in a row without a clear answer. After [`IN_VAIN`] of them the bot asks no more,
    /// because a list can have hundreds.
    unanswered: usize,
}

impl<'a> Members<'a> {
    /// Reads what Telegram said about these people before.
    pub fn read(app: &'a App, chat_id: i64, ids: &[String]) -> Result<Self> {
        let known = app.stores.games.memberships(chat_id, ids, now_ms() - MEMBERSHIP_LIFE_MS)?;
        Ok(Self { app, chat_id, known, is_unclear: false, unanswered: 0 })
    }

    /// Whether someone is in the group. `None` when a question to Telegram can tell.
    pub fn has(&self, id: &str) -> Option<bool> {
        // The statistics keep the address of a wallet without a Telegram account.
        let is_wallet = id.parse::<u64>().is_err();
        self.known.get(id).copied().or((is_wallet || self.unanswered >= IN_VAIN).then_some(false))
    }

    /// Asks Telegram about these people, and remembers the clear answers.
    pub async fn ask(&mut self, ids: impl IntoIterator<Item = &String>) {
        let (app, chat_id) = (self.app, self.chat_id);
        let check = |(id, telegram_id): (String, u64)| async move {
            let answer = match app.tg.is_chat_member(chat_id, telegram_id).await {
                Ok(is_member) => Some(is_member),
                Err(error) => {
                    warn!("Could not check a member of chat {chat_id}: {error}");
                    error.is_unknown_person().then_some(false)
                }
            };
            (id, answer)
        };
        let checks: Vec<_> = ids.into_iter().filter_map(|id| Some((id.clone(), id.parse().ok()?))).map(check).collect();
        let answers: Vec<(String, Option<bool>)> = stream::iter(checks).buffered(CHECKED_AT_ONCE).collect().await;
        for (_, answer) in &answers {
            self.unanswered = if answer.is_some() { 0 } else { self.unanswered + 1 };
            self.is_unclear |= answer.is_none();
        }
        let clear: Vec<(String, bool)> = answers.iter().filter_map(|(id, is)| Some((id.clone(), (*is)?))).collect();
        if let Err(error) = app.stores.games.save_memberships(chat_id, &clear, now_ms()) {
            warn!("Could not remember the members of chat {chat_id}: {error}");
        }
        self.known.extend(answers.into_iter().map(|(id, answer)| (id, answer.unwrap_or(false))));
    }
}
