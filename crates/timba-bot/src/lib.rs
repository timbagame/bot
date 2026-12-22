//! Timba Telegram bot.

pub mod app;
pub mod config;
pub mod error;
pub mod http;
pub mod router;
pub mod server;
pub mod tasks;
pub mod telegram;
#[cfg(test)]
pub mod testing;
pub mod wallet;

pub use app::App;
pub use error::UserError;
pub use telegram::Ctx;
