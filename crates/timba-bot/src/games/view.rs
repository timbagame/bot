//! Reading games for messages and lists.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::{SYSTEM_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::Address;
use timba_runtime::warn;

use super::{parse_address, progress, GameView, Player, Stage};
use crate::app::App;
use crate::store::games::{Game, GameStatus, NewGame, CANCELLED};
use crate::store::StoreError;
use crate::tokens::Token;

const PUBLIC_LIFE: Duration = Duration::from_secs(8);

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

/// Every public game that takes players, also those of other apps. The first one ends first. The
/// list is at most 8 seconds old.
pub async fn public_games(app: &Arc<App>) -> anyhow::Result<Arc<Vec<GameView>>> {
    let now = app.wallet.chain_time().await * 1000;
    if let Some(games) = app.games.public.get(&()) {
        let is_open = |game: &GameView| game.expires_at > now;
        if games.iter().all(is_open) {
            return Ok(games);
        }
        return Ok(Arc::new(games.iter().filter(|game| is_open(game)).cloned().collect()));
    }
    let mut games = Vec::new();
    for (address, account) in app.games.program.all_games().await? {
        if account.is_private || expires_at(&account) <= now {
            continue;
        }
        let row = app.stores.games.game(&address.to_base58())?;
        match open_view(app, &address, &account, row.as_ref()).await {
            Ok(game) => games.push(game),
            Err(error) => warn!("The public game {address} is left out: {error:#}"),
        }
    }
    games.sort_by_key(|game| (game.expires_at, game.created_at));
    let games = Arc::new(games);
    app.games.public.put((), games.clone(), PUBLIC_LIFE);
    Ok(games)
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
    let creator = row.creator_telegram_id.parse().ok().map(|id| app.wallet.address(id)).transpose()?;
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
