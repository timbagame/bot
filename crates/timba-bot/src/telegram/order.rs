//! Runs updates of one user, and actions on one game, one after another.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use futures::future::{join_all, Shared};
use futures::FutureExt;
use tokio::sync::oneshot;

type Finished = Shared<oneshot::Receiver<()>>;

/// The last piece of work for each key. A new one waits for the last of every key it has, in
/// the order in which they were added.
#[derive(Clone, Default)]
pub struct Sequencer {
    last: Arc<Mutex<HashMap<String, (u64, Finished)>>>,
    next_id: Arc<std::sync::atomic::AtomicU64>,
}

/// A place in the queue. Dropping it lets the next work with the same keys start.
pub struct Turn {
    sequencer: Sequencer,
    id: u64,
    keys: Vec<String>,
    waits_for: Vec<Finished>,
    _finish: oneshot::Sender<()>,
}

impl Sequencer {
    /// Takes the next place for these keys. Call it in the order the updates arrive.
    pub fn enqueue(&self, keys: Vec<String>) -> Turn {
        let id = self.next_id.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (finish, finished) = oneshot::channel();
        let finished = finished.shared();
        let mut last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        let waits_for = keys
            .iter()
            .filter_map(|key| last.insert(key.clone(), (id, finished.clone())))
            .filter(|(previous, _)| *previous != id)
            .map(|(_, finished)| finished)
            .collect();
        drop(last);
        Turn { sequencer: self.clone(), id, keys, waits_for, _finish: finish }
    }

    /// How many keys have work in progress or waiting.
    pub fn keys(&self) -> usize {
        self.last.lock().unwrap_or_else(PoisonError::into_inner).len()
    }
}

impl Turn {
    /// Whether no earlier work with the same keys is in progress or waiting.
    pub fn is_first(&self) -> bool {
        self.waits_for.is_empty()
    }

    /// Waits until all earlier work with the same keys is done.
    pub async fn ready(&self) {
        join_all(self.waits_for.iter().cloned()).await;
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut last = self.sequencer.last.lock().unwrap_or_else(PoisonError::into_inner);
        for key in &self.keys {
            if last.get(key).is_some_and(|(id, _)| *id == self.id) {
                last.remove(key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(keys: &[&str]) -> Vec<String> {
        keys.iter().map(|key| key.to_string()).collect()
    }

    #[tokio::test]
    async fn work_waits_only_for_earlier_work_with_the_same_key() {
        let order = Sequencer::default();
        let first = order.enqueue(keys(&["alice", "game"]));
        let second = order.enqueue(keys(&["bob", "game"]));
        let third = order.enqueue(keys(&["bob"]));
        let other = order.enqueue(keys(&["carol"]));
        let is_ready = |turn: &Turn| turn.ready().now_or_never().is_some();
        assert!(is_ready(&first) && is_ready(&other));
        assert_eq!([&first, &second, &third, &other].map(Turn::is_first), [true, false, false, true]);
        assert!(!is_ready(&second), "the game is busy");
        assert!(!is_ready(&third), "bob is waiting for the game");
        drop(first);
        assert!(is_ready(&second));
        assert!(!is_ready(&third));
        drop(second);
        assert!(is_ready(&third));
    }

    #[tokio::test]
    async fn finished_keys_are_forgotten() {
        let order = Sequencer::default();
        let first = order.enqueue(keys(&["alice", "alice", "game"]));
        let second = order.enqueue(keys(&["alice"]));
        drop(first);
        second.ready().now_or_never().expect("the first turn ended");
        assert_eq!(order.keys(), 1, "the game key is gone and alice belongs to the second turn");
        drop(second);
        assert_eq!(order.keys(), 0);
        assert!(order.enqueue(keys(&["alice"])).is_first());
        order.enqueue(Vec::new()).ready().await;
    }
}
