//! Runs work with the same key one after another: the updates of a person, or the work on a game.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::Notify;

/// For each key, the work in progress and behind it the work that waits.
type Lines = HashMap<String, VecDeque<Arc<Notify>>>;

/// Work has one key only. With two, it would wait in one line while it holds up the other.
#[derive(Clone, Default)]
pub struct Sequencer(Arc<Mutex<Lines>>);

/// A place in a line. Dropping it lets the next work with the same key start.
pub struct Turn {
    sequencer: Sequencer,
    key: String,
    start: Arc<Notify>,
}

impl Sequencer {
    fn lines(&self) -> MutexGuard<'_, Lines> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes the next place in the line of a key. Call it in the order in which the work arrives.
    pub fn enqueue(&self, key: impl Into<String>) -> Turn {
        let (key, start) = (key.into(), Arc::new(Notify::new()));
        self.lines().entry(key.clone()).or_default().push_back(start.clone());
        Turn { sequencer: self.clone(), key, start }
    }

    /// How many keys have work in progress or waiting.
    pub fn keys(&self) -> usize {
        self.lines().len()
    }

    /// How much work with this key is in progress or waiting.
    pub fn length(&self, key: &str) -> usize {
        self.lines().get(key).map_or(0, VecDeque::len)
    }
}

impl Turn {
    /// Whether no earlier work with the same key is in progress or waiting.
    pub fn is_first(&self) -> bool {
        let lines = self.sequencer.lines();
        lines.get(&self.key).and_then(VecDeque::front).is_some_and(|first| Arc::ptr_eq(first, &self.start))
    }

    /// Waits until all earlier work with the same key is done.
    pub async fn ready(&self) {
        if !self.is_first() {
            self.start.notified().await;
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut lines = self.sequencer.lines();
        let mut line = lines.remove(&self.key).unwrap_or_default();
        // Not always the first place: some work leaves when it sees that it has to wait.
        line.retain(|place| !Arc::ptr_eq(place, &self.start));
        if let Some(first) = line.front() {
            first.notify_one();
            lines.insert(std::mem::take(&mut self.key), line);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    fn is_ready(turn: &Turn) -> bool {
        turn.ready().now_or_never().is_some()
    }

    #[tokio::test]
    async fn work_waits_only_for_earlier_work_with_the_same_key() {
        let order = Sequencer::default();
        let turns = ["alice", "alice", "alice", "bob"].map(|key| order.enqueue(key));
        assert_eq!(turns.each_ref().map(Turn::is_first), [true, false, false, true]);
        assert_eq!(turns.each_ref().map(is_ready), [true, false, false, true]);
        let [first, second, third, _bob] = turns;
        drop(first);
        assert!(is_ready(&second) && !is_ready(&third));
        assert!(is_ready(&second), "also when somebody asks again");
        drop(second);
        assert!(is_ready(&third));
    }

    #[tokio::test]
    async fn the_next_work_starts_by_itself() {
        let order = Sequencer::default();
        let first = order.enqueue("alice");
        let second = order.enqueue("alice");
        let waiting = tokio::spawn(async move { second.ready().await });
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(first);
        waiting.await.unwrap();
    }

    #[tokio::test]
    async fn work_that_leaves_the_line_lets_nobody_pass() {
        let order = Sequencer::default();
        let first = order.enqueue("game");
        drop(order.enqueue("game"));
        let third = order.enqueue("game");
        assert!(!third.is_first() && !is_ready(&third), "the first one still works");
        drop(order.enqueue("game"));
        assert!(!is_ready(&third));
        drop(first);
        assert!(is_ready(&third));
    }

    #[tokio::test]
    async fn finished_keys_are_forgotten() {
        let order = Sequencer::default();
        let turns = [order.enqueue("alice"), order.enqueue("alice"), order.enqueue("bob")];
        assert_eq!((order.keys(), order.length("alice"), order.length("bob"), order.length("carol")), (2, 2, 1, 0));
        drop(turns);
        assert_eq!((order.keys(), order.length("alice")), (0, 0));
        assert!(order.enqueue("alice").is_first());
    }
}
