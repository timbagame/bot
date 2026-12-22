//! Games for the tests of this folder.

use serde_json::json;
use timba_protocol::contracts::GameType;
use timba_protocol::Address;
use timba_runtime::time::now_ms;

use crate::games::{ChallengedPlayer, GameView, Player, Stage};
use crate::store::games::{GameMessage, NewGame, CANCELLED};
use crate::testing::{test_app_with, TestApp};
use crate::tokens::registry::USDC_MINT;
use crate::tokens::Token;

pub const GAME: Address = Address([9; 32]);
pub const GROUP: i64 = -100;

/// An app without prices.
pub fn app() -> TestApp {
    test_app_with(|config| config.prices_enabled = false)
}

/// A player of this bot. The wallet has the ID in every byte.
pub fn player(id: u8, name: &str) -> Player {
    let name = Some(name).filter(|name| !name.is_empty()).map(str::to_string);
    Player { address: Address([id; 32]), telegram_id: Some(id.into()), name }
}

/// Somebody with another app.
pub fn stranger(id: u8) -> Player {
    Player { telegram_id: None, ..player(id, "") }
}

pub fn challenged(id: u8, name: &str) -> ChallengedPlayer {
    ChallengedPlayer { telegram_id: id.to_string(), display_name: name.into() }
}

/// A coinflip for 1.5 TIMBA in the group, created by `@alice`. It ends in an hour.
pub fn coinflip(players: &[Player]) -> GameView {
    GameView {
        address: GAME,
        kind: GameType::Coinflip,
        token: Token { mint: Address([5; 32]), ticker: "TIMBA".into(), decimals: 6, native: false },
        amount: 1_500_000,
        pot: 1_500_000 * players.len() as u64,
        min_players: 2,
        max_players: 3,
        is_private: false,
        creator: Some(player(7, "@alice")),
        players: players.to_vec(),
        challenge: Vec::new(),
        created_at: now_ms(),
        // Half a minute more, so that a test that takes some time does not change the text.
        expires_at: now_ms() + 3_630_000,
        chat_id: Some(GROUP),
        stage: Stage::Open,
    }
}

pub fn won(players: &[Player], winner: &Player) -> GameView {
    let stage = Stage::Won { winner: winner.clone(), prize: 2_970_000, signature: Some("sig1".into()) };
    GameView { stage, ..coinflip(players) }
}

/// Saves a game with its messages in these chats. The ID of each message is 50 and its position.
pub fn save(test: &TestApp, game: &GameView, chats: &[i64]) {
    let games = &test.app.stores.games;
    let address = game.address.to_base58();
    let row = NewGame {
        game_address: &address,
        creator_telegram_id: "7",
        amount: game.amount,
        game_type: game.kind.name(),
        chat_id: game.chat_id,
        created_at: game.created_at,
        ..NewGame::default()
    };
    games.save_game(&row).unwrap();
    for (chat_id, message_id) in chats.iter().zip(50..) {
        games.save_message(&address, GameMessage { chat_id: *chat_id, message_id }, now_ms()).unwrap();
    }
}

/// Saves a finished coinflip for 1.5 USDC of the people with these IDs, the creator first. It
/// ended at this time. Without a winner it was cancelled.
pub fn play(test: &TestApp, id: u8, people: &[u64], winner: Option<u64>, ended_at: i64) -> Address {
    let (app, address) = (&test.app, Address([id; 32]));
    let (game, usdc) = (address.to_base58(), USDC_MINT.to_base58());
    let wallet = |id: u64| app.wallet.address(id).unwrap().to_base58();
    let row = NewGame {
        game_address: &game,
        creator_telegram_id: &people[0].to_string(),
        amount: 1_500_000,
        game_type: "coinflip",
        token_mint: Some(&usdc),
        token_ticker: Some("USDC"),
        max_players: Some(3),
        chat_id: Some(GROUP),
        created_at: ended_at - 1,
        ..NewGame::default()
    };
    let games = &app.stores.games;
    games.save_game(&row).unwrap();
    for person in people {
        let (id, wallet) = (person.to_string(), wallet(*person));
        games.save_player(&wallet, &id, None).unwrap();
        games.save_participant(&game, &id, &wallet, None, true, ended_at - 1).unwrap();
    }
    let pot = winner.map(|_| 1_500_000 * people.len() as u64);
    games.complete_game(&game, &winner.map_or_else(|| CANCELLED.into(), wallet), ended_at, pot).unwrap();
    address
}

/// Saves the name of a user.
pub fn name(test: &TestApp, id: u64, name: &str) {
    let wallet = test.app.wallet.address(id).unwrap().to_base58();
    test.app.stores.games.save_player(&wallet, &id.to_string(), Some(name)).unwrap();
}

/// An app where USDC costs a dollar.
pub fn app_with_prices() -> TestApp {
    let test = test_app_with(|config| config.price_url = "https://prices.example/v3".into());
    test.http.json("https://prices.example/v3", 200, json!({ USDC_MINT.to_base58(): { "usdPrice": 1.0 } }));
    test
}

/// Changes a database behind the back of the bot, for example to make it unreadable.
pub fn damage(test: &TestApp, database: &str, sql: &str) {
    rusqlite::Connection::open(test.dir.path().join(database)).unwrap().execute_batch(sql).unwrap();
}
