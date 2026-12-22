//! Prompts: messages of the bot that wait for a user's reply. A prompt belongs to the message
//! that shows it. One reply at a time fills it, and it ends when that reply was used.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::telegram::timed::Timed;
use crate::telegram::MessageRef;

/// What the reply is for, with what the user chose before.
#[derive(Debug, Clone, PartialEq)]
pub enum PromptKind {
    /// Dollars to deposit over Lightning.
    DepositUsd,
    SendAmount {
        token: String,
        decimals: Option<u8>,
    },
    SendAddress {
        token: String,
        decimals: Option<u8>,
        /// The amount as the user gave it, such as `25%`.
        amount: String,
        /// The amount in base units, when it was already known.
        raw_amount: Option<u64>,
        amount_text: String,
    },
    WrapAmount,
    SwapToken {
        from: String,
    },
    SwapAmount {
        from: String,
        to: String,
        to_name: String,
        to_mint: Option<String>,
        to_decimals: Option<u8>,
    },
    ChatSetting(ChatSetting),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatSetting {
    Token,
    Timeout,
    CoinflipPlayers,
    GiveawayPlayers,
    CoinflipMedia,
    GiveawayMedia,
    BuyAlertMedia,
    BuyAlertMinimum,
    JoinRate,
}

impl ChatSetting {
    pub fn is_media(self) -> bool {
        matches!(self, Self::CoinflipMedia | Self::GiveawayMedia | Self::BuyAlertMedia)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Prompt {
    /// The message that shows it.
    pub at: MessageRef,
    /// Only this user can fill it.
    pub owner: u64,
    pub kind: PromptKind,
}

#[derive(Clone)]
struct Open {
    prompt: Prompt,
    /// It refused a reply before, so only a direct reply can fill it now.
    direct_only: bool,
    filled_by: Option<u64>,
}

/// The open prompts.
#[derive(Clone, Default)]
pub struct Prompts {
    open: Arc<Timed<MessageRef, Open>>,
    next_id: Arc<AtomicU64>,
}

impl Prompts {
    /// Opens a prompt. It replaces another one on the same message.
    pub fn open(&self, prompt: Prompt) {
        self.open.insert(prompt.at, Open { prompt, direct_only: false, filled_by: None });
    }

    pub fn at(&self, at: MessageRef) -> Option<Prompt> {
        self.open.get(&at).map(|open| open.prompt)
    }

    /// The newest prompt that matches and accepts messages that are not replies to it.
    pub fn latest(&self, matches: impl Fn(&Prompt) -> bool) -> Option<Prompt> {
        self.open.latest(|open| !open.direct_only && matches(&open.prompt)).map(|open| open.prompt)
    }

    pub fn close(&self, at: MessageRef) {
        self.open.take(&at);
    }

    pub fn close_where(&self, matches: impl Fn(&Prompt) -> bool) {
        self.open.remove_where(|_, open| matches(&open.prompt));
    }

    /// Closes the prompts that wait for this setting and have a reply in work, except `keep`.
    /// A newer value makes that reply outdated.
    pub fn supersede(&self, chat_id: i64, setting: ChatSetting, keep: Option<MessageRef>) {
        self.open.remove_where(|at, open| {
            Some(*at) != keep
                && at.chat_id == chat_id
                && open.prompt.kind == PromptKind::ChatSetting(setting)
                && open.filled_by.is_some()
        });
    }

    /// Takes a prompt for one reply. `None` when it is gone or another reply is in work.
    pub fn fill(&self, at: MessageRef) -> Option<Filling> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let taken = self.open.update(&at, |open| {
            let free = open.filled_by.is_none();
            open.filled_by.get_or_insert(id);
            free
        })?;
        taken.then(|| Filling { prompts: self.clone(), at, id })
    }

    fn is_filled_by(&self, at: MessageRef, id: u64) -> bool {
        self.open.get(&at).is_some_and(|open| open.filled_by == Some(id))
    }
}

/// The right to use a prompt for one reply. Dropping it lets the next reply try, unless
/// [`Filling::finish`] closed the prompt.
pub struct Filling {
    prompts: Prompts,
    at: MessageRef,
    id: u64,
}

impl Filling {
    /// The message that shows the prompt.
    pub fn at(&self) -> MessageRef {
        self.at
    }

    /// False when the prompt was closed or replaced while the reply was in work. Check it after
    /// every wait, before storing or sending anything.
    pub fn is_current(&self) -> bool {
        self.prompts.is_filled_by(self.at, self.id)
    }

    /// The same check, for [`crate::telegram::Ctx::while_wanted`].
    pub fn current_check(&self) -> impl Fn() -> bool + Send + Sync + 'static {
        let (prompts, at, id) = (self.prompts.clone(), self.at, self.id);
        move || prompts.is_filled_by(at, id)
    }

    /// Keeps the prompt open for a direct reply only.
    pub fn accept_only_replies(&self) {
        if self.is_current() {
            self.prompts.open.update(&self.at, |open| open.direct_only = true);
        }
    }

    /// Closes the prompt. A prompt that replaced it meanwhile stays open.
    pub fn finish(self) {
        if self.is_current() {
            self.prompts.close(self.at);
        }
    }
}

impl Drop for Filling {
    fn drop(&mut self) {
        self.prompts.open.update(&self.at, |open| {
            if open.filled_by == Some(self.id) {
                open.filled_by = None;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: MessageRef = MessageRef { chat_id: -100, message_id: 5 };

    fn prompt(message_id: i32, kind: PromptKind) -> Prompt {
        Prompt { at: MessageRef { message_id, ..AT }, owner: 7, kind }
    }

    #[test]
    fn one_reply_at_a_time_fills_a_prompt() {
        let prompts = Prompts::default();
        assert!(prompts.fill(AT).is_none());
        prompts.open(prompt(5, PromptKind::WrapAmount));
        let filling = prompts.fill(AT).unwrap();
        assert!(filling.is_current() && filling.current_check()());
        assert!(prompts.fill(AT).is_none());
        assert!(filling.is_current(), "the second reply took nothing away");
        drop(filling);
        prompts.fill(AT).unwrap().finish();
        assert_eq!(prompts.at(AT), None);
    }

    #[test]
    fn a_reply_does_not_touch_a_prompt_that_replaced_its_own() {
        let prompts = Prompts::default();
        prompts.open(prompt(5, PromptKind::WrapAmount));
        let old = prompts.fill(AT).unwrap();
        prompts.open(prompt(5, PromptKind::DepositUsd));
        assert!(!old.is_current() && !old.current_check()());
        old.accept_only_replies();
        assert!(prompts.latest(|_| true).is_some());
        let new = prompts.fill(AT).unwrap();
        old.finish();
        assert!(new.is_current());
        assert_eq!(prompts.at(AT).unwrap().kind, PromptKind::DepositUsd);
    }

    #[test]
    fn a_prompt_that_refused_a_reply_takes_only_direct_ones() {
        let prompts = Prompts::default();
        prompts.open(prompt(5, PromptKind::WrapAmount));
        prompts.fill(AT).unwrap().accept_only_replies();
        assert_eq!(prompts.latest(|_| true), None);
        assert!(prompts.at(AT).is_some() && prompts.fill(AT).is_some());
        prompts.open(prompt(6, PromptKind::DepositUsd));
        assert_eq!(prompts.latest(|prompt| prompt.owner == 7).unwrap().at.message_id, 6);
        assert_eq!(prompts.latest(|prompt| prompt.owner == 8), None);
        prompts.close_where(|prompt| prompt.kind == PromptKind::DepositUsd);
        assert_eq!((prompts.at(MessageRef { message_id: 6, ..AT }), prompts.at(AT).is_some()), (None, true));
    }

    #[test]
    fn a_new_setting_closes_replies_in_work() {
        let prompts = Prompts::default();
        let setting = |setting| PromptKind::ChatSetting(setting);
        for id in 1..=3 {
            prompts.open(prompt(id, setting(ChatSetting::CoinflipMedia)));
        }
        prompts.open(prompt(4, setting(ChatSetting::GiveawayMedia)));
        let in_work: Vec<_> =
            [1, 2, 4].map(|message_id| prompts.fill(MessageRef { message_id, ..AT }).unwrap()).into_iter().collect();
        prompts.supersede(-200, ChatSetting::CoinflipMedia, None);
        assert!(in_work.iter().all(Filling::is_current), "another chat");
        prompts.supersede(-100, ChatSetting::CoinflipMedia, Some(MessageRef { message_id: 2, ..AT }));
        assert_eq!(in_work.iter().map(Filling::is_current).collect::<Vec<_>>(), [false, true, true]);
        assert!(prompts.at(MessageRef { message_id: 3, ..AT }).is_some(), "nobody replied to it yet");
        assert!(ChatSetting::BuyAlertMedia.is_media() && !ChatSetting::Token.is_media());
    }
}
