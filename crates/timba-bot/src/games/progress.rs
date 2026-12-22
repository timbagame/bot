//! What happened to a game since the last look: players who came or left, and its end.
//!
//! The database knows what the chats have seen. So whatever the bot missed, while it was stopped
//! or the connection was broken, shows up in the next look. Only the holder of the [`turn`] of a
//! game may look at it.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::events::{PlayerMembership, ProgramEvent};
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use super::history::{self, Ending, Prize};
use super::unclear::{self, Action};
use super::view::{self, open_view, player, stored_view};
use super::{parse_address, GameEvent, GameView, Stage};
use crate::app::App;
use crate::store::games::{CompletionFinance, CreationState, Game, GameStatus, CANCELLED};
use crate::store::StoreError;
use crate::telegram::order::Turn;
use crate::telegram::patience;

/// An event of the program can be faster than the accounts of an RPC.
const ACCOUNT_WAITS: [Duration; 4] =
    [Duration::ZERO, Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];
/// The chats wait this long for the network fee of an end, which only the database shows.
const FEE_WAIT: Duration = Duration::from_secs(1);
/// The bot gives up a game that disappeared without a trace after this many seconds.
const PATIENCE: u64 = 24 * 60 * 60;

/// Waits until all earlier work on a game is done. The next work waits until the turn is dropped.
pub(super) async fn turn(app: &App, game: &Address) -> Turn {
    let turn = app.games.line(game);
    turn.ready().await;
    turn
}

/// Shows an event in the chats. The next work on the game waits for it, and so do its players.
pub(super) async fn show(app: &Arc<App>, event: GameEvent) -> anyhow::Result<()> {
    #[cfg(test)]
    if let Some(answer) = app.games.stand_in.show(&event) {
        return answer;
    }
    patience::limited(crate::handlers::games::show(app, &event)).await
}

/// [`view`](view::view), after everything that happened to the game reached its chats and the
/// database. It waits for other work on the game, for example a join.
pub async fn refresh(app: &Arc<App>, game: &Address) -> anyhow::Result<Option<GameView>> {
    let (turn, bot, address) = (app.games.line(game), app.clone(), *game);
    let work = async move {
        turn.ready().await;
        look(&bot, &address).await.map(drop)
    };
    if let Some(Err(error)) = app.tasks.run("refresh a game", work).await {
        warn!("Game {game} is not up to date: {error:#}");
    }
    view::view(app, game).await
}

/// The row of a game without a result. `None` also while its creation is not finished: the chat
/// has to see the new game first.
pub(super) fn open_row(app: &App, address: &str) -> Result<Option<Game>, StoreError> {
    let games = &app.stores.games;
    let Some(row) = games.game(address)?.filter(|row| row.status == GameStatus::Active) else { return Ok(None) };
    let creation = games.creation(address).unwrap_or_else(|error| {
        warn!("The creation of game {address} is not readable: {error}");
        None
    });
    let in_progress =
        creation.is_some_and(|row| row.recovery_paused_at.is_none() && row.state != CreationState::Failed);
    Ok((!in_progress).then_some(row))
}

/// The players that the chats know, in the order of their tickets.
pub(super) fn known_players(app: &App, address: &str) -> Result<Vec<Address>, StoreError> {
    let addresses = app.stores.games.participant_addresses(address)?;
    Ok(addresses.iter().filter_map(|address| parse_address(address)).collect())
}

pub(super) fn save_players(app: &App, address: &str, players: &[Address]) -> Result<(), StoreError> {
    let addresses: Vec<String> = players.iter().map(Address::to_base58).collect();
    app.stores.games.save_participant_addresses(address, &addresses)
}

/// Saves which users of the bot play, for their lists and statistics.
fn confirm(app: &App, address: &str, players: &[Address]) -> Result<(), StoreError> {
    let games = &app.stores.games;
    for player in players {
        let key = player.to_base58();
        let owner = games.player_telegram_id(&key)?.filter(|owner| owner.parse::<u64>().is_ok());
        let Some(owner) = owner else { continue };
        if !games.is_participant(address, &owner)? {
            games.save_participant(address, &owner, &key, None, true, now_ms())?;
        }
    }
    Ok(())
}

async fn save_slot(app: &App, address: &str, account: &GameAccount) -> Result<(), StoreError> {
    let now = app.wallet.chain_time().await;
    app.stores.games.update_last_slot(address, &account.last_slot.to_string(), now).map(drop)
}

/// Saves who is in a game that no chat has seen yet.
pub(super) async fn remember(app: &App, address: &str, account: &GameAccount) -> Result<(), StoreError> {
    confirm(app, address, &account.participants)?;
    save_players(app, address, &account.participants)?;
    save_slot(app, address, account).await
}

/// Whether the account has something that the chats have not seen, or that needs a payment.
pub(super) fn is_news(app: &App, address: &str, account: &GameAccount) -> Result<bool, StoreError> {
    Ok(known_players(app, address)? != account.participants
        || !app.stores.games.pending_participants(address)?.is_empty())
}

/// Shows and saves what happened to a game. Returns its account while it is on the chain, and
/// `None` also when an RPC answers with an old account.
pub(super) async fn look(app: &Arc<App>, game: &Address) -> anyhow::Result<Option<GameAccount>> {
    let address = game.to_base58();
    let Some(row) = open_row(app, &address)? else { return Ok(None) };
    let Some(account) = app.games.program.game(game).await? else {
        end(app, game, &row).await?;
        return Ok(None);
    };
    let (slot, _) = app.stores.games.last_slot(&address)?;
    if slot.and_then(|slot| slot.parse().ok()).is_some_and(|slot: u64| slot > account.last_slot) {
        warn!("The RPC has an old state of game {address}");
        return Ok(None);
    }
    // A chat without the news, or a join without an answer, must not keep the stakes in the game.
    if let Err(error) = members(app, game, &row, &account).await {
        warn!("Game {address} is not up to date: {error:#}");
    }
    if let Err(error) = settle_joins(app, game, &account).await {
        warn!("The joins of game {address} are not clear: {error:#}");
    }
    Ok(Some(account))
}

/// Shows and saves what one event of the program did to a game.
pub(super) async fn note(app: &Arc<App>, game: &Address, event: &ProgramEvent, signature: &str) -> anyhow::Result<()> {
    let Some(row) = open_row(app, &game.to_base58())? else { return Ok(()) };
    if let Some(ending) = history::ending(event, signature) {
        return finish(app, game, &row, &ending).await;
    }
    let (change, joined) = match event {
        ProgramEvent::PlayerJoined(change) => (change, true),
        ProgramEvent::PlayerRefunded(change) => (change, false),
        _ => return Ok(()),
    };
    match account_after(app, game, change, joined).await? {
        Some(account) => members(app, game, &row, &account).await,
        // The end of the game has an event of its own.
        None => Ok(()),
    }
}

/// Shows and saves what a transaction of the bot did to a game.
pub(super) async fn note_transaction(app: &Arc<App>, game: &Address, signature: &str) -> anyhow::Result<()> {
    if open_row(app, &game.to_base58())?.is_none() {
        return Ok(());
    }
    for event in history::read(app, game, signature).await? {
        note(app, game, &event, signature).await?;
    }
    Ok(())
}

/// The account of a game after a player joined or left. `None` when the game is over.
pub(super) async fn account_after(
    app: &App,
    game: &Address,
    change: &PlayerMembership,
    joined: bool,
) -> anyhow::Result<Option<GameAccount>> {
    for wait in ACCOUNT_WAITS {
        tokio::time::sleep(wait).await;
        let Some(mut account) = app.games.program.game(game).await? else { return Ok(None) };
        if history::apply(&mut account, change, joined) {
            return Ok(Some(account));
        }
    }
    anyhow::bail!("the RPC has an old state of game {game}")
}

/// Shows the players who came or left since the last look.
pub(super) async fn members(app: &Arc<App>, game: &Address, row: &Game, account: &GameAccount) -> anyhow::Result<()> {
    let (address, games) = (&row.game_address, &app.stores.games);
    confirm(app, address, &account.participants)?;
    let mut known = known_players(app, address)?;
    if known != account.participants {
        let now = open_view(app, game, account, Some(row)).await?;
        let with = |players: &[Address]| -> Result<GameView, StoreError> {
            let pot = match now.kind {
                GameType::Coinflip => now.amount.saturating_mul(players.len() as u64),
                GameType::Giveaway => now.pot,
            };
            Ok(GameView { players: view::players(app, players.iter().copied())?, pot, ..now.clone() })
        };
        let gone: Vec<Address> =
            known.iter().filter(|player| !account.participants.contains(player)).copied().collect();
        for address_of_player in gone {
            known.retain(|player| *player != address_of_player);
            let player = player(app, address_of_player)?;
            let owner = player.telegram_id;
            show(app, GameEvent::Refunded { game: with(&known)?, player }).await?;
            if let Some(owner) = owner {
                games.remove_participant(address, &owner.to_string())?;
            }
            save_players(app, address, &known)?;
        }
        for address_of_player in &account.participants {
            if !known.contains(address_of_player) {
                known.push(*address_of_player);
                let player = player(app, *address_of_player)?;
                show(app, GameEvent::Joined { game: with(&known)?, player }).await?;
                save_players(app, address, &known)?;
            }
        }
        save_players(app, address, &account.participants)?;
        app.games.public.changed();
    }
    Ok(save_slot(app, address, account).await?)
}

/// Finds out about joins whose result was unknown. Players in the game are confirmed already.
async fn settle_joins(app: &App, game: &Address, account: &GameAccount) -> anyhow::Result<()> {
    let (address, games) = (game.to_base58(), &app.stores.games);
    for join in games.pending_participants(&address)? {
        let player = parse_address(&join.public_key).filter(|player| !account.participants.contains(player));
        let is_lost = match (player, &join.join_signature) {
            (Some(player), Some(signature)) => {
                let action = Action::Join(*game, player);
                unclear::recall(app, action, signature).await?;
                // A join that worked is in the account soon.
                matches!(unclear::landed(app, action).await, Ok(None))
            }
            // It was never sent, or the row is not usable.
            _ => true,
        };
        if is_lost {
            games.remove_participant(&address, &join.telegram_id)?;
        }
    }
    Ok(())
}

/// Finds out how a game ended whose account is gone.
async fn end(app: &Arc<App>, game: &Address, row: &Game) -> anyhow::Result<()> {
    let ending = history::find_ending(app, game).await;
    if let Ok(Some(ending)) = &ending {
        return finish(app, game, row, ending).await;
    }
    let now = u64::try_from(app.wallet.chain_time().await)?;
    let expiry = u64::try_from(row.expires_at.unwrap_or(row.created_at) / 1000)?;
    if now < expiry.saturating_add(app.games.program.buffer_seconds()).saturating_add(PATIENCE) {
        let reason = ending.err().map_or_else(|| "its history has no end".into(), |error| error.to_string());
        anyhow::bail!("nobody knows yet how game {game} ended: {reason}");
    }
    warn!("⚠️ Game {game} disappeared without a result");
    finish(app, game, row, &Ending::Closed).await
}

/// The bot can have missed players of a game that is over.
async fn complete_players(app: &App, game: &Address, prize: &Prize) -> anyhow::Result<()> {
    let address = game.to_base58();
    let mut players = known_players(app, &address)?;
    if players.len() != prize.tickets as usize || !players.contains(&prize.winner) {
        players = history::players(app, game).await?;
        save_players(app, &address, &players)?;
    }
    Ok(confirm(app, &address, &players)?)
}

/// Saves the end of a game, and shows it. No chat waits for another one: who cannot get the end now
/// gets it later, from the list of what the chats miss.
async fn finish(app: &Arc<App>, game: &Address, row: &Game, ending: &Ending) -> anyhow::Result<()> {
    let (address, games) = (&row.game_address, &app.stores.games);
    // The database has everything before the chats, because after a stop nobody looks at a finished
    // game again.
    let (event, winner, pot, unread_fee) = match ending {
        Ending::Won(prize) => {
            if let Err(error) = complete_players(app, game, prize).await {
                warn!("The players of game {address} may be incomplete: {error:#}");
            }
            let mut game = stored_view(app, row, Stage::Unknown).await?;
            game.pot = prize.amount.saturating_add(prize.fee);
            let (winner, signature) = (player(app, prize.winner)?, Some(prize.signature.clone()));
            game.stage = Stage::Won { winner, prize: prize.amount, signature };
            let network_fee = tokio::time::timeout(FEE_WAIT, app.wallet.paid_fee(&prize.signature)).await;
            let network_fee_lamports = network_fee.ok().flatten();
            let finance = CompletionFinance {
                fee_amount_raw: Some(&prize.fee.to_string()),
                signature: Some(&prize.signature),
                network_fee_lamports,
            };
            games.record_completion_finance(address, &finance)?;
            let unread_fee = network_fee_lamports.is_none().then_some(&prize.signature);
            let pot = Some(game.pot);
            (GameEvent::Completed { game }, prize.winner.to_base58(), pot, unread_fee)
        }
        Ending::Closed => {
            let game = stored_view(app, row, Stage::Cancelled).await?;
            (GameEvent::Cancelled { game }, CANCELLED.into(), None, None)
        }
    };
    games.save_late_end(address, now_ms())?;
    games.complete_game(address, &winner, now_ms(), pot)?;
    for join in games.pending_participants(address)? {
        games.remove_participant(address, &join.telegram_id)?;
    }
    app.games.forget(game);
    if let Err(error) = show(app, event).await {
        warn!("A chat gets the end of game {address} later: {error:#}");
    }
    if let Some(signature) = unread_fee {
        let network_fee_lamports = app.wallet.paid_fee(signature).await;
        let finance = CompletionFinance { network_fee_lamports, ..CompletionFinance::default() };
        games.record_completion_finance(address, &finance)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use timba_protocol::contracts::ContractVersion;
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{table, Fate, Table, BUFFER, ONE, SOL};
    use super::super::{create, CreateError, Place};
    use super::*;

    /// A table where user 7 opened a coinflip for up to 3 players, and strangers can join.
    async fn open() -> (Table, Address) {
        let table = table();
        for id in [7, 8, 9] {
            table.user(id, SOL, 90 * ONE);
        }
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.shown();
        (table, game)
    }

    fn row(table: &Table, game: &Address) -> Game {
        table.test.app.stores.games.game(&game.to_base58()).unwrap().unwrap()
    }

    async fn looks(table: &Table, game: &Address) -> anyhow::Result<Vec<String>> {
        let _turn = turn(&table.test.app, game).await;
        look(&table.test.app, game).await?;
        Ok(table.shown())
    }

    #[tokio::test(start_paused = true)]
    async fn a_look_shows_everybody_who_came_or_left() {
        let (table, game) = open().await;
        assert!(looks(&table, &game).await.unwrap().is_empty());
        let bob = table.stranger("bob");
        table.join_outside(&game, &bob);
        table.join(game, 8).await.unwrap();
        // The answer to user 8 already showed the player before.
        assert_eq!(table.shown(), ["stranger joined [7 stranger]/3 for 10", "8 joined [7 stranger 8]/3 for 15"]);

        table.wait(Duration::from_secs(600 + BUFFER)).await;
        table.leave_outside(&game, &bob);
        assert_eq!(looks(&table, &game).await.unwrap(), ["stranger left [7 8]/3 for 10"]);
        let address = game.to_base58();
        let games = &table.test.app.stores.games;
        assert_eq!(games.participants(&address).unwrap(), ["7", "8"]);
        assert!(looks(&table, &game).await.unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_look_finds_the_end_of_a_game() {
        // A chat that does not answer changes nothing for the game.
        for refusals in [0, 1] {
            let (table, game) = open().await;
            for name in ["bob", "eve"] {
                table.join_outside(&game, &table.stranger(name));
            }
            let (winner, signature) = table.chain().settle(&game).unwrap();
            let app = &table.test.app;
            table.answers(|answers| answers.refusals = refusals);
            let name = if winner == app.wallet.address(7).unwrap() { "7" } else { "stranger" };
            let end = format!("{name} won 14.7 of [7 stranger stranger]/3 for 15");
            assert_eq!(looks(&table, &game).await.unwrap(), vec![end; 1 - refusals]);

            let saved = row(&table, &game);
            assert_eq!((saved.status, saved.winner_address), (GameStatus::Completed, Some(winner.to_base58())));
            assert_eq!((saved.total_amount, saved.fee_amount_raw), (Some(15 * ONE), Some(3 * ONE / 10)));
            assert_eq!(saved.completion_signature.as_ref(), Some(&signature));
            assert!(looks(&table, &game).await.unwrap().is_empty());
            let view = refresh(app, &game).await.unwrap().unwrap();
            let Stage::Won { prize, signature: shown, .. } = view.stage else { panic!("{view:?}") };
            assert_eq!((prize, view.pot, shown), (147 * ONE / 10, 15 * ONE, Some(signature)));
            assert_eq!(network_fee(&table), Some("5000".into()));
        }
    }

    fn network_fee(table: &Table) -> Option<String> {
        let games = rusqlite::Connection::open(table.test.dir.path().join("games.sqlite")).unwrap();
        games.query_row("SELECT completion_network_fee_lamports FROM games", [], |row| row.get(0)).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_of_a_game_does_not_need_its_network_fee() {
        // The first read has the end of the game, and the others ask for the fee. An RPC can miss
        // a transaction that another one has.
        for (misses, fee) in [(1..2, Some("5000")), (1..3, None)] {
            let (table, game) = open().await;
            for name in ["bob", "eve"] {
                table.join_outside(&game, &table.stranger(name));
            }
            looks(&table, &game).await.unwrap();
            let (_, signature) = table.chain().settle(&game).unwrap();
            let reads = std::sync::atomic::AtomicUsize::new(0);
            table.test.chain.rpc.on(move |_, method, params| {
                let is_read = method == "getTransaction" && params[0] == signature.as_str();
                let read = is_read.then(|| reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed))?;
                misses.contains(&read).then(|| Ok(serde_json::Value::Null))
            });
            assert_eq!(looks(&table, &game).await.unwrap().len(), 1);
            assert_eq!(row(&table, &game).status, GameStatus::Completed);
            assert_eq!(network_fee(&table).as_deref(), fee);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_refresh_shows_what_the_bot_missed() {
        let (table, game) = open().await;
        table.join_outside(&game, &table.stranger("bob"));
        let view = refresh(&table.test.app, &game).await.unwrap().unwrap();
        assert_eq!((view.players.len(), view.stage), (2, Stage::Open));
        assert_eq!(table.shown(), ["stranger joined [7 stranger]/3 for 10"]);
        assert_eq!(refresh(&table.test.app, &Address([9; 32])).await.unwrap(), None);

        table
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "getAccountInfo").then(|| Err(RpcError::http(500, "", None))));
        let view = refresh(&table.test.app, &game).await.unwrap().unwrap();
        assert_eq!((view.players.len(), view.stage), (2, Stage::Unknown));
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_disappears_without_a_trace_is_cancelled_a_day_later() {
        let (table, game) = open().await;
        table.chain().ledger.accounts.remove(&game);
        let error = looks(&table, &game).await.unwrap_err().to_string();
        assert_eq!(error, format!("nobody knows yet how game {game} ended: its history has no end"));
        table
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "getSignaturesForAddress").then(|| Err(RpcError::http(500, "", None))));
        let error = looks(&table, &game).await.unwrap_err().to_string();
        assert!(error.contains("ended: HTTP error (500)"), "{error}");

        let app = &table.test.app;
        app.games.program.rules().await.unwrap();
        table.wait(Duration::from_secs(600 + BUFFER + 86_400 - 60)).await;
        assert!(looks(&table, &game).await.is_err());
        table.wait(Duration::from_secs(60)).await;
        assert_eq!(looks(&table, &game).await.unwrap(), ["cancelled [7]/3 for 5"]);
        let saved = row(&table, &game);
        assert_eq!((saved.winner_address.as_deref(), saved.total_amount), (Some(CANCELLED), None));
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_account_is_no_news() {
        let (table, game) = open().await;
        let old = table.chain().ledger.accounts[&game].clone();
        table.join(game, 8).await.unwrap();
        table.shown();
        table.chain().ledger.accounts.insert(game, old);
        assert_eq!(look(&table.test.app, &game).await.unwrap(), None);
        assert!(table.shown().is_empty(), "user 8 did not leave");
    }

    #[tokio::test(start_paused = true)]
    async fn a_chat_that_misses_a_player_gets_the_player_later() {
        let (table, game) = open().await;
        table.join_outside(&game, &table.stranger("bob"));
        table.answers(|answers| answers.refusals = 1);
        // The account counts anyway, because a refund cannot wait for a chat.
        assert!(look(&table.test.app, &game).await.unwrap().is_some());
        assert!(table.shown().is_empty());
        let account = table.chain().game(&game).unwrap();
        assert!(is_news(&table.test.app, &game.to_base58(), &account).unwrap());
        assert_eq!(looks(&table, &game).await.unwrap(), ["stranger joined [7 stranger]/3 for 10"]);
        assert!(!is_news(&table.test.app, &game.to_base58(), &account).unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn a_look_clears_the_joins_that_never_landed() {
        let (table, game) = open().await;
        let (app, address) = (&table.test.app, game.to_base58());
        let games = &app.stores.games;
        let player = app.wallet.address(8).unwrap().to_base58();
        games.save_participant(&address, "8", &player, None, false, 1).unwrap();
        looks(&table, &game).await.unwrap();
        assert!(games.pending_participants(&address).unwrap().is_empty(), "a join without a transaction");

        table.chain().fates.push_back(Fate::Lost);
        assert!(table.join(game, 8).await.is_err());
        looks(&table, &game).await.unwrap();
        assert_eq!(games.pending_participants(&address).unwrap().len(), 1, "it can still land");
        // The bot does not remember the deadline after a restart.
        app.games.unclear.forget(&game);
        table.test.chain.rpc.on(|_, method, _| (method == "getEpochInfo").then(|| Err(RpcError::http(500, "", None))));
        looks(&table, &game).await.unwrap();
        assert_eq!(games.pending_participants(&address).unwrap().len(), 1, "nobody knows");
        let account = table.chain().game(&game).unwrap();
        assert!(is_news(app, &address, &account).unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_join_is_forgotten_after_its_time() {
        let (table, game) = open().await;
        table.chain().fates.push_back(Fate::Lost);
        assert!(table.join(game, 8).await.is_err());
        table.wait(Duration::from_secs(60)).await;
        looks(&table, &game).await.unwrap();
        let games = &table.test.app.stores.games;
        assert!(games.pending_participants(&game.to_base58()).unwrap().is_empty());
        assert_eq!(table.shown().len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_of_a_game_clears_its_joins() {
        let (table, game) = open().await;
        let (games, address) = (&table.test.app.stores.games, game.to_base58());
        table.join_outside(&game, &table.stranger("bob"));
        table.join_outside(&game, &table.stranger("eve"));
        let player = table.test.app.wallet.address(8).unwrap().to_base58();
        games.save_participant(&address, "8", &player, Some("never landed"), false, 1).unwrap();
        table.chain().settle(&game).unwrap();
        assert_eq!(looks(&table, &game).await.unwrap().len(), 1);
        assert!(games.pending_participants(&address).unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_events_of_a_transaction_reach_the_chat() {
        let (table, _) = open().await;
        let app = &table.test.app;
        let game = table.play(super::super::NewGame { max_players: 4, ..table.wish(GameType::Coinflip) }).await;
        table.shown();
        let before = table.chain().ledger.accounts[&game].clone();
        let join = table.join_outside(&game, &table.stranger("bob"));
        // The node with the transaction can have the account from before it.
        let after = table.chain().ledger.accounts.insert(game, before).unwrap();
        note_transaction(app, &game, &join).await.unwrap();
        assert_eq!(table.shown(), ["stranger joined [7 stranger]/4 for 10"]);
        table.chain().ledger.accounts.insert(game, after);

        // It can also miss more than one transaction.
        let before = table.chain().ledger.accounts[&game].clone();
        table.join_outside(&game, &table.stranger("dan"));
        let second = table.join_outside(&game, &table.stranger("eve"));
        let after = table.chain().ledger.accounts.insert(game, before).unwrap();
        let error = note_transaction(app, &game, &second).await.unwrap_err().to_string();
        assert_eq!(error, format!("the RPC has an old state of game {game}"));
        table.chain().ledger.accounts.insert(game, after);

        let (_, end) = table.chain().settle(&game).unwrap();
        // The join is only news from the past now.
        note_transaction(app, &game, &second).await.unwrap();
        assert!(table.shown().is_empty());
        note_transaction(app, &game, &end).await.unwrap();
        let shown = table.shown();
        assert!(
            shown.len() == 1 && shown[0].ends_with(" won 19.6 of [7 stranger stranger stranger]/4 for 20"),
            "{shown:?}"
        );
        note_transaction(app, &game, &end).await.unwrap();
        assert!(table.shown().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_waits_until_its_creation_is_finished() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let app = &table.test.app;
        table.answers(|answers| answers.refusals = 1);
        let created = create(app, table.wish(GameType::Coinflip)).await;
        let Err(CreateError::Pending { game, .. }) = created else { panic!("{created:?}") };
        let (address, games) = (game.to_base58(), &app.stores.games);
        assert_eq!(row(&table, &game).status, GameStatus::Active);
        assert_eq!(open_row(app, &address).unwrap(), None);
        table.join_outside(&game, &table.stranger("bob"));
        assert!(looks(&table, &game).await.unwrap().is_empty());
        // Recovery gave up, so the game goes on without it.
        let signature = games.creation(&address).unwrap().unwrap().transaction_signature;
        let now = now_ms();
        games.schedule_recovery(&address, &signature, "", now, None, now).unwrap();
        games.schedule_recovery(&address, &signature, "", now, None, now + 3_600_000).unwrap();
        assert_eq!(looks(&table, &game).await.unwrap(), ["stranger joined [7 stranger]/3 for 10"]);
        assert_eq!(app.games.program.version(), ContractVersion::V0_2_0);
    }

    #[tokio::test(start_paused = true)]
    async fn events_go_to_the_menus() {
        let table = table().with_menus();
        let place = Place { chat_id: -100, request: None, placeholder: None };
        show(&table.test.app, GameEvent::CreationDelayed { game: Address([1; 32]), place }).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_creation_does_not_hide_a_game() {
        let (table, game) = open().await;
        table.answers(|answers| answers.refusals = 1);
        let created = create(&table.test.app, table.wish(GameType::Coinflip)).await;
        let Err(CreateError::Pending { game: other, .. }) = created else { panic!("{created:?}") };
        let app = &table.test.app;
        assert!(open_row(app, &game.to_base58()).unwrap().is_some());
        assert_eq!(open_row(app, &other.to_base58()).unwrap(), None);
        table.sql("UPDATE pending_game_creations SET state = 'odd'");
        assert!(open_row(app, &other.to_base58()).unwrap().is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_counts_without_the_list_of_players() {
        let (table, game) = open().await;
        for name in ["bob", "eve"] {
            table.join_outside(&game, &table.stranger(name));
        }
        let (_, signature) = table.chain().settle(&game).unwrap();
        table
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "getSignaturesForAddress").then(|| Err(RpcError::http(500, "", None))));
        note_transaction(&table.test.app, &game, &signature).await.unwrap();
        let shown = table.shown();
        assert!(shown[0].ends_with(" won 14.7 of [7]/3 for 15"), "{shown:?}");
        assert_eq!(row(&table, &game).status, GameStatus::Completed);
    }

    #[tokio::test(start_paused = true)]
    async fn events_without_players_change_nothing() {
        let (table, game) = open().await;
        let app = &table.test.app;
        let other = ProgramEvent::TokenFeeWithdrawn(timba_protocol::events::TokenFeeWithdrawn {
            token_mint: Address([1; 32]),
            operator: Address([1; 32]),
            amount: 1,
        });
        note(app, &game, &other, "s").await.unwrap();
        assert!(table.shown().is_empty() && open_row(app, &game.to_base58()).unwrap().is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn the_winner_is_one_of_the_players() {
        let (table, game) = open().await;
        for name in ["bob", "eve"] {
            table.join_outside(&game, &table.stranger(name));
        }
        // As many players as the game had, but others.
        save_players(&table.test.app, &game.to_base58(), &[1, 2, 3].map(|byte| Address([byte; 32]))).unwrap();
        let (_, signature) = table.chain().settle(&game).unwrap();
        note_transaction(&table.test.app, &game, &signature).await.unwrap();
        let shown = table.shown();
        assert!(shown[0].ends_with(" won 14.7 of [7 stranger stranger]/3 for 15"), "{shown:?}");
    }
}
