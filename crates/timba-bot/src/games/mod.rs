//! Games: what happens on Solana, at the oracle and in the game database.
//!
//! Nothing here writes to Telegram. Menus call these functions and draw a [`GameView`]:
//!
//! - [`create`] and [`join`] pay in a task of their own, so a dropped future stops no payment.
//! - [`view`] reads one game, [`active_games`], [`chat_games`] and [`public_games`] read lists.
//! - [`minimum`], [`Program`] and [`Oracle`] know the rules of new games.
//!
//! What a chat must see later comes to `handlers::games::show` as a [`GameEvent`]: a new game,
//! players, results, and creations that recovery finished. It returns an error while no chat has
//! the message, and the same event then comes again.
//!
//! All work on one game runs one after another, in the order in which it started.

mod completion;
mod create;
mod events;
mod expiry;
mod join;
mod operator;
pub mod oracle;
pub mod program;
mod recovery;
mod startup;
#[cfg(test)]
pub mod testing;
mod types;
mod view;

use timba_protocol::contracts::ContractVersion;
use timba_protocol::Address;

pub use completion::{completed, CompletedGame};
pub use create::{create, minimum};
pub use events::follow;
pub use expiry::{clean_up, expire, KEPT_DAYS};
pub use join::join;
pub use operator::{close_orphans, print_creations, resolve_creation};
pub use oracle::{Commitment, Oracle, OracleError, OracleStats, PolicyProblem, TokenPolicy};
pub use program::{GameTerms, Program};
pub use recovery::{recover, resume_recovery};
pub use startup::start;
pub use types::{
    ChallengedPlayer, CreateError, GameEvent, GameView, JoinError, JoinRequest, Joined, NewGame, Person, Place, Player,
    Stage,
};
pub use view::{active_games, chat_games, public_games, view};

use crate::http::Http;
use crate::telegram::order::Sequencer;
use crate::wallet::Wallet;

/// The clients of the games, and what the bot remembers about games in progress.
pub struct Games {
    pub oracle: Oracle,
    pub program: Program,
    /// The work on each game. The router keeps its own order for button presses, so that a press
    /// can wait here while it holds its place there.
    order: Sequencer,
}

impl Games {
    pub fn new(wallet: &Wallet, http: Http, version: ContractVersion, url: &str, token: Option<String>) -> Self {
        Self {
            oracle: Oracle::new(http, url, token),
            program: Program::new(wallet.rpc().clone(), version),
            order: Sequencer::default(),
        }
    }

    /// How many games have work in progress or waiting, for `/status`.
    pub fn busy(&self) -> usize {
        self.order.keys()
    }
}

/// Reads the address of a game from a button or the database.
pub fn parse_address(text: &str) -> Option<Address> {
    Address::parse(text).ok()
}
