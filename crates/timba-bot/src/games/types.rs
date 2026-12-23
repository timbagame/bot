//! What menus give to this module, and what they get to draw.

use timba_protocol::contracts::GameType;
use timba_protocol::Address;

use super::GameTerms;

pub use crate::store::games::ChallengedPlayer;
use crate::telegram::harmless;
use crate::tokens::Token;

/// A Telegram user who creates or joins a game. Never a shared account, see
/// [`crate::telegram::author`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Person {
    pub telegram_id: u64,
    /// `@username`, or else the first and last name. The bot remembers it when the person creates or joins.
    pub name: Option<String>,
}

/// Where the message of a new game goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub chat_id: i64,
    /// The message that asked for the game. The message of the game replies to it, and one
    /// message creates one game, also when Telegram delivers it twice.
    pub request: Option<i32>,
    /// The "Creating game…" message, to delete once the game or the failure is shown.
    pub placeholder: Option<i32>,
}

/// A game that a user asks for, after all checks of the menu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewGame {
    pub kind: GameType,
    pub token: Token,
    /// The stake of each player, or the prize of a giveaway, in base units.
    pub amount: u64,
    pub min_players: u32,
    pub max_players: u32,
    pub timeout_seconds: u64,
    /// Only people of the same chat can join.
    pub is_private: bool,
    /// Only these players can join, and the game is private. Empty for everybody.
    pub challenge: Vec<ChallengedPlayer>,
    pub creator: Person,
    pub place: Place,
    /// When the user asked, in milliseconds. The time of the game starts here.
    pub asked_at: i64,
}

impl NewGame {
    /// What the contract has to know. A challenge is always private.
    pub fn terms(&self) -> GameTerms {
        GameTerms {
            kind: self.kind,
            mint: self.token.mint,
            amount: self.amount,
            min_players: self.min_players,
            max_players: self.max_players,
            timeout_seconds: self.timeout_seconds,
            is_private: self.is_private || !self.challenge.is_empty(),
        }
    }
}

/// Why there is no new game. The texts are for the creator only, in HTML: some tell the balance.
/// Call [`refusal_told`](super::refusal_told) when the creator read one, and else
/// [`refusal_untold`](super::refusal_untold).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CreateError {
    /// The creator has too many open games.
    #[error("{0}")]
    TooMany(String),
    /// The creator makes games too fast.
    #[error("{0}")]
    TooFast(String),
    /// The wallet lacks tokens or SOL.
    #[error("{0}")]
    NotEnough(String),
    /// Anything else that left no game.
    #[error("{0}")]
    Refused(String),
    /// The creation was sent, and nobody knows its result yet. Say nothing and keep the
    /// placeholder: recovery finishes the game and shows a [`GameEvent`] for it.
    #[error("the result of the creation {signature} of game {game} is not known yet")]
    Pending { game: Address, signature: String },
}

/// Somebody who joins a game with a button.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinRequest {
    pub game: Address,
    pub player: Person,
    /// The chat of the button. Private games take only players from their own chat.
    pub chat_id: i64,
}

/// The game after a join.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Joined {
    /// `None` when the game already ended, or when nobody can read it now.
    pub game: Option<GameView>,
}

impl Joined {
    /// The toast of the button.
    pub fn text(&self) -> String {
        match &self.game {
            Some(game) => format!("✅ Joined! ({}/{})", game.players.len(), game.max_players),
            None => "✅ Joined!".into(),
        }
    }
}

/// Why a player is not in the game. [`JoinError::text`] is the toast of the button.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum JoinError {
    #[error("no such game")]
    NotFound,
    /// The game has a result.
    #[error("the game is completed")]
    Completed,
    /// The game takes no players any more.
    #[error("the game is not active")]
    Ended,
    #[error("the game is full")]
    Full,
    #[error("the player is already in the game")]
    AlreadyJoined,
    /// The challenge or the private game is for others.
    #[error("the game is for other players: {0}")]
    NotForYou(String),
    /// A join of this player was sent, and nobody knows its result yet. The bot looks again by
    /// itself.
    #[error("the result of the join {signature} is not known yet")]
    Pending { signature: String },
    /// The stake is SOL, and nobody knows yet whether the bot wrapped it. Nothing was joined.
    #[error("the SOL of the player is being wrapped")]
    Wrapping,
    #[error("not enough SOL for the network fees")]
    NotEnoughSol,
    #[error("not enough {0}")]
    NotEnoughTokens(String),
    #[error("the join failed")]
    Failed,
}

impl JoinError {
    pub fn text(&self) -> String {
        match self {
            Self::NotFound => "Game not found or has expired.".into(),
            Self::Completed => "This game has already been completed!".into(),
            Self::Ended => "This game is no longer active!".into(),
            Self::Full => "This game is already full!".into(),
            Self::AlreadyJoined => "You already joined this game.".into(),
            Self::NotForYou(text) => text.clone(),
            Self::Pending { .. } => "Your join is still confirming on Solana. Tap Refresh in a moment.".into(),
            Self::Wrapping => "⏳ Your SOL is still being wrapped on Solana. Try again in a moment.".into(),
            Self::NotEnoughSol => "❌ Not enough SOL for network fees to join. Add SOL and try again.".into(),
            Self::NotEnoughTokens(ticker) => {
                let ticker = harmless(ticker);
                format!("❌ Not enough {ticker} to join this game. Check /balance and try again.")
            }
            Self::Failed => "Failed to join game. Please try again.".into(),
        }
    }
}

/// A wallet in a game.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Player {
    pub address: Address,
    /// `None` for wallets of other apps.
    pub telegram_id: Option<u64>,
    /// The last name that the bot saw.
    pub name: Option<String>,
}

/// How far a game is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stage {
    /// Players can join until `expires_at`. After that the oracle may still pick a winner.
    Open,
    Won {
        winner: Player,
        /// What the winner got, in base units: the pot without the fee. The whole pot for old
        /// games whose fee nobody saved.
        prize: u64,
        /// The transaction with the result, for `https://timba.cc/games/<signature>`.
        signature: Option<String>,
    },
    /// Everybody got the money back, or nobody ever joined.
    Cancelled,
    /// The RPC did not answer. The rest of the view comes from the database.
    Unknown,
}

/// Everything that a message about a game needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GameView {
    pub address: Address,
    pub kind: GameType,
    pub token: Token,
    /// The stake of each player, or the prize of a giveaway, in base units.
    pub amount: u64,
    /// The stakes of all players so far, or the prize of a giveaway.
    pub pot: u64,
    pub min_players: u32,
    pub max_players: u32,
    /// The database keeps it only for challenges, so other finished games show `false`.
    pub is_private: bool,
    /// `None` for old games whose creator nobody saved.
    pub creator: Option<Player>,
    /// In the order of their tickets.
    pub players: Vec<Player>,
    /// Who the creator challenged. Empty for other games.
    pub challenge: Vec<ChallengedPlayer>,
    /// In milliseconds, from the clock of Solana.
    pub created_at: i64,
    pub expires_at: i64,
    /// The chat where the game was created. `None` for games of other apps.
    pub chat_id: Option<i64>,
    pub stage: Stage,
}

/// Something that the chats of a game must see. `handlers::games::show` gets them one after
/// another for each game. The game is in the database before its first event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GameEvent {
    /// A new game of this bot. Shows it in `place`, once.
    Created { game: GameView, place: Place },
    /// A creation that recovery gave up. Tells `place`.
    CreationFailed { game: Address, place: Place },
    /// A creation without a clear result after 3 minutes. Deletes the placeholder of `place` and
    /// says nothing: recovery goes on, and `Created` can still come.
    CreationDelayed { game: Address, place: Place },
    /// A public game that any app created, for the chats that follow all public games.
    Announced { game: GameView },
    /// A new player. The creator of a coinflip joins with the creation and has no event.
    Joined { game: GameView, player: Player },
    /// A player who left with the stake.
    Refunded { game: GameView, player: Player },
    /// The game has a winner: `game.stage` is [`Stage::Won`].
    Completed { game: GameView },
    /// The game ended without a winner: `game.stage` is [`Stage::Cancelled`].
    Cancelled { game: GameView },
}

impl GameEvent {
    pub fn address(&self) -> &Address {
        match self {
            Self::CreationFailed { game, .. } | Self::CreationDelayed { game, .. } => game,
            Self::Created { game, .. }
            | Self::Announced { game }
            | Self::Joined { game, .. }
            | Self::Refunded { game, .. }
            | Self::Completed { game }
            | Self::Cancelled { game } => &game.address,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::ERROR_SHOWN;

    #[test]
    fn every_event_names_its_game() {
        let (address, place) = (Address([1; 32]), Place { chat_id: 1, request: None, placeholder: None });
        let player = Player { address, telegram_id: None, name: None };
        let game = GameView {
            address,
            kind: GameType::Coinflip,
            token: Token { mint: address, ticker: "T".into(), decimals: 0, native: false },
            amount: 1,
            pot: 1,
            min_players: 1,
            max_players: 1,
            is_private: false,
            creator: None,
            players: Vec::new(),
            challenge: Vec::new(),
            created_at: 0,
            expires_at: 0,
            chat_id: None,
            stage: Stage::Open,
        };
        for event in [
            GameEvent::Created { game: game.clone(), place },
            GameEvent::CreationFailed { game: address, place },
            GameEvent::CreationDelayed { game: address, place },
            GameEvent::Announced { game: game.clone() },
            GameEvent::Joined { game: game.clone(), player: player.clone() },
            GameEvent::Refunded { game: game.clone(), player },
            GameEvent::Completed { game: game.clone() },
            GameEvent::Cancelled { game },
        ] {
            assert_eq!(*event.address(), address);
        }
    }

    #[test]
    fn every_reason_not_to_join_fits_in_a_toast() {
        let error = |error: JoinError| {
            let text = error.text();
            assert!(!text.is_empty() && text.chars().count() <= 200, "{text}");
            text
        };
        for (reason, start) in [
            (JoinError::NotFound, "Game not found"),
            (JoinError::Completed, "This game has already been completed!"),
            (JoinError::Ended, "This game is no longer active!"),
            (JoinError::Full, "This game is already full!"),
            (JoinError::AlreadyJoined, "You already joined this game."),
            (JoinError::NotForYou("For Bob.".into()), "For Bob."),
            (JoinError::Pending { signature: "s".into() }, "Your join is still confirming"),
            (JoinError::Wrapping, "⏳ Your SOL is still being wrapped on Solana."),
            (JoinError::NotEnoughSol, "❌ Not enough SOL for network fees"),
            (JoinError::NotEnoughTokens("TIMBA".into()), "❌ Not enough TIMBA to join this game."),
            (JoinError::NotEnoughTokens("ERROR".into()), &format!("❌ Not enough {ERROR_SHOWN} to join this game.")),
            (JoinError::Failed, "Failed to join game."),
        ] {
            assert!(error(reason).starts_with(start), "{start}");
        }
    }
}
