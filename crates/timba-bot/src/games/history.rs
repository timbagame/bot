//! What the transactions of a game say, for a game whose account is gone.
//!
//! The program logs an event for everything that happens to a game. Only the logs of the program
//! itself count: any transaction can print the same bytes.

use std::time::Duration;

use timba_protocol::contracts::{GameAccount, PROGRAM_ID};
use timba_protocol::events::{decode_program_event, get_trusted_program_data, PlayerMembership, ProgramEvent};
use timba_protocol::Address;
use timba_runtime::solana::rpc::{RpcError, SignatureInfo, SignaturesForAddressOptions};
use timba_runtime::warn;

use crate::app::App;

/// The newest transactions of an address in which the end of the game must be. A game with the
/// most players has about two for each of them.
const LONGEST_HISTORY: u32 = 1_000;

/// An RPC can need a moment before it has a new transaction.
const TRANSACTION_WAITS: [Duration; 4] =
    [Duration::ZERO, Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];

/// How a game ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Ending {
    /// `None` when the creator or the operator closed the game.
    pub prize: Option<Prize>,
    /// In seconds.
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Prize {
    pub winner: Address,
    /// What the winner got.
    pub amount: u64,
    pub fee: u64,
    /// The players of the game.
    pub tickets: u32,
    /// The transaction that paid it.
    pub signature: String,
}

/// The events that the program logged.
pub(super) fn events(logs: &[String]) -> Vec<ProgramEvent> {
    let data = get_trusted_program_data(logs, &PROGRAM_ID.to_base58());
    let events = data.iter().filter_map(|data| match decode_program_event(data) {
        Ok(event) => event,
        Err(error) => {
            warn!("An event of the program is not readable: {error}");
            None
        }
    });
    events.collect()
}

/// The end of a game, when this event of the transaction `signature` is one.
pub(super) fn ending(event: &ProgramEvent, signature: &str) -> Option<Ending> {
    let (prize, at) = match event {
        ProgramEvent::GameCompleted(end) => {
            let prize = Prize {
                winner: end.winner,
                amount: end.winner_amount,
                fee: end.fee_amount,
                tickets: end.tickets_count,
                signature: signature.into(),
            };
            (Some(prize), end.timestamp)
        }
        ProgramEvent::GameClosed(end) => (None, end.timestamp),
        ProgramEvent::OperatorGameClosed(end) => (None, end.timestamp),
        _ => return None,
    };
    Some(Ending { prize, at })
}

/// Brings an account up to date with a player who joined or left. An RPC can answer with the
/// account from before. Returns `false` when it misses more than this change.
pub(super) fn apply(account: &mut GameAccount, change: &PlayerMembership, joined: bool) -> bool {
    // One slot can hold several changes.
    let has_change = account.participants.contains(&change.player) == joined;
    if account.last_slot > change.last_slot || (account.last_slot == change.last_slot && has_change) {
        return true;
    }
    let ticket = change.ticket_index as usize;
    if joined && ticket == account.participants.len() {
        account.participants.push(change.player);
    } else if !joined && account.participants.get(ticket) == Some(&change.player) {
        // The last player takes the free ticket, as in the contract.
        account.participants.swap_remove(ticket);
    } else {
        return false;
    }
    account.tickets_count = change.tickets_count;
    account.total_amount = change.total_amount;
    account.last_slot = change.last_slot;
    true
}

/// The events of a game in a confirmed transaction. None when the transaction failed, and an error
/// when the RPC does not have it.
pub(super) async fn read(app: &App, game: &Address, signature: &str) -> Result<Vec<ProgramEvent>, RpcError> {
    let mut found = None;
    for wait in TRANSACTION_WAITS {
        tokio::time::sleep(wait).await;
        found = app.wallet.rpc().get_transaction(signature).await?;
        if found.is_some() {
            break;
        }
    }
    let transaction = found.ok_or_else(|| RpcError::decode(format!("the RPC does not have {signature}")))?;
    if transaction.err.is_some() {
        return Ok(Vec::new());
    }
    let mut events = events(&transaction.log_messages);
    events.retain(|event| event.game_key() == Some(game));
    Ok(events)
}

/// The end of a game in a transaction that somebody names.
pub(super) async fn ending_in(app: &App, game: &Address, signature: &str) -> Result<Option<Ending>, RpcError> {
    Ok(read(app, game, signature).await?.iter().find_map(|event| ending(event, signature)))
}

/// The transactions of a game that worked, the newest first.
async fn transactions(app: &App, game: &Address) -> Result<Vec<SignatureInfo>, RpcError> {
    let newest = SignaturesForAddressOptions { limit: Some(LONGEST_HISTORY), ..Default::default() };
    let mut transactions = app.wallet.rpc().get_signatures_for_address(game, &newest).await?;
    transactions.retain(|transaction| transaction.err.is_none());
    Ok(transactions)
}

/// Looks for the end of a game. `None` means that its history does not have one, and an error
/// that nobody knows.
pub(super) async fn find_ending(app: &App, game: &Address) -> Result<Option<Ending>, RpcError> {
    for transaction in transactions(app, game).await? {
        if let Some(ending) = ending_in(app, game, &transaction.signature).await? {
            return Ok(Some(ending));
        }
    }
    Ok(None)
}

/// The players of a game at its end, in the order of their tickets.
pub(super) async fn players(app: &App, game: &Address) -> Result<Vec<Address>, RpcError> {
    let mut players: Vec<Address> = Vec::new();
    for transaction in transactions(app, game).await?.iter().rev() {
        for event in read(app, game, &transaction.signature).await? {
            match event {
                ProgramEvent::PlayerJoined(join) => players.push(join.player),
                ProgramEvent::PlayerRefunded(refund) => {
                    if let Some(ticket) = players.iter().position(|player| *player == refund.player) {
                        players.swap_remove(ticket);
                    }
                }
                _ => {}
            }
        }
    }
    Ok(players)
}
