//! Limits on how often one user can do something.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

/// Counts calls per key. The window of a key starts with its first call.
pub struct RateLimiter<K> {
    window: Duration,
    state: Mutex<State<K>>,
}

struct State<K> {
    calls: HashMap<K, (Instant, usize)>,
    cleaned: Instant,
}

impl<K: Eq + Hash> RateLimiter<K> {
    pub fn new(window: Duration) -> Self {
        Self { window, state: Mutex::new(State { calls: HashMap::new(), cleaned: Instant::now() }) }
    }

    /// Counts a call. After `limit` calls in the window, the error is the time to wait.
    pub fn call(&self, key: K, limit: usize) -> Result<(), Duration> {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let is_over = |start: Instant| now.duration_since(start) >= self.window;
        if is_over(state.cleaned) {
            state.calls.retain(|_, (start, _)| !is_over(*start));
            state.cleaned = now;
        }
        let (start, calls) = state.calls.entry(key).or_insert((now, 0));
        if is_over(*start) {
            (*start, *calls) = (now, 0);
        }
        if *calls >= limit {
            return Err(self.window - now.duration_since(*start));
        }
        *calls += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOW: Duration = Duration::from_secs(30);

    #[tokio::test(start_paused = true)]
    async fn each_key_has_its_own_window() {
        let limiter = RateLimiter::new(WINDOW);
        assert_eq!(limiter.call("a", 2), Ok(()));
        tokio::time::advance(Duration::from_secs(10)).await;
        assert_eq!(limiter.call("a", 2), Ok(()));
        assert_eq!(limiter.call("a", 2), Err(Duration::from_secs(20)));
        assert_eq!(limiter.call("b", 1), Ok(()));
        assert_eq!(limiter.call("c", 0), Err(WINDOW));
        tokio::time::advance(Duration::from_millis(19_999)).await;
        assert_eq!(limiter.call("a", 2), Err(Duration::from_millis(1)), "refused calls do not extend the window");
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(limiter.call("a", 2), Ok(()));
        assert_eq!(limiter.call("b", 1), Err(Duration::from_secs(10)), "the clean-up keeps open windows");
    }

    #[tokio::test(start_paused = true)]
    async fn a_window_can_end_between_two_clean_ups() {
        let limiter = RateLimiter::new(WINDOW);
        tokio::time::advance(Duration::from_secs(10)).await;
        assert_eq!(limiter.call("a", 1), Ok(()));
        tokio::time::advance(Duration::from_secs(20)).await;
        assert_eq!(limiter.call("a", 1), Err(Duration::from_secs(10)));
        tokio::time::advance(Duration::from_secs(10)).await;
        assert_eq!(limiter.call("a", 1), Ok(()));
        assert_eq!(limiter.call("a", 1), Err(WINDOW));
    }

    #[tokio::test(start_paused = true)]
    async fn old_keys_are_forgotten() {
        let limiter = RateLimiter::new(WINDOW);
        for key in 0..100 {
            assert_eq!(limiter.call(key, 1), Ok(()));
        }
        let keys = || limiter.state.lock().unwrap().calls.len();
        tokio::time::advance(WINDOW - Duration::from_millis(1)).await;
        assert_eq!((limiter.call(100, 1), keys()), (Ok(()), 101));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!((limiter.call(101, 1), keys()), (Ok(()), 2));
    }
}
