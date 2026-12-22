//! Everything the handlers share.
//!
//! The runtime has one thread, so nothing else runs between two `await` points. State that
//! must stay consistent across an `await` needs its own lock or marker. Never hold a
//! `std::sync::Mutex` guard across an `await`: clippy refuses it.

use std::sync::Arc;

use crate::config::Config;
use crate::http::{Http, Network};
use crate::tasks::Tasks;
use crate::telegram::api::HttpBotTransport;
use crate::telegram::order::Sequencer;
use crate::telegram::Telegram;

pub struct App {
    pub config: Config,
    pub tg: Telegram,
    pub http: Http,
    /// Payments and other work that must not stop halfway run here.
    pub tasks: Tasks,
    pub order: Sequencer,
}

impl App {
    pub fn new(config: Config) -> anyhow::Result<Self> {
        let telegram = HttpBotTransport::new(&config.telegram_root, &config.telegram_token)?;
        Ok(Self::with_transports(config, Telegram::new(Arc::new(telegram)), Arc::new(Network::new()?)))
    }

    /// An app on other transports, for tests.
    pub fn with_transports(config: Config, tg: Telegram, http: Http) -> Self {
        Self { config, tg, http, tasks: Tasks::default(), order: Sequencer::default() }
    }
}
