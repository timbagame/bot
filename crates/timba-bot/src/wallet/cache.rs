//! A small cache whose values stay readable after they expire, for use when the RPC fails.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

struct Entry<V> {
    value: V,
    stored: Instant,
    /// `None` when the end is past the clock.
    fresh_until: Option<Instant>,
}

pub(super) struct Cache<K, V> {
    capacity: usize,
    entries: Mutex<HashMap<K, Entry<V>>>,
}

impl<K: Eq + Hash + Clone, V: Clone> Cache<K, V> {
    pub fn new(capacity: usize) -> Self {
        Self { capacity, entries: Mutex::new(HashMap::new()) }
    }

    fn entries(&self) -> MutexGuard<'_, HashMap<K, Entry<V>>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn get(&self, key: &K) -> Option<V> {
        let entries = self.entries();
        let entry = entries.get(key)?;
        entry.fresh_until.is_none_or(|end| Instant::now() < end).then(|| entry.value.clone())
    }

    /// The last value, however old.
    pub fn stale(&self, key: &K) -> Option<V> {
        self.entries().get(key).map(|entry| entry.value.clone())
    }

    pub fn put(&self, key: K, value: V, life: Duration) {
        let mut entries = self.entries();
        if entries.len() >= self.capacity && !entries.contains_key(&key) {
            let oldest = entries.iter().min_by_key(|(_, entry)| entry.stored).map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                entries.remove(&oldest);
            }
        }
        let stored = Instant::now();
        entries.insert(key, Entry { value, stored, fresh_until: stored.checked_add(life) });
    }

    pub fn remove(&self, key: &K) {
        self.entries().remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIFE: Duration = Duration::from_secs(10);

    #[tokio::test(start_paused = true)]
    async fn values_expire_but_stay_readable() {
        let cache = Cache::new(8);
        assert_eq!((cache.get(&1), cache.stale(&1)), (None, None));
        cache.put(1, "a", LIFE);
        tokio::time::advance(LIFE - Duration::from_millis(1)).await;
        assert_eq!(cache.get(&1), Some("a"));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!((cache.get(&1), cache.stale(&1)), (None, Some("a")));
        cache.put(1, "b", LIFE);
        assert_eq!(cache.get(&1), Some("b"));
        cache.remove(&1);
        assert_eq!((cache.get(&1), cache.stale(&1)), (None, None));
        cache.put(2, "c", Duration::MAX);
        assert_eq!(cache.get(&2), Some("c"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_oldest_value_makes_room() {
        let cache = Cache::new(2);
        for key in [1, 2] {
            cache.put(key, key, LIFE);
            tokio::time::advance(Duration::from_secs(1)).await;
        }
        cache.put(1, 10, LIFE);
        assert_eq!((cache.stale(&1), cache.stale(&2)), (Some(10), Some(2)), "a new value for a key needs no room");
        tokio::time::advance(Duration::from_secs(1)).await;
        cache.put(3, 3, LIFE);
        assert_eq!((cache.stale(&1), cache.stale(&2), cache.stale(&3)), (Some(10), None, Some(3)));
        let smallest = Cache::new(0);
        smallest.put(1, 1, LIFE);
        assert_eq!(smallest.get(&1), Some(1), "the newest value always has room");
    }
}
