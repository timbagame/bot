//! Which state of each game its messages show, and when they may change again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use timba_protocol::Address;
use tokio::time::Instant;

use super::card::is_over;
use crate::games::GameView;

/// The time between two edits of an open game, so that many players do not exhaust Telegram.
pub const PAUSE: Duration = Duration::from_secs(5);
/// Games without news for this time are forgotten.
const MEMORY: Duration = Duration::from_secs(15 * 60);

/// The newest state of a game, with a number that no other state has.
#[derive(Clone)]
pub struct Version {
    pub number: u64,
    pub game: Arc<GameView>,
}

struct Entry {
    newest: Version,
    /// The number of the state that the messages show, or are about to.
    drawn: u64,
    /// Whether a task brings the messages up to date.
    updating: bool,
    rest_until: Instant,
}

/// The states of the games with news.
#[derive(Default)]
pub struct Board(Mutex<(u64, HashMap<Address, Entry>)>);

impl Board {
    fn lock(&self) -> MutexGuard<'_, (u64, HashMap<Address, Entry>)> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Stores a new state, and returns the newest one. A game that is over stays over.
    fn store(&self, game: GameView, change: impl FnOnce(&mut Entry)) -> Version {
        let mut board = self.lock();
        let (last, games) = &mut *board;
        games.retain(|_, entry| entry.updating || entry.rest_until.elapsed() <= MEMORY);
        if let Some(entry) = games.get(&game.address).filter(|entry| is_over(&entry.newest.game) && !is_over(&game)) {
            return entry.newest.clone();
        }
        *last += 1;
        let (address, newest) = (game.address, Version { number: *last, game: Arc::new(game) });
        let entry = games.entry(address).or_insert_with(|| Entry {
            newest: newest.clone(),
            drawn: 0,
            updating: false,
            rest_until: Instant::now(),
        });
        entry.newest = newest;
        change(entry);
        entry.newest.clone()
    }

    /// Stores the state of an open game. Returns whether the caller must start a task that brings
    /// the messages up to date with [`Board::next`].
    pub fn change(&self, game: GameView) -> bool {
        let mut starts = false;
        self.store(game, |entry| starts = !std::mem::replace(&mut entry.updating, true));
        starts
    }

    /// Stores a state whose messages the caller edits. No task edits them after that.
    pub fn draw(&self, game: GameView) -> Version {
        self.store(game, |entry| entry.drawn = entry.newest.number)
    }

    /// The state that a chat has to see: the newest one, or this one for a game without news.
    pub fn newest_or(&self, game: GameView) -> Version {
        self.newest(&game.address).unwrap_or_else(|| self.draw(game))
    }

    /// Waits for the next state to draw. `None` ends the task.
    pub async fn next(&self, game: &Address) -> Option<Version> {
        let rest_until = self.unless_drawn(game, |entry| entry.rest_until)?;
        tokio::time::sleep_until(rest_until).await;
        self.unless_drawn(game, |entry| {
            entry.drawn = entry.newest.number;
            entry.rest_until = Instant::now() + PAUSE;
            entry.newest.clone()
        })
    }

    fn unless_drawn<T>(&self, game: &Address, read: impl FnOnce(&mut Entry) -> T) -> Option<T> {
        let mut board = self.lock();
        let entry = board.1.get_mut(game)?;
        entry.updating = entry.drawn != entry.newest.number;
        entry.updating.then(|| read(entry))
    }

    /// Whether the messages still have to show this state.
    pub fn is_drawn(&self, game: &Address, number: u64) -> bool {
        self.lock().1.get(game).is_some_and(|entry| entry.drawn == number)
    }

    pub fn newest(&self, game: &Address) -> Option<Version> {
        self.lock().1.get(game).map(|entry| entry.newest.clone())
    }
}

#[cfg(test)]
mod tests {
    use tokio::time::advance;

    use super::super::testing::{coinflip, player, won, GAME};
    use super::*;

    fn with_players(count: u8) -> GameView {
        coinflip(&(0..count).map(|id| player(id, "a")).collect::<Vec<_>>())
    }

    async fn next_players(board: &Board) -> Option<usize> {
        board.next(&GAME).await.map(|version| version.game.players.len())
    }

    #[tokio::test(start_paused = true)]
    async fn news_during_the_pause_become_one_drawing() {
        let (board, start) = (Board::default(), Instant::now());
        assert!(board.change(with_players(1)));
        assert_eq!((next_players(&board).await, start.elapsed()), (Some(1), Duration::ZERO));
        assert!(!board.change(with_players(2)) && !board.change(with_players(3)), "one task for all");
        assert_eq!((next_players(&board).await, start.elapsed()), (Some(3), PAUSE));
        assert_eq!((next_players(&board).await, start.elapsed()), (None, PAUSE), "a task without news ends at once");
        assert!(board.change(with_players(4)));
        assert_eq!((next_players(&board).await, start.elapsed()), (Some(4), 2 * PAUSE));
        assert_eq!(board.next(&timba_protocol::Address([1; 32])).await.map(|version| version.number), None);
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_last_drawing_counts() {
        let board = Board::default();
        board.change(with_players(1));
        let first = board.next(&GAME).await.unwrap();
        board.change(with_players(2));
        assert!(board.is_drawn(&GAME, first.number), "the next one waits for the pause");
        assert_eq!(board.newest(&GAME).unwrap().game.players.len(), 2);
        let second = board.next(&GAME).await.unwrap();
        assert!(board.is_drawn(&GAME, second.number) && !board.is_drawn(&GAME, first.number));
    }

    #[tokio::test(start_paused = true)]
    async fn a_chat_gets_the_newest_state_of_a_game() {
        let board = Board::default();
        let first = board.newest_or(with_players(1));
        assert!(board.is_drawn(&GAME, first.number), "there was no news");
        board.change(with_players(2));
        let newest = board.newest_or(with_players(3));
        assert_eq!(newest.game.players.len(), 2);
        assert!(!board.is_drawn(&GAME, newest.number), "a task is about to draw it");
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_is_over_stays_over() {
        let board = Board::default();
        board.change(with_players(1));
        let open = board.next(&GAME).await.unwrap();
        board.change(with_players(2));
        let end = won(&[player(8, "Bob")], &player(8, "Bob"));
        let (after, ()) = tokio::join!(board.next(&GAME), async { drop(board.draw(end.clone())) });
        assert!(after.is_none(), "the end came during the pause");
        assert!(!board.is_drawn(&GAME, open.number));
        assert!(!board.change(with_players(3)));
        assert_eq!(*board.newest(&GAME).unwrap().game, end);
        assert!(board.change(end), "somebody asks for the end again");
        assert!(board.next(&GAME).await.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn old_games_are_forgotten() {
        let board = Board::default();
        let other = |id| GameView { address: Address([id; 32]), ..with_players(1) };
        board.draw(other(1));
        board.change(other(2));
        advance(Duration::from_secs(900)).await;
        board.draw(other(3));
        assert!(board.newest(&Address([1; 32])).is_some());
        advance(Duration::from_millis(1)).await;
        board.draw(other(3));
        assert!(board.newest(&Address([1; 32])).is_none());
        assert!(board.newest(&Address([2; 32])).is_some(), "its task still runs");
    }
}
