//! Reading games for messages and lists.

use std::sync::Arc;

use timba_protocol::address::{SYSTEM_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::Address;
use timba_runtime::warn;

use super::{parse_address, progress, GameView, Player, Stage};
use crate::app::App;
use crate::store::games::{Game, GameStatus, NewGame, CANCELLED};
use crate::store::StoreError;
use crate::tokens::Token;

/// One game, from the chain while it is open and from the database after that. `None` for a game
/// that nobody knows. A game of another app is saved, so that players can join it here.
pub async fn view(app: &Arc<App>, game: &Address) -> anyhow::Result<Option<GameView>> {
    let row = app.stores.games.game(&game.to_base58())?;
    if let Some(row) = row.as_ref().filter(|row| row.status == GameStatus::Completed) {
        return ended_view(app, row).await.map(Some);
    }
    match (app.games.program.game(game).await, row) {
        (Ok(Some(account)), Some(row)) => open_view(app, game, &account, Some(&row)).await.map(Some),
        (Ok(Some(account)), None) => match adopt(app, game, &account).await? {
            Some(row) => open_view(app, game, &account, Some(&row)).await.map(Some),
            None => Ok(None),
        },
        (Ok(None), None) => Ok(None),
        (Err(error), None) => Err(error.into()),
        // The result of a game reaches the database a moment after the end.
        (Ok(None), Some(row)) => stored_view(app, &row, Stage::Unknown).await.map(Some),
        (Err(error), Some(row)) => {
            warn!("Game {game} is not readable now: {error}");
            stored_view(app, &row, Stage::Unknown).await.map(Some)
        }
    }
}

/// The open games that a user created or joined, for `/active` in a private chat.
pub async fn active_games(app: &Arc<App>, telegram_id: u64) -> anyhow::Result<Vec<GameView>> {
    open_views(app, app.stores.games.active_games(&telegram_id.to_string())?).await
}

/// The open games of a chat, for `/active` in a group.
pub async fn chat_games(app: &Arc<App>, chat_id: i64) -> anyhow::Result<Vec<GameView>> {
    open_views(app, app.stores.games.active_games_by_chat(chat_id)?).await
}

/// Rows whose account is gone are left out: their result is on its way.
async fn open_views(app: &App, rows: Vec<Game>) -> anyhow::Result<Vec<GameView>> {
    let named = |row: Game| Some((parse_address(&row.game_address)?, row));
    let (addresses, rows): (Vec<Address>, Vec<Game>) = rows.into_iter().filter_map(named).unzip();
    let accounts = app.games.program.games(&addresses).await?;
    let mut games = Vec::new();
    for ((address, row), account) in addresses.iter().zip(&rows).zip(accounts) {
        let game = match account {
            Ok(Some(account)) => open_view(app, address, &account, Some(row)).await,
            Ok(None) => continue,
            Err(error) => Err(error.into()),
        };
        match game {
            Ok(game) => games.push(game),
            Err(error) => warn!("The game {address} is left out: {error:#}"),
        }
    }
    Ok(games)
}

/// When a game stops taking players, in milliseconds.
pub(super) fn expires_at(account: &GameAccount) -> i64 {
    millis(account.created_at.saturating_add(account.timeout))
}

pub(super) fn millis(seconds: u64) -> i64 {
    i64::try_from(seconds.saturating_mul(1000)).unwrap_or(i64::MAX)
}

/// The stake of each player, or the prize of a giveaway.
pub(super) fn amount(account: &GameAccount) -> u64 {
    match account.game_type {
        GameType::Coinflip => account.ticket_amount,
        GameType::Giveaway => account.total_amount,
    }
}

/// Saves a game that another app created. `None` when it takes no players any more.
pub(super) async fn adopt(app: &App, game: &Address, account: &GameAccount) -> anyhow::Result<Option<Game>> {
    if expires_at(account) <= app.wallet.chain_time().await * 1000 {
        return Ok(None);
    }
    let token = token_of(app, &account.token_mint, None).await?;
    let (address, creator) = (game.to_base58(), account.creator.to_base58());
    let games = &app.stores.games;
    let owner = games.player_telegram_id(&creator)?.unwrap_or_else(|| creator.clone());
    games.save_player(&creator, &owner, None)?;
    save(app, game, account, &token, &owner, None)?;
    progress::remember(app, &address, account).await?;
    Ok(games.game(&address)?)
}

/// Saves what the chain says about a game.
pub(super) fn save(
    app: &App,
    game: &Address,
    account: &GameAccount,
    token: &Token,
    creator: &str,
    chat_id: Option<i64>,
) -> Result<(), StoreError> {
    let (address, mint) = (game.to_base58(), account.token_mint.to_base58());
    let (created_at, expires_at) = (millis(account.created_at), expires_at(account));
    app.stores.games.save_game(&NewGame {
        game_address: &address,
        creator_telegram_id: creator,
        amount: amount(account),
        game_type: account.game_type.name(),
        token_mint: Some(&mint),
        token_ticker: Some(&token.ticker),
        max_players: Some(account.max_tickets),
        min_players: Some(account.min_tickets),
        chat_id,
        timeout_seconds: i64::try_from(account.timeout).ok(),
        expires_at: Some(expires_at),
        created_at,
    })?;
    app.stores.games.set_game_chain_timing(&address, created_at, expires_at)
}

/// The token of a game. `ticker` is the one that its first message used.
pub(super) async fn token_of(app: &App, mint: &Address, ticker: Option<&str>) -> anyhow::Result<Token> {
    let token = app.tokens.by_address(mint).await;
    let mut token = token.map_err(|problem| anyhow::anyhow!("the token {mint} is not usable: {problem:?}"))?;
    if let Some(ticker) = ticker.filter(|ticker| !ticker.is_empty()) {
        token.native = token.mint == WRAPPED_SOL_MINT && ticker == "SOL";
        token.ticker = ticker.into();
    }
    Ok(token)
}

pub(super) fn player(app: &App, address: Address) -> Result<Player, StoreError> {
    let players = &app.stores.games;
    // For wallets of other apps, the ID in the database is the address.
    let id = players.player_telegram_id(&address.to_base58())?;
    let telegram_id: Option<u64> = id.and_then(|id| id.parse().ok());
    let name = match telegram_id {
        Some(id) => players.player_display_name(&id.to_string())?,
        None => None,
    };
    Ok(Player { address, telegram_id, name })
}

pub(super) fn players(app: &App, addresses: impl IntoIterator<Item = Address>) -> Result<Vec<Player>, StoreError> {
    addresses.into_iter().map(|address| player(app, address)).collect()
}

/// A game that is on the chain now.
pub(super) async fn open_view(
    app: &App,
    game: &Address,
    account: &GameAccount,
    row: Option<&Game>,
) -> anyhow::Result<GameView> {
    Ok(GameView {
        address: *game,
        kind: account.game_type,
        token: token_of(app, &account.token_mint, row.and_then(|row| row.token_ticker.as_deref())).await?,
        amount: amount(account),
        pot: account.total_amount,
        min_players: account.min_tickets,
        max_players: account.max_tickets,
        is_private: account.is_private,
        creator: Some(player(app, account.creator)?),
        players: players(app, account.participants.iter().copied())?,
        challenge: app.stores.games.challenge(&game.to_base58())?,
        created_at: millis(account.created_at),
        expires_at: expires_at(account),
        chat_id: row.and_then(|row| row.chat_id),
        stage: Stage::Open,
    })
}

/// A game with a result.
async fn ended_view(app: &App, row: &Game) -> anyhow::Result<GameView> {
    let winner = row.winner_address.as_deref().filter(|winner| *winner != CANCELLED);
    // Older versions stored the address of the system program for a game without a winner.
    let Some(winner) = winner.and_then(parse_address).filter(|winner| *winner != SYSTEM_PROGRAM_ID) else {
        return stored_view(app, row, Stage::Cancelled).await;
    };
    let mut game = stored_view(app, row, Stage::Unknown).await?;
    let prize = game.pot.saturating_sub(row.fee_amount_raw.unwrap_or(0));
    game.stage = Stage::Won { winner: player(app, winner)?, prize, signature: row.completion_signature.clone() };
    Ok(game)
}

/// A game as the database knows it.
pub(super) async fn stored_view(app: &App, row: &Game, stage: Stage) -> anyhow::Result<GameView> {
    let games = &app.stores.games;
    let address = &row.game_address;
    let mint = row.token_mint.as_deref().unwrap_or(&app.config.default_token.mint);
    let unreadable = |what: &str| anyhow::anyhow!("the {what} of the game {address} is not readable");
    let mint = parse_address(mint).ok_or_else(|| unreadable("token"))?;
    let addresses: Vec<Address> =
        games.participant_addresses(address)?.iter().filter_map(|address| parse_address(address)).collect();
    let players = players(app, addresses)?;
    let kind = GameType::from_name(&row.game_type).unwrap_or(GameType::Coinflip);
    let pot = match (row.total_amount, kind) {
        (Some(pot), _) => pot,
        (None, GameType::Giveaway) => row.amount,
        (None, GameType::Coinflip) => row.amount.saturating_mul(players.len() as u64),
    };
    // An account that Telegram uses for many people has no wallet.
    let creator = row.creator_telegram_id.parse().ok().and_then(|id| app.wallet.address(id).ok());
    let creator = creator.or_else(|| parse_address(&row.creator_telegram_id));
    let challenge = games.challenge(address)?;
    let timeout = row.timeout_seconds.unwrap_or_default().saturating_mul(1000);
    Ok(GameView {
        address: parse_address(address).ok_or_else(|| unreadable("address"))?,
        kind,
        token: token_of(app, &mint, row.token_ticker.as_deref()).await?,
        amount: row.amount,
        pot,
        min_players: row.min_players.unwrap_or(1),
        max_players: row.max_players.unwrap_or(players.len() as u32),
        is_private: !challenge.is_empty(),
        creator: creator.map(|creator| player(app, creator)).transpose()?,
        players,
        challenge,
        created_at: row.created_at,
        expires_at: row.expires_at.unwrap_or(row.created_at.saturating_add(timeout)),
        chat_id: row.chat_id,
        stage,
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{table, Table, ONE, SOL, TIMBA};
    use super::super::{ChallengedPlayer, NewGame as Wish};
    use super::*;

    fn row(table: &Table, game: &Address) -> Game {
        table.test.app.stores.games.game(&game.to_base58()).unwrap().unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn a_view_knows_games_of_this_bot_and_of_others() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let own = table.play(table.wish(GameType::Coinflip)).await;
        let game = view(app, &own).await.unwrap().unwrap();
        assert_eq!((game.stage, game.chat_id, game.players.len()), (Stage::Open, Some(-100), 1));

        let bob = table.stranger("bob");
        let other = table.create_outside(&bob, &table.wish(GameType::Giveaway));
        let game = view(app, &other).await.unwrap().unwrap();
        assert_eq!((game.kind, game.amount, game.pot, game.chat_id), (GameType::Giveaway, 5 * ONE, 5 * ONE, None));
        let creator = game.creator.unwrap();
        assert_eq!((creator.telegram_id, creator.name), (None, None));
        assert_eq!(row(&table, &other).creator_telegram_id, creator.address.to_base58(), "players can join it here");

        let late = table.create_outside(&bob, &table.wish(GameType::Coinflip));
        table.wait(Duration::from_secs(600)).await;
        assert_eq!(view(app, &late).await.unwrap(), None, "it takes no players any more");
        assert_eq!(view(app, &Address([9; 32])).await.unwrap(), None);
        table.test.chain.rpc.on(|_, _, _| Some(Err(RpcError::http(500, "", None))));
        assert!(view(app, &late).await.is_err());
        assert!(view(app, &Address([9; 32])).await.is_err());
        assert_eq!(view(app, &own).await.unwrap().unwrap().stage, Stage::Unknown);
        table.test.sql("games.sqlite", "UPDATE games SET creator_telegram_id = '777000'");
        assert_eq!(view(app, &own).await.unwrap().unwrap().creator, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_without_an_account_waits_for_its_result() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.chain().ledger.accounts.remove(&game);
        let shown = view(&table.test.app, &game).await.unwrap().unwrap();
        assert_eq!((shown.address, shown.stage, shown.pot), (game, Stage::Unknown, 5 * ONE));
    }

    #[tokio::test(start_paused = true)]
    async fn lists_have_the_open_games_of_a_user_and_of_a_chat() {
        let table = table();
        let app = &table.test.app;
        for id in [7, 8] {
            table.user(id, SOL, 90 * ONE);
        }
        let mut elsewhere = table.wish(GameType::Coinflip);
        elsewhere.place.chat_id = -300;
        let [first, second, gone] = [table.wish(GameType::Coinflip), elsewhere, table.wish(GameType::Coinflip)];
        let (first, second, gone) = (table.play(first).await, table.play(second).await, table.play(gone).await);
        table.join(first, 8).await.unwrap();
        table.chain().ledger.accounts.remove(&gone);
        let sorted = |games: Vec<GameView>| {
            let mut games: Vec<Address> = games.iter().map(|game| game.address).collect();
            games.sort();
            games
        };
        let mut both = vec![first, second];
        both.sort();
        assert_eq!(sorted(active_games(app, 7).await.unwrap()), both);
        assert_eq!(sorted(active_games(app, 8).await.unwrap()), [first]);
        assert_eq!(sorted(chat_games(app, -100).await.unwrap()), [first]);
        assert_eq!(sorted(chat_games(app, -300).await.unwrap()), [second]);
        assert!(chat_games(app, -1).await.unwrap().is_empty());
        // One unreadable game does not hide the others.
        table.chain().ledger.accounts.get_mut(&first).unwrap().data = vec![1; 9];
        assert_eq!(sorted(active_games(app, 7).await.unwrap()), [second]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_is_over_comes_from_the_database() {
        let table = table();
        let app = &table.test.app;
        let creator = table.user(7, SOL, 90 * ONE);
        let rival = ChallengedPlayer { telegram_id: "8".into(), display_name: "@bob".into() };
        let wish = Wish { challenge: vec![rival], ..table.wish(GameType::Coinflip) };
        let game = table.play(wish).await;
        let key = game.to_base58();
        for (winner, stage) in [
            (CANCELLED.to_string(), Stage::Cancelled),
            (SYSTEM_PROGRAM_ID.to_base58(), Stage::Cancelled),
            ("nobody".to_string(), Stage::Cancelled),
        ] {
            app.stores.games.complete_game(&key, &winner, 1, None).unwrap();
            let shown = view(app, &game).await.unwrap().unwrap();
            assert_eq!((shown.stage, shown.pot, shown.is_private), (stage, 5 * ONE, true), "{winner}");
        }
        let ended = |fee, total| Game {
            winner_address: Some(creator.to_base58()),
            total_amount: total,
            fee_amount_raw: fee,
            ..row(&table, &game)
        };
        for (row, pot, prize) in [
            (ended(Some(2), Some(100)), 100, 98),
            (ended(None, Some(100)), 100, 100),
            (ended(None, None), 5 * ONE, 5 * ONE),
        ] {
            let shown = ended_view(app, &row).await.unwrap();
            let Stage::Won { winner, prize: paid, signature: None } = shown.stage else { panic!("{:?}", shown.stage) };
            assert_eq!((winner.telegram_id, shown.pot, paid), (Some(7), pot, prize));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn old_rows_can_miss_most_fields() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        let bare = Game {
            token_mint: None,
            token_ticker: None,
            max_players: None,
            min_players: None,
            expires_at: None,
            timeout_seconds: Some(60),
            created_at: 1_000,
            chat_id: None,
            creator_telegram_id: "unknown".into(),
            ..row(&table, &game)
        };
        let shown = stored_view(app, &bare, Stage::Unknown).await.unwrap();
        assert_eq!((shown.token.mint, shown.min_players, shown.max_players), (TIMBA, 1, 1));
        assert_eq!((shown.expires_at, shown.creator), (61_000, None));
        let without = Game { timeout_seconds: None, ..bare.clone() };
        assert_eq!(stored_view(app, &without, Stage::Unknown).await.unwrap().expires_at, 1_000);
        let giveaway = Game { game_type: "giveaway".into(), ..bare.clone() };
        assert_eq!(stored_view(app, &giveaway, Stage::Unknown).await.unwrap().pot, 5 * ONE);
        for (row, what) in [
            (Game { token_mint: Some("mint".into()), ..bare.clone() }, "token"),
            (Game { game_address: "game".into(), ..bare }, "address"),
        ] {
            let error = stored_view(app, &row, Stage::Unknown).await.unwrap_err().to_string();
            assert_eq!(error, format!("the {what} of the game {} is not readable", row.game_address));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_ticker_says_whether_a_stake_was_native() {
        let table = table();
        let token = async |ticker| token_of(&table.test.app, &WRAPPED_SOL_MINT, ticker).await.unwrap();
        for (ticker, shown, native) in [(Some("SOL"), "SOL", true), (Some("WSOL"), "WSOL", false)] {
            let token = token(ticker).await;
            assert_eq!((token.ticker.as_str(), token.native), (shown, native));
        }
        assert_eq!(token(Some("")).await, token(None).await);
        let odd = token_of(&table.test.app, &TIMBA, Some("SOL")).await.unwrap();
        assert!(!odd.native, "another token can have the same name");
        assert!(token_of(&table.test.app, &Address([8; 32]), None).await.is_err());
    }
}
