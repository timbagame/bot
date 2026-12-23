//! What Telegram shows about the chain: the end of each action, and the messages of the games.

use std::sync::Arc;

use alloy_primitives::B256;
use timba_protocol::evm::abi::Game;
use timba_protocol::evm::schema::parse_bytes32;
use timba_protocol::games::{game_path, GameReference};
use timba_runtime::time::now_ms;
use timba_runtime::Shutdown;

use super::actions::data;
use super::body::Body;
use super::journal::{CLOSED, COINFLIP, COMPLETED, OPEN};
use super::oracle::Win;
use super::token::{find, Token};
use super::Evm;
use crate::app::App;
use crate::format::escape_html;
use crate::game_text::{header, prize_pool, status, Money, Player};
use crate::keyboards::Keyboard;
use crate::store::evm::{Action, ActionKind, ActionPhase, GameMessage};
use crate::store::readable;
use crate::telegram::{MessageRef, Outgoing, Telegram, TgError};

/// Milliseconds until the next look at a game: at one that can change, at one that is over, and
/// after trouble.
const SOON: i64 = 2_000;
const LATER: i64 = 3_600_000;
const AFTER_TROUBLE: i64 = 30_000;
/// The most players that a message names.
const PLAYERS: usize = 10;

pub async fn run(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let Some(evm) = app.states.evm.evm.get() else { return Ok(()) };
    let stop = shutdown.clone();
    let tg = app.tg.while_wanted(move || !stop.is_triggered());
    for action in readable(evm.store.unnotified()?) {
        match evm.tell(&tg, &action).await {
            // Telegram does not take it, and will not take it later either.
            Err(error) if !error.is_refused() => evm.warn(&error.to_string()),
            _ => evm.store.mark_notified(&action.id)?,
        }
    }
    let messages = readable(evm.store.messages(now_ms())?);
    if messages.is_empty() || shutdown.is_triggered() {
        return Ok(());
    }
    let tokens = match evm.tokens().await {
        Ok(tokens) => tokens,
        Err(error) => {
            evm.warn(&format!("{error:#}"));
            return Ok(());
        }
    };
    for message in messages {
        if shutdown.is_triggered() {
            break;
        }
        let wait = evm.show_game(&tg, &tokens, &message).await.unwrap_or_else(|error| {
            evm.warn(&format!("{error:#}"));
            AFTER_TROUBLE
        });
        evm.store.defer_message(&message, now_ms().saturating_add(wait))?;
    }
    Ok(())
}

fn failure(network: &str, kind: ActionKind) -> String {
    match kind {
        ActionKind::Withdraw => "Withdrawal failed. Check your token and ETH balances.".into(),
        ActionKind::Create => format!("Game creation failed. Check your {network} wallet balance."),
        kind => format!(
            "Your {network} {} could not complete. Use /balance to check your wallet and try the game button again.",
            kind.as_str()
        ),
    }
}

impl Evm {
    /// Tells the user how an action ended. The message of a game shows what worked.
    async fn tell(&self, tg: &Telegram, action: &Action) -> Result<(), TgError> {
        let (network, hash) = (&self.config.name, action.hash.as_deref().unwrap_or_default());
        let body = Body::parse(&action.body).unwrap_or_default();
        let message = match (action.kind, action.phase) {
            (ActionKind::Withdraw, ActionPhase::Done) => {
                format!("Withdrawal confirmed on {network}. Transaction: {hash}").into()
            }
            (_, ActionPhase::Done) => return Ok(()),
            _ if body.replaced_at.is_some() => self.unknown(action.kind, hash, body.game),
            _ => failure(network, action.kind).into(),
        };
        if matches!(action.kind, ActionKind::Create | ActionKind::Withdraw) {
            let at = MessageRef { chat_id: action.chat, message_id: action.message };
            return tg.edit_menu(at, false, &message).await;
        }
        tg.send(i64::try_from(action.user).unwrap_or_default(), message).await.map(drop)
    }

    /// The end of an action when nobody knows whether its transaction did land. The user must look
    /// before the next try, because that one would pay again.
    fn unknown(&self, kind: ActionKind, hash: &str, game: Option<B256>) -> Outgoing {
        let (subject, advice) = match kind {
            ActionKind::Withdraw => ("withdrawal", "Check the transaction and your wallet before you withdraw again."),
            ActionKind::Create => ("new game", "Check the game and your wallet before you create another one."),
            kind => (kind.as_str(), "Check the game before you try again."),
        };
        let message = Outgoing::html(format!(
            "❓ <b>Result unknown</b>\n\nThe bot found no result for your {subject} on {}, so it stopped looking. \
             {advice}\n\nTransaction: <code>{hash}</code>",
            self.config.name
        ));
        match game {
            Some(game) => message.keyboard(Keyboard::new().url("View game", self.page(&game.to_string())).build()),
            None => message,
        }
    }

    /// Makes the message of a game current. Returns the milliseconds until the next look at it.
    async fn show_game(&self, tg: &Telegram, tokens: &[Token], message: &GameMessage) -> anyhow::Result<i64> {
        let id = parse_bytes32(&message.game).ok_or_else(|| anyhow::anyhow!("a game message has no game"))?;
        let game = self.game(id).await?;
        let Some(token) = find(tokens, &game.token.to_string()) else { return Ok(AFTER_TROUBLE) };
        let win = if game.status == COMPLETED { self.oracle.win(id).await? } else { None };
        let can_change = game.status == OPEN || (game.status == COMPLETED && win.is_none());
        let text = card(&self.config.name, &message.game, &game, token, win.as_ref());
        if text != message.body {
            let at = MessageRef { chat_id: message.chat, message_id: message.message };
            let mut keyboard = Keyboard::new().url("View game", self.page(&message.game));
            if game.status == OPEN {
                keyboard = keyboard.row();
                for (label, action) in [("Join", "j"), ("Refund", "r"), ("Close", "c")] {
                    keyboard = keyboard.text(label, data(action, &id));
                }
            }
            match tg.edit_menu(at, false, &Outgoing::html(&text).keyboard(keyboard.build())).await {
                // Someone deleted the message, or the bot left the chat.
                Err(error) if !error.is_refused() => return Err(error.into()),
                _ => self.store.save_message(&GameMessage { body: text, ..message.clone() })?,
            }
        }
        Ok(if can_change { SOON } else { LATER })
    }

    /// The page of a game on the website.
    fn page(&self, game: &str) -> String {
        let deployment = &self.config.deployment;
        let reference = GameReference::Evm {
            chain_id: deployment.chain_id,
            deployment: deployment.address.to_string(),
            game_id: game.into(),
        };
        let site = &self.config.web_url;
        format!("{}/en{}", site.strip_suffix('/').unwrap_or(site), game_path(&reference))
    }
}

/// The text of a game, in HTML.
fn card(network: &str, id: &str, game: &Game, token: &Token, win: Option<&Win>) -> String {
    let is_coinflip = game.gameType == COINFLIP;
    let label = if is_coinflip { "🪙 Coinflip" } else { "🎁 Giveaway" };
    let stake = token.amount(if is_coinflip { game.ticketAmount } else { game.totalAmount });
    let total = token.amount(game.totalAmount);
    let ticker = token.ticker();
    let money = |amount| Money { amount, ticker: &ticker, usd: None };
    let (joined, most) = (game.participants.len() as u64, game.maxPlayers.into());
    let creator = game.creator.to_string();
    let header = header(label, money(&stake), None, Player::Name(&creator), joined, most);
    let players: Vec<String> = game.participants.iter().take(PLAYERS).map(ToString::to_string).collect();
    let state = match game.status {
        COMPLETED => "Completed".into(),
        CLOSED => "Closed".into(),
        _ => status(joined, game.minPlayers.into(), most),
    };
    let result = win.map(|Win { winner, prize }| {
        format!("\nWinner: {winner}\nPrize: {} {}", token.amount(*prize), escape_html(&ticker))
    });
    format!(
        "{header}\nNetwork: {network}\n{}\n{}\nStatus: {state}{}\nGame: {id}",
        prize_pool(money(&total)),
        players.join("\n"),
        result.unwrap_or_default()
    )
}
