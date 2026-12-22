//! Games on the EVM chain. They run only when `EVM_BOT_CONFIG_FILE` names their configuration.
//!
//! [`commands`] decides which messages belong here and on which chain a command acts. Everything
//! that moves money is an action in the database, and [`journal`] signs and follows them one after
//! the other. [`cards`] keeps the messages of the games current.

mod actions;
mod body;
mod cards;
mod chain;
mod choice;
mod commands;
mod config;
mod create;
mod invite;
mod journal;
mod network;
mod oracle;
mod setup;
#[cfg(test)]
mod testing;
#[cfg(test)]
mod tests;
mod token;
mod transaction;
mod wallet;
mod withdraw;

use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use alloy_primitives::Address;
use anyhow::{ensure, Context};
use frankenstein::types::Message;
use serde_json::{json, Map};
use timba_runtime::secrets::read_protected_secret;
use timba_runtime::time::now_ms;
use timba_runtime::{error, warn, Shutdown};

use self::body::Body;
use self::chain::Chain;
use self::config::Config;
use self::oracle::Oracle;
use self::token::Token;
use crate::app::App;
use crate::http::Http;
use crate::jobs::Jobs;
use crate::keyboards::Keyboard;
use crate::store::evm::{Action, ActionKind, ActionPhase, Evm as Store, Network};
use crate::store::{readable, Keep};
use crate::telegram::{Ctx, MessageRef, TgError};

const PERIOD: Duration = Duration::from_secs(2);
/// An outage makes the same trouble every two seconds. The logs show it this often, in milliseconds.
const WARNING_PAUSE: i64 = 60_000;
/// Why a button for a payment does nothing.
const UNAVAILABLE: &str = "Action unavailable. Check your wallet, invitation or pending transaction.";

#[derive(Default)]
pub struct State {
    /// Empty without a configuration.
    evm: OnceLock<Evm>,
}

/// The EVM chain, and what the bot stores about it.
struct Evm {
    config: Config,
    store: Store,
    chain: Chain,
    oracle: Oracle,
    warned_at: AtomicI64,
}

impl Evm {
    fn open(config: Config, http: Http) -> anyhow::Result<Self> {
        let token = read_protected_secret(&config.oracle_token_file, "EVM oracle API token");
        let token = token.map_err(anyhow::Error::msg)?;
        let store = Store::open(&config.database, &config.identity()).context("Could not open the EVM database")?;
        Ok(Self {
            store,
            chain: Chain { http: http.clone(), nodes: config.rpc_urls.clone(), id: config.deployment.chain_id },
            oracle: Oracle { http, url: config.oracle_url.clone(), token },
            config,
            warned_at: AtomicI64::new(0),
        })
    }

    /// The tokens of games, when the oracle and the nodes work for this deployment.
    async fn tokens(&self) -> anyhow::Result<Vec<Token>> {
        let tokens = self.oracle.tokens(&self.config.deployment).await?;
        self.chain.check().await?;
        Ok(tokens)
    }

    /// The token that a chat chose, or the first one.
    fn default_token<'a>(&self, tokens: &'a [Token], chat: i64) -> anyhow::Result<&'a Token> {
        let chosen = self.store.token(chat)?;
        let chosen = chosen.and_then(|address| tokens.iter().find(|token| token.address.to_string() == address));
        chosen.or(tokens.first()).context("the oracle has no tokens")
    }

    /// Stores something that a user wants to do. An action with this ID that exists stays as it is.
    fn add(
        &self,
        id: String,
        user: u64,
        shown: MessageRef,
        kind: ActionKind,
        body: &Body,
        phase: ActionPhase,
    ) -> anyhow::Result<()> {
        if self.store.action(&id)?.is_some() {
            return Ok(());
        }
        let MessageRef { chat_id: chat, message_id: message } = shown;
        let body = body.json();
        Ok(self.store.add(&Action { id, user, chat, message, kind, body, phase, raw: None, hash: None })?)
    }

    /// The nonce of the next transaction of a wallet. A node can be behind the one that had the
    /// receipt of the last transaction, and two transactions with one nonce exclude each other. The
    /// journal still knows the earlier ones after a restart.
    async fn next_nonce(&self, user: u64, owner: Address) -> anyhow::Result<u64> {
        let after = |action: Action| {
            let stored = action.raw.as_deref().and_then(transaction::nonce).map(|nonce| nonce.saturating_add(1));
            stored.max(Body::parse(&action.body).ok().and_then(|body| body.next_nonce))
        };
        let least = readable(self.store.of_user(user)?).into_iter().filter_map(after).max();
        let nonce = self.chain.next_nonce(owner).await?;
        ensure!(least <= Some(nonce), "a node is behind the last transaction of a wallet");
        Ok(nonce)
    }

    fn busy_text(&self) -> String {
        format!("Your {} wallet still has a transaction awaiting confirmation.", self.config.name)
    }

    /// Logs trouble that can come back every two seconds.
    fn warn(&self, text: &str) {
        if self.may_warn(now_ms()) {
            warn!("EVM games wait: {text}");
        }
    }

    /// Whether the last warning is long ago. If so, the next one counts from now.
    fn may_warn(&self, now: i64) -> bool {
        let may_warn = now.saturating_sub(self.warned_at.load(Ordering::Relaxed)) > WARNING_PAUSE;
        if may_warn {
            self.warned_at.store(now, Ordering::Relaxed);
        }
        may_warn
    }
}

/// Starts the EVM games when there is a configuration.
pub fn start(app: &Arc<App>, jobs: &Jobs, shutdown: &Shutdown) -> anyhow::Result<()> {
    let Some(file) = &app.config.evm_file else { return Ok(()) };
    open(app, file)?;
    let (jobs_app, stop) = (app.clone(), shutdown.clone());
    jobs.every("EVM transactions", PERIOD, move || journal::run(jobs_app.clone(), stop.clone()));
    // On its own, because a pause of Telegram must not hold up the transactions.
    let (jobs_app, stop) = (app.clone(), shutdown.clone());
    jobs.every("EVM messages", PERIOD, move || cards::run(jobs_app.clone(), stop.clone()));
    Ok(())
}

fn open(app: &App, file: &Path) -> anyhow::Result<()> {
    let evm = Evm::open(Config::load(file)?, app.http.clone())?;
    app.states.evm.evm.set(evm).ok().context("The EVM games run already")
}

/// The EVM chain of a chat that plays on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatNetwork {
    pub name: String,
    /// The token that the chat chose.
    pub token: Option<String>,
}

/// `None` for a chat that plays on Solana.
pub fn chat_network(app: &App, chat_id: i64) -> Option<ChatNetwork> {
    let evm = app.states.evm.evm.get()?;
    let read = || match evm.store.network(chat_id)? {
        Network::Solana => Ok(None),
        Network::Evm => Ok(Some(ChatNetwork { name: evm.config.name.clone(), token: evm.store.token(chat_id)? })),
    };
    read().unwrap_or_else(|error: crate::store::StoreError| {
        error!("Could not read the network of a chat: {error}");
        None
    })
}

/// Moves the network and the token of a group to the ID that it got as a supergroup.
pub fn migrate_chat(app: &App, old: i64, new: i64, keep: Keep) -> crate::store::Result<()> {
    app.states.evm.evm.get().map_or(Ok(()), |evm| evm.store.migrate_chat(old, new, keep))
}

/// Takes a message that belongs to the EVM bot: a game command in a chat that plays on the EVM
/// chain, a reply to one of its setups, or one of its own commands. Returns whether it did.
pub async fn message(ctx: &Ctx) -> anyhow::Result<bool> {
    match ctx.app.states.evm.evm.get() {
        Some(evm) => commands::message(ctx, evm).await,
        None => Ok(false),
    }
}

/// Whether [`message`] would answer this message or act on it.
pub fn expects(ctx: &Ctx, message: &Message) -> bool {
    ctx.app.states.evm.evm.get().is_some_and(|evm| commands::expects(ctx, evm, message))
}

/// A press on any `evm:`, `evm_wallet_`, `evs:`, `game_choice:`, `game_network` or `game_token:`
/// button.
pub async fn press(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let evm = ctx.app.states.evm.evm.get();
    let parts: Vec<&str> = data.split(':').collect();
    match (evm, parts.as_slice()) {
        (Some(evm), ["evm", "w", id]) => withdraw::answer(ctx, evm, id, true).await,
        (Some(evm), ["evm", "x", id]) => withdraw::answer(ctx, evm, id, false).await,
        (Some(evm), ["evm", action, game]) => actions::press(ctx, evm, action, game).await,
        (Some(evm), ["evm_wallet_refresh"]) => {
            ctx.answer("").await;
            wallet::show(ctx, evm).await
        }
        (Some(evm), ["evm_wallet_withdraw"]) => withdraw::explain(ctx, evm).await,
        (Some(evm), ["evs", id, generation, index]) => setup::press(ctx, evm, id, generation, index).await,
        (Some(evm), ["game_choice", id, chosen]) => choice::press(ctx, evm, id, chosen).await,
        (Some(evm), ["game_network"]) => network::press(ctx, evm, None).await,
        (Some(evm), ["game_network", chosen]) => network::press(ctx, evm, Network::parse(chosen)).await,
        (Some(evm), ["game_network_token"]) => network::press_token(ctx, evm, None).await,
        (Some(evm), ["game_token", chosen]) => network::press_token(ctx, evm, Some(chosen)).await,
        // A button from another time. The answer stops its spinner.
        _ => {
            ctx.answer("").await;
            Ok(())
        }
    }
}

/// Changes only the buttons of a message.
async fn show_buttons(app: &App, at: MessageRef, buttons: Keyboard) -> Result<(), TgError> {
    let fields = [
        ("chat_id".to_string(), json!(at.chat_id)),
        ("message_id".into(), json!(at.message_id)),
        ("reply_markup".into(), json!(buttons.build())),
    ];
    match app.tg.call_raw("editMessageReplyMarkup", Map::from_iter(fields), None).await {
        Err(error) if !error.is_not_modified() => Err(error),
        _ => Ok(()),
    }
}

/// Buttons that Telegram keeps do nothing when somebody presses them.
async fn remove_buttons(app: &App, at: MessageRef) {
    if let Err(error) = show_buttons(app, at, Keyboard::new()).await {
        warn!("Could not remove the buttons of a message: {error}");
    }
}
