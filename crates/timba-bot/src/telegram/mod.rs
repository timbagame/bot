//! Telegram: the Bot API client, one update as a handler sees it, and polling.

pub mod api;
pub mod display;
pub mod mention;
pub mod order;
pub mod poll;
pub mod timed;

mod answer;
mod ctx;
mod error;
mod guard;
mod media;
mod menu;
mod outgoing;
mod parse;
mod shared_accounts;

pub use answer::BusyChats;
pub use api::{Telegram, Upload};
pub use ctx::{answered, author, Ctx};
pub use error::TgError;
pub use guard::contains_raw_error_details;
pub use media::EditQueue;
pub use menu::{after_rate_limits, Place, Shown};
pub use outgoing::{one_button, Media, MessageRef, Outgoing};
#[cfg(test)]
pub(crate) use parse::update as parse_update;
pub use shared_accounts::is_shared_account;
