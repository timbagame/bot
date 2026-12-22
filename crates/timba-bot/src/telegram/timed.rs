//! Things the bot remembers for a while: open prompts, game setups, unconfirmed payments.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

/// How long a user has to answer a prompt or to confirm something.
pub const INPUT_TIME: Duration = Duration::from_secs(15 * 60);
/// The last line of every prompt.
pub const INPUT_TIME_HINT: &str = "⏱️ <i>Reply to this message with your input. This will timeout in 15 minutes</i>";

/// Values that expire [`INPUT_TIME`] after they were stored.
pub struct Timed<K, V>(Mutex<HashMap<K, (Instant, V)>>);

impl<K, V> Default for Timed<K, V> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<K: Eq + Hash, V> Timed<K, V> {
    /// The values that have not expired.
    fn current(&self) -> MutexGuard<'_, HashMap<K, (Instant, V)>> {
        let mut entries = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        entries.retain(|_, (stored, _)| stored.elapsed() <= INPUT_TIME);
        entries
    }

    pub fn insert(&self, key: K, value: V) {
        self.current().insert(key, (Instant::now(), value));
    }

    pub fn get(&self, key: &K) -> Option<V>
    where
        V: Clone,
    {
        self.current().get(key).map(|(_, value)| value.clone())
    }

    /// Removes a value, so that only one caller can use it.
    pub fn take(&self, key: &K) -> Option<V> {
        self.current().remove(key).map(|(_, value)| value)
    }

    /// Changes a value without extending its time.
    pub fn update<R>(&self, key: &K, change: impl FnOnce(&mut V) -> R) -> Option<R> {
        self.current().get_mut(key).map(|(_, value)| change(value))
    }

    pub fn remove_where(&self, remove: impl Fn(&K, &V) -> bool) {
        self.current().retain(|key, (_, value)| !remove(key, value));
    }

    /// The value that was stored last among those that match.
    pub(crate) fn latest(&self, matches: impl Fn(&V) -> bool) -> Option<V>
    where
        V: Clone,
    {
        let entries = self.current();
        let matching = entries.values().filter(|(_, value)| matches(value));
        matching.max_by_key(|(stored, _)| *stored).map(|(_, value)| value.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::advance;

    #[tokio::test(start_paused = true)]
    async fn values_expire_after_fifteen_minutes() {
        let timed = Timed::default();
        timed.insert("a", 1);
        advance(INPUT_TIME).await;
        assert_eq!(timed.update(&"a", |value| std::mem::replace(value, 2)), Some(1));
        assert_eq!(timed.get(&"a"), Some(2));
        advance(Duration::from_millis(1)).await;
        assert_eq!(timed.get(&"a"), None, "a change does not extend the time");
        timed.insert("a", 3);
        advance(INPUT_TIME).await;
        timed.insert("a", 4);
        advance(INPUT_TIME).await;
        assert_eq!((timed.take(&"a"), timed.take(&"a")), (Some(4), None));
        assert_eq!(timed.update(&"a", |_| ()), None);
        assert!(INPUT_TIME_HINT.contains(&format!("{} minutes", INPUT_TIME.as_secs() / 60)));
    }

    #[tokio::test(start_paused = true)]
    async fn finds_and_removes_by_content() {
        let timed = Timed::default();
        for (key, value) in [("a", 1), ("b", 2), ("c", 3)] {
            timed.insert(key, value);
            advance(Duration::from_secs(1)).await;
        }
        assert_eq!(timed.latest(|_| true), Some(3));
        assert_eq!(timed.latest(|value| *value < 3), Some(2));
        assert_eq!(timed.latest(|value| *value > 3), None);
        timed.remove_where(|key, value| *key == "a" || *value == 3);
        assert_eq!((timed.get(&"a"), timed.get(&"b"), timed.get(&"c")), (None, Some(2), None));
    }
}
