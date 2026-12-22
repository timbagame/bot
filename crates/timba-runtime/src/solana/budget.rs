//! Shares the request capacity of an RPC provider: user requests go first, and recovery
//! scans use one paced lane per host.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

use super::pool::endpoint_host;
use super::rpc::RpcError;

/// Without a usable `Retry-After`, a host that limits the rate gets this pause.
const DEFAULT_COOLDOWN: Duration = Duration::from_secs(5);
const MIN_COOLDOWN: Duration = Duration::from_secs(1);
const BACKGROUND_SPACING: Duration = Duration::from_millis(500);
const BACKGROUND_POLL: Duration = Duration::from_millis(50);

#[derive(Default)]
struct Lane {
    /// Holds one background request at a time. Two API keys of one host share the lane.
    turn: Arc<tokio::sync::Mutex<()>>,
    next: Option<Instant>,
    cooldown: Option<Instant>,
}

#[derive(Default)]
struct State {
    foreground: usize,
    lanes: HashMap<String, Lane>,
}

#[derive(Default)]
pub(super) struct Budget(Mutex<State>);

/// Counts as a user request until it is dropped.
pub(super) struct Foreground<'a>(&'a Budget);

impl Drop for Foreground<'_> {
    fn drop(&mut self) {
        self.0.state().foreground -= 1;
    }
}

impl Budget {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn foreground(&self) -> Foreground<'_> {
        self.state().foreground += 1;
        Foreground(self)
    }

    /// Starts or extends the pause that a host asked for.
    pub fn note_rate_limit(&self, endpoint: &str, retry_after_ms: Option<u64>) {
        let pause = retry_after_ms.map_or(DEFAULT_COOLDOWN, |ms| Duration::from_millis(ms).max(MIN_COOLDOWN));
        let now = Instant::now();
        // A pause past the end of the clock is not a pause anyone meant.
        let until = now.checked_add(pause).unwrap_or(now + DEFAULT_COOLDOWN);
        let mut state = self.state();
        let lane = state.lanes.entry(endpoint_host(endpoint)).or_default();
        lane.cooldown = lane.cooldown.max(Some(until));
    }

    /// How long the host of an endpoint still asks callers to wait.
    pub fn cooldown(&self, endpoint: &str) -> Option<Duration> {
        let until = self.state().lanes.get(&endpoint_host(endpoint))?.cooldown?;
        until.checked_duration_since(Instant::now()).filter(|left| !left.is_zero())
    }

    /// Waits until a background request may go to the host, and keeps its lane until the
    /// result is dropped. Fails during a cooldown.
    pub async fn background(&self, endpoint: &str) -> Result<tokio::sync::OwnedMutexGuard<()>, RpcError> {
        let host = endpoint_host(endpoint);
        let turn = self.state().lanes.entry(host.clone()).or_default().turn.clone();
        let guard = turn.lock_owned().await;
        loop {
            if let Some(left) = self.cooldown(endpoint) {
                return Err(RpcError::cooling_down(left));
            }
            {
                let mut state = self.state();
                let now = Instant::now();
                let busy = state.foreground > 0;
                let lane = state.lanes.entry(host.clone()).or_default();
                if !busy && lane.next.is_none_or(|next| next <= now) {
                    lane.next = Some(now + BACKGROUND_SPACING);
                    return Ok(guard);
                }
            }
            tokio::time::sleep(BACKGROUND_POLL).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "https://rpc.example/?api-key=a";
    const B: &str = "https://rpc.example/?api-key=b";

    #[tokio::test(start_paused = true)]
    async fn a_rate_limit_pauses_the_whole_host() {
        let budget = Budget::default();
        assert_eq!(budget.cooldown(A), None);
        budget.note_rate_limit(A, None);
        assert_eq!(budget.cooldown(B), Some(DEFAULT_COOLDOWN));
        assert_eq!(budget.cooldown("https://other.example"), None);
        budget.note_rate_limit(B, Some(0));
        assert_eq!(budget.cooldown(A), Some(DEFAULT_COOLDOWN), "a shorter pause does not end a longer one");
        budget.note_rate_limit(B, Some(9_000));
        assert_eq!(budget.cooldown(A), Some(Duration::from_secs(9)));
        tokio::time::advance(Duration::from_secs(9)).await;
        assert_eq!(budget.cooldown(A), None);
        budget.note_rate_limit(B, Some(0));
        assert_eq!(budget.cooldown(A), Some(MIN_COOLDOWN));
        budget.note_rate_limit("https://far.example", Some(u64::MAX));
        assert!(budget.cooldown("https://far.example").is_some(), "a pause beyond the clock must not panic");
    }

    #[tokio::test(start_paused = true)]
    async fn background_requests_are_spaced_and_wait_for_users() {
        let budget = Budget::default();
        let start = Instant::now();
        drop(budget.background(A).await.unwrap());
        assert_eq!(start.elapsed(), Duration::ZERO);
        drop(budget.background(B).await.unwrap());
        assert_eq!(start.elapsed(), BACKGROUND_SPACING);
        drop(budget.background("https://other.example").await.unwrap());
        assert_eq!(start.elapsed(), BACKGROUND_SPACING, "another host has its own lane");

        let user = budget.foreground();
        let start = Instant::now();
        let finish_user = async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            drop(user);
        };
        let (turn, ()) = tokio::join!(budget.background("https://third.example"), finish_user);
        turn.unwrap();
        assert!(start.elapsed() >= Duration::from_secs(2), "{:?}", start.elapsed());
    }

    #[tokio::test(start_paused = true)]
    async fn background_requests_of_one_host_never_overlap() {
        let budget = Budget::default();
        let first = budget.background(A).await.unwrap();
        let start = Instant::now();
        let finish = async {
            tokio::time::sleep(Duration::from_secs(3)).await;
            drop(first);
        };
        let (second, ()) = tokio::join!(budget.background(B), finish);
        second.unwrap();
        assert_eq!(start.elapsed(), Duration::from_secs(3));
    }

    #[tokio::test(start_paused = true)]
    async fn background_requests_fail_during_a_cooldown() {
        let budget = Budget::default();
        budget.note_rate_limit(A, Some(4_000));
        let error = budget.background(B).await.unwrap_err();
        assert_eq!((error.is_rate_limit(), error.retry_after_ms), (true, Some(4_000)));
    }
}
