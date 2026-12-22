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

#[cfg(test)]
mod tests {
    use base64::prelude::{Engine, BASE64_STANDARD};
    use parity::cast::address_of;
    use timba_protocol::contracts::GameType;
    use timba_protocol::events::discriminators::GAME_CLOSED;

    use super::super::testing::{table, Fate, BUFFER, ONE, SOL};
    use super::*;

    const A: Address = Address([1; 32]);
    const B: Address = Address([2; 32]);
    const C: Address = Address([3; 32]);

    #[test]
    fn only_the_program_itself_logs_events() {
        let event = |data: &[u8]| format!("Program data: {}", BASE64_STANDARD.encode(data));
        let closed = [&GAME_CLOSED[..], &A.0, &9u64.to_le_bytes()].concat();
        let (id, other) = (PROGRAM_ID.to_base58(), B.to_base58());
        let logs = [
            format!("Program {other} invoke [1]"),
            event(&closed),
            format!("Program {other} success"),
            format!("Program {id} invoke [1]"),
            event(&closed[..20]),
            event(&[7; 50]),
            event(&closed),
            format!("Program {id} success"),
        ];
        let found = events(&logs);
        assert_eq!(found.len(), 1);
        assert_eq!(ending(&found[0], "s"), Some(Ending { prize: None, at: 9 }));
        assert!(events(&logs[..3]).is_empty());
    }

    #[test]
    fn every_end_is_an_ending() {
        use timba_protocol::events::{GameCompleted, OperatorGameClosed, TokenFeeWithdrawn};
        let (tickets_count, winner_amount, fee_amount, timestamp) = (3, 98, 2, 7);
        let end = GameCompleted { game_key: A, winner: B, tickets_count, winner_amount, fee_amount, timestamp };
        let prize = Prize { winner: B, amount: 98, fee: 2, tickets: 3, signature: "s".into() };
        assert_eq!(ending(&ProgramEvent::GameCompleted(end), "s"), Some(Ending { prize: Some(prize), at: 7 }));
        let end = OperatorGameClosed {
            game_key: A,
            creator: B,
            operator: C,
            refunded_amount: 1,
            recovered_lamports: 1,
            timestamp,
        };
        assert_eq!(ending(&ProgramEvent::OperatorGameClosed(end), "s"), Some(Ending { prize: None, at: 7 }));
        let other = TokenFeeWithdrawn { operator: A, token_mint: B, amount: 1 };
        assert_eq!(ending(&ProgramEvent::TokenFeeWithdrawn(other), "s"), None);
    }

    fn account(participants: &[Address], last_slot: u64) -> GameAccount {
        let tickets_count = u32::try_from(participants.len()).unwrap();
        GameAccount {
            creator: A,
            created_at: 0,
            game_type: GameType::Coinflip,
            is_private: false,
            last_slot,
            max_tickets: 5,
            min_tickets: 2,
            participants: participants.to_vec(),
            ticket_amount: 5,
            tickets_count,
            timeout: 600,
            token_mint: C,
            total_amount: 5 * u64::from(tickets_count),
        }
    }

    /// The change after which the game has `tickets_count` players.
    fn change(player: Address, ticket_index: u32, tickets_count: u32, last_slot: u64) -> PlayerMembership {
        PlayerMembership {
            game_key: A,
            player,
            total_amount: 5 * u64::from(tickets_count),
            tickets_count,
            ticket_index,
            moved_participant: None,
            last_slot,
            timestamp: 0,
        }
    }

    #[test]
    fn an_old_account_gets_the_change() {
        let mut game = account(&[A], 10);
        assert!(apply(&mut game, &change(B, 1, 2, 11), true));
        assert_eq!(game, account(&[A, B], 11));
        assert!(apply(&mut game, &change(C, 2, 3, 11), true), "the same slot has another change");
        assert_eq!(game, account(&[A, B, C], 11));
        assert!(apply(&mut game, &change(A, 0, 2, 12), false));
        assert_eq!(game, account(&[C, B], 12), "the last player takes the free ticket");
    }

    #[test]
    fn a_newer_account_stays_as_it_is() {
        for (change, joined) in [
            (change(B, 1, 2, 10), true),
            (change(C, 2, 3, 9), true),
            (change(C, 1, 1, 10), false),
            (change(B, 1, 1, 9), false),
        ] {
            let mut game = account(&[A, B], 10);
            assert!(apply(&mut game, &change, joined), "{change:?}");
            assert_eq!(game, account(&[A, B], 10));
        }
    }

    #[test]
    fn an_account_that_misses_more_is_no_use() {
        for (change, joined) in [
            (change(C, 3, 4, 12), true),
            (change(C, 1, 2, 12), true),
            (change(C, 1, 1, 12), false),
            (change(A, 1, 1, 12), false),
        ] {
            let mut game = account(&[A, B], 10);
            assert!(!apply(&mut game, &change, joined), "{change:?}");
            assert_eq!(game, account(&[A, B], 10));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_history_of_a_game_has_its_players_and_its_end() {
        let table = table();
        let app = &table.test.app;
        let creator = table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        let other = table.play(table.wish(GameType::Coinflip)).await;
        let [bob, eve] = ["bob", "eve"].map(|name| table.stranger(name));
        let joined = table.join_outside(&game, &bob);
        table.join_outside(&other, &bob);
        assert_eq!(players(app, &game).await.unwrap(), [creator, address_of(&bob)]);
        assert_eq!(find_ending(app, &game).await.unwrap(), None);
        assert_eq!(table.test.chain.rpc.calls_for("getSignaturesForAddress")[0].1[1]["limit"], 1_000);
        assert_eq!(ending_in(app, &game, &joined).await.unwrap(), None);
        assert!(read(app, &Address([9; 32]), &joined).await.unwrap().is_empty(), "it is about another game");

        table.wait(Duration::from_secs(600 + BUFFER)).await;
        table.leave_outside(&game, &bob);
        assert_eq!(players(app, &game).await.unwrap(), [creator]);

        let third = table.play(table.wish(GameType::Coinflip)).await;
        for player in [&bob, &eve] {
            table.join_outside(&third, player);
        }
        let (winner, signature) = table.chain().settle(&third).unwrap();
        let ending = find_ending(app, &third).await.unwrap().unwrap();
        let prize =
            Prize { winner, amount: 147 * ONE / 10, fee: 3 * ONE / 10, tickets: 3, signature: signature.clone() };
        assert_eq!(ending.prize, Some(prize));
        assert_eq!(ending_in(app, &third, &signature).await.unwrap(), Some(ending));
    }

    #[tokio::test(start_paused = true)]
    async fn a_transaction_can_come_late_or_fail() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        table.user(8, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.chain().fates.push_back(Fate::Fails(1));
        table.join(game, 8).await.unwrap_err();
        let failed = table.payments().last().unwrap().id();
        assert!(read(app, &game, &failed).await.unwrap().is_empty());
        assert_eq!(players(app, &game).await.unwrap().len(), 1);

        let started = tokio::time::Instant::now();
        let error = read(app, &game, "unknown").await.unwrap_err();
        assert!(error.to_string().contains("the RPC does not have unknown"), "{error}");
        assert_eq!(started.elapsed(), Duration::from_millis(3_500));
        let joined = table.join_outside(&game, &table.stranger("bob"));
        for _ in 0..3 {
            table.test.chain.rpc.push("getTransaction", Ok(serde_json::Value::Null));
        }
        assert_eq!(read(app, &game, &joined).await.unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_short_history_can_miss_the_join_of_a_player() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        let bob = table.stranger("bob");
        table.join_outside(&game, &bob);
        table.wait(Duration::from_secs(600 + BUFFER)).await;
        let left = table.leave_outside(&game, &bob);
        let short = serde_json::json!([{ "signature": left, "slot": 1, "err": null, "blockTime": 1 }]);
        table.test.chain.rpc.push("getSignaturesForAddress", Ok(short));
        assert!(players(&table.test.app, &game).await.unwrap().is_empty());
    }
}
