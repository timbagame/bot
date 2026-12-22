//! Games for the tests of this folder.

use timba_protocol::contracts::GameType;
use timba_protocol::Address;
use timba_runtime::time::now_ms;

use crate::games::{ChallengedPlayer, GameView, Player, Stage};
use crate::store::games::{GameMessage, NewGame};
use crate::testing::{test_app_with, TestApp};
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
        creator: player(7, "@alice"),
        players: players.to_vec(),
        challenge: Vec::new(),
        created_at: now_ms(),
        // Half a second more, so that a slow test does not change the text.
        expires_at: now_ms() / 1000 * 1000 + 3_600_999,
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
