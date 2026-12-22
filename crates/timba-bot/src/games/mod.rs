//! Games: what happens on Solana, at the oracle and in the game database.
//!
//! Nothing here writes to Telegram. Menus call these functions and draw a [`GameView`]:
//!
//! - [`create`] and [`join`] pay in a task of their own, so a dropped future stops no payment.
//! - [`refusal_told`] ends a creation that was refused, once its creator read the reason. After
//!   [`refusal_untold`], recovery tells that there is no game.
//! - [`view`] reads one game, and [`refresh`] first shows and saves what the bot missed.
//! - [`active_games`], [`chat_games`] and [`public_games`] read lists.
//! - [`minimum`], [`Program`] and [`Oracle`] know the rules of new games.
//!
//! What a chat must see later comes to `handlers::games::show` as a [`GameEvent`]: a new game,
//! players, results, and creations that recovery finished. After an error, all but a result comes
//! again. The menus themselves remember which chats miss the message of a game.
//!
//! All work on one game runs one after another, in the order in which it started.

mod completion;
mod create;
mod events;
mod expiry;
mod funds;
mod history;
mod join;
mod operator;
pub mod oracle;
pub mod program;
mod progress;
mod public;
mod recovery;
mod settle;
mod startup;
#[cfg(test)]
pub mod testing;
mod types;
mod unclear;
mod view;

use timba_protocol::contracts::ContractVersion;
use timba_protocol::Address;

pub use completion::{completed, CompletedGame};
pub use create::{create, minimum, refusal_told, refusal_untold};
pub use events::follow;
pub use expiry::{clean_up, expire, KEPT_DAYS};
pub use join::join;
pub use operator::{close_orphans, list_creations, resolve_creation};
pub use oracle::{Commitment, Oracle, OracleError, OracleStats, PolicyProblem, TokenPolicy};
pub use program::{GameTerms, Program};
pub use progress::refresh;
pub use public::public_games;
pub use recovery::{recover, resume_recovery};
pub use startup::start;
pub use types::{
    ChallengedPlayer, CreateError, GameEvent, GameView, JoinError, JoinRequest, Joined, NewGame, Person, Place, Player,
    Stage,
};
pub use view::{active_games, chat_games, view};

use crate::cache::Cache;
use crate::http::Http;
use crate::telegram::order::{Sequencer, Turn};
use crate::wallet::Wallet;

/// The clients of the games, and what the bot remembers about games in progress.
pub struct Games {
    pub oracle: Oracle,
    pub program: Program,
    /// The work on each game. The updates of each user have an order of their own, so a press waits
    /// here for the presses of other people.
    order: Sequencer,
    public: public::PublicList,
    /// Payments whose result nobody knows yet.
    unclear: unclear::Unclear,
    /// How often in a row a game could not be settled. The next try waits for the end of the entry.
    pauses: Cache<Address, u32>,
    #[cfg(test)]
    stand_in: testing::StandIn,
}

/// The most games whose settlement can wait at the same time.
const MOST_PAUSES: usize = 1_000;

impl Games {
    pub fn new(wallet: &Wallet, http: Http, version: ContractVersion, url: &str, token: Option<String>) -> Self {
        Self {
            oracle: Oracle::new(http, url, token),
            program: Program::new(wallet.rpc().clone(), version),
            order: Sequencer::default(),
            public: public::PublicList::default(),
            unclear: unclear::Unclear::default(),
            pauses: Cache::new(MOST_PAUSES),
            #[cfg(test)]
            stand_in: testing::StandIn::default(),
        }
    }

    /// How many games have work in progress or waiting, for `/status`.
    pub fn busy(&self) -> usize {
        self.order.keys()
    }

    /// The next place in the work on a game.
    fn line(&self, game: &Address) -> Turn {
        self.order.enqueue(game.to_base58())
    }

    /// Forgets a game that is over.
    fn forget(&self, game: &Address) {
        self.unclear.forget(game);
        self.pauses.remove(game);
        self.public.changed();
    }
}

/// Reads the address of a game from a button or the database.
pub fn parse_address(text: &str) -> Option<Address> {
    Address::parse(text).ok()
}
