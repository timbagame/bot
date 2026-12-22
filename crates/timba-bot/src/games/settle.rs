//! Giving the stakes back when a game ends without a winner.
//!
//! The contract lets the player or the creator of a game approve a refund, and only the creator
//! close the game. So the bot can settle a game when it has the wallet of the creator, and else it
//! can refund its own users.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::Keypair;
use timba_runtime::{info, warn};

use super::progress;
use super::unclear::{pay_once, Action};
use super::{funds, view};
use crate::app::App;
use crate::tokens::Token;
use crate::wallet::{Payment, WalletError};

/// The pause after a round that left something open. Each one doubles it, up to an hour.
const FIRST_PAUSE: Duration = Duration::from_secs(60);
const LONGEST_PAUSE: Duration = Duration::from_secs(60 * 60);

/// Whether the time of a game is over and the oracle picks no winner any more, with the rules of
/// the contract. The oracle has some time after the end when the game has enough players.
pub(super) fn is_over(account: &GameAccount, buffer_seconds: u64, now: i64) -> bool {
    let end = account.created_at.saturating_add(account.timeout);
    let has_winner = account.total_amount > 0 && account.tickets_count >= account.min_tickets;
    let end = if has_winner { end.saturating_add(buffer_seconds) } else { end };
    u64::try_from(now).is_ok_and(|now| now >= end)
}

/// Whether the bot has the wallet of somebody who can get a stake back.
pub(super) fn is_ours(app: &App, account: &GameAccount) -> bool {
    let mut approvers = std::iter::once(&account.creator);
    if account.game_type == GameType::Coinflip {
        return approvers.chain(&account.participants).any(|address| key_of(app, address).is_some());
    }
    approvers.any(|address| key_of(app, address).is_some())
}

/// The key of a wallet that belongs to a user of the bot.
fn key_of(app: &App, address: &Address) -> Option<Arc<Keypair>> {
    let owner = app.stores.games.player_telegram_id(&address.to_base58()).unwrap_or_else(|error| {
        warn!("The owner of {address} is not readable: {error}");
        None
    });
    let key = app.wallet.signer(owner?.parse().ok()?).ok()?;
    // The database also has wallets that users of other apps told about.
    (key.address() == *address).then_some(key)
}

struct Round<'a> {
    app: &'a Arc<App>,
    game: &'a Address,
    account: &'a GameAccount,
    token: Token,
}

/// Refunds the players of a game that is over and closes it. Returns whether the game is closed.
/// The caller holds the turn of the game.
pub(super) async fn give_back(app: &Arc<App>, game: &Address, account: &GameAccount) -> anyhow::Result<bool> {
    if app.games.pauses.get(game).is_some() || !is_ours(app, account) {
        return Ok(false);
    }
    let token = view::token_of(app, &account.token_mint, None).await?;
    let is_closed = Round { app, game, account, token }.run().await;
    if is_closed {
        app.games.forget(game);
    } else {
        let rounds = app.games.pauses.stale(game).map_or(0, |rounds| rounds + 1);
        let pause = FIRST_PAUSE.saturating_mul(2u32.saturating_pow(rounds)).min(LONGEST_PAUSE);
        app.games.pauses.put(*game, rounds, pause);
        warn!("Game {game} is not settled yet, next try in {}s", pause.as_secs());
    }
    Ok(is_closed)
}

impl Round<'_> {
    async fn run(&self) -> bool {
        let (app, account, mint) = (self.app, self.account, &self.token.mint);
        let program = &app.games.program;
        let mut has_players = false;
        // A giveaway has only the prize of the creator, which comes back with the end.
        let players = if account.game_type == GameType::Coinflip { &account.participants[..] } else { &[] };
        for player in players {
            let refund = |authority: &Address| program.refund(self.game, player, mint, authority);
            let action = Action::Refund(*self.game, *player);
            if !self.pay("Refund a player", action, player, &[player, &account.creator], refund).await {
                has_players = true;
            }
        }
        let close = |creator: &Address| program.close(self.game, creator, mint);
        let action = Action::Close(*self.game);
        !has_players && self.pay("Close a game", action, &account.creator, &[&account.creator], close).await
    }

    /// Pays a refund or a close with the first approver who can. `receiver` gets the tokens.
    /// Returns whether it worked.
    async fn pay(
        &self,
        label: &'static str,
        action: Action,
        receiver: &Address,
        approvers: &[&Address],
        instruction: impl Fn(&Address) -> Instruction,
    ) -> bool {
        let app = self.app;
        let budget = app.wallet.fee_budget().await.game;
        let mut poor = Vec::new();
        for key in approvers.iter().filter_map(|address| key_of(app, address)) {
            match app.wallet.sol_balance(&key.address()).await {
                Ok(lamports) if lamports >= budget => {}
                _ => {
                    poor.push(key);
                    continue;
                }
            }
            if let Some(is_done) = self.try_with(label, action, receiver, &key, &instruction).await {
                return is_done;
            }
        }
        // A swap costs the user tokens, so it comes last.
        for key in poor {
            if let Err(shortage) = funds::secure_fee(app, &key, &self.token).await {
                warn!("{} cannot pay for the end of game {}: {shortage}", key.address(), self.game);
            } else if let Some(is_done) = self.try_with(label, action, receiver, &key, &instruction).await {
                return is_done;
            }
        }
        false
    }

    /// `None` when somebody else can try.
    async fn try_with(
        &self,
        label: &'static str,
        action: Action,
        receiver: &Address,
        key: &Arc<Keypair>,
        instruction: impl Fn(&Address) -> Instruction,
    ) -> Option<bool> {
        let (app, game) = (self.app, self.game);
        match self.send(label, action, receiver, key, instruction).await {
            Ok(signature) => {
                info!("✅ {label}: game {game}, transaction {signature}");
                if let Err(error) = progress::note_transaction(app, game, &signature).await {
                    warn!("Game {game} is not up to date: {error:#}");
                }
                Some(true)
            }
            Err(error) => {
                warn!("❌ {label}: game {game}: {error}");
                // It may still land.
                error.is_outcome_unknown().then_some(false)
            }
        }
    }

    async fn send(
        &self,
        label: &'static str,
        action: Action,
        receiver: &Address,
        key: &Arc<Keypair>,
        instruction: impl Fn(&Address) -> Instruction,
    ) -> Result<String, WalletError> {
        let payer = key.address();
        let seat = self.app.wallet.token_seat(receiver, &self.token.mint, &payer).await?;
        let instructions = seat.create.into_iter().chain([instruction(&payer)]).collect();
        let payment = Payment::new(label, key, instructions).with_priority_fee();
        pay_once(self.app, action, &payment, |_| Ok(())).await
    }
}
