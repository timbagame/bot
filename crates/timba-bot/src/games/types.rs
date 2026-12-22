//! What menus give to this module, and what they get to draw.

use timba_protocol::contracts::GameType;
use timba_protocol::Address;

use super::PolicyProblem;
use crate::error::GENERIC_ERROR;
pub use crate::store::games::ChallengedPlayer;
use crate::tokens::Token;

/// A Telegram user who creates or joins a game. Never a shared account, see
/// [`crate::telegram::author`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Person {
    pub telegram_id: u64,
    /// `@username`, or else the first and last name. The bot remembers it for later messages.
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
    /// Only people of the same chat can join. A challenge is always private.
    pub is_private: bool,
    /// Only these players can join. Empty for everybody.
    pub challenge: Vec<ChallengedPlayer>,
    pub creator: Person,
    pub place: Place,
    /// When the user asked, in milliseconds. The time of the game starts here.
    pub asked_at: i64,
}

/// Why there is no new game.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CreateError {
    /// Nothing was created. Holds the text for the user.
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
    /// `None` when the oracle already ended the game.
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
            Self::NotEnoughSol => "❌ Not enough SOL for network fees to join. Add SOL and try again.".into(),
            Self::NotEnoughTokens(ticker) => {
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
        /// What the winner got, in base units: the pot without the fee.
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
    pub is_private: bool,
    pub creator: Player,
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
/// another for each game.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GameEvent {
    /// A new game of this bot. Shows it in `place`, once.
    Created { game: GameView, place: Place },
    /// A creation that recovery gave up. Tells `place`.
    CreationFailed { game: Address, place: Place },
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
            Self::CreationFailed { game, .. } => game,
            Self::Created { game, .. }
            | Self::Announced { game }
            | Self::Joined { game, .. }
            | Self::Refunded { game, .. }
            | Self::Completed { game }
            | Self::Cancelled { game } => &game.address,
        }
    }
}

impl CreateError {
    /// A failure that the user cannot do anything about.
    pub(super) fn generic() -> Self {
        Self::Refused(GENERIC_ERROR.into())
    }
}

impl From<PolicyProblem> for CreateError {
    fn from(problem: PolicyProblem) -> Self {
        Self::Refused(problem.text().into())
    }
}
