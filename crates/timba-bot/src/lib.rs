//! Timba Telegram bot.

pub mod admin;
pub mod app;
pub mod config;
pub mod error;
pub mod handlers;
pub mod http;
pub mod jobs;
pub mod prompts;
pub mod router;
pub mod server;
pub mod startup;
pub mod tasks;
pub mod telegram;
#[cfg(test)]
pub mod testing;
pub mod wallet;
pub mod wrapped;

pub use app::App;
pub use error::UserError;
pub use telegram::Ctx;
