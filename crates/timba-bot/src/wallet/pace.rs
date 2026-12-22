//! Keeps RPC requests about one wallet or mint half a second apart, so that a user who
//! presses many buttons does not use up the RPC quota. Different keys never wait for each other.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use timba_protocol::Address;
use tokio::time::Instant;

const SPACING: Duration = Duration::from_millis(500);
/// Finished waits are forgotten when there are more keys than this.
const MAX_KEYS: usize = 5_000;

#[derive(Default)]
pub(super) struct Pace(Mutex<HashMap<Address, Instant>>);

impl Pace {
    pub async fn wait(&self, key: &Address) {
        let turn = self.next_turn(key);
        tokio::time::sleep_until(turn).await;
    }

    /// Takes the next free moment, so that requests at the same time queue up.
    fn next_turn(&self, key: &Address) -> Instant {
        let now = Instant::now();
        let mut turns = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let turn = turns.get(key).map_or(now, |last| now.max(*last + SPACING));
        if turns.len() >= MAX_KEYS {
            turns.retain(|_, last| *last + SPACING > now);
        }
        turns.insert(*key, turn);
        turn
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn requests_about_one_key_queue_up() {
        let pace = Pace::default();
        let (a, b) = (Address([1; 32]), Address([2; 32]));
        let start = Instant::now();
        pace.wait(&a).await;
        pace.wait(&b).await;
        assert_eq!(start.elapsed(), Duration::ZERO);
        tokio::join!(pace.wait(&a), pace.wait(&a));
        assert_eq!(start.elapsed(), SPACING * 2);
        tokio::time::advance(SPACING).await;
        pace.wait(&a).await;
        assert_eq!(start.elapsed(), SPACING * 3, "a quiet key does not wait");
    }

    #[tokio::test(start_paused = true)]
    async fn old_keys_are_forgotten() {
        let pace = Pace::default();
        let key = |index: usize| {
            let mut bytes = [0; 32];
            bytes[..8].copy_from_slice(&index.to_le_bytes());
            Address(bytes)
        };
        for index in 1..MAX_KEYS {
            pace.next_turn(&key(index));
        }
        tokio::time::advance(SPACING).await;
        pace.next_turn(&key(MAX_KEYS));
        assert_eq!(pace.0.lock().unwrap().len(), MAX_KEYS);
        pace.next_turn(&key(0));
        assert_eq!(pace.0.lock().unwrap().len(), 2, "the key that still has to wait stays");
    }
}
