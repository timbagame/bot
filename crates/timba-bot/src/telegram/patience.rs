//! How long work that others wait for may wait for the rate limits of Telegram.
//!
//! The updates of a person run one after another, and so does the work on a game. A rate limit
//! counts for one chat, so it must not hold up the same person in all the others. What is worth a
//! longer wait runs in a task of its own, with [`Tasks::spawn`](crate::tasks::Tasks::spawn).

use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

/// For all rate limits of one update together.
pub const LIMIT: Duration = Duration::from_secs(60);

struct Left {
    time: Duration,
    /// The end of the last wait. Waits at the same time count once.
    until: Instant,
}

/// `None` waits as often as the client does.
type Patience = Option<Arc<Mutex<Left>>>;

tokio::task_local! {
    static CURRENT: Patience;
}

/// A limit whose waits together take this long.
fn fresh(time: Duration) -> Patience {
    Some(Arc::new(Mutex::new(Left { time, until: Instant::now() })))
}

fn current() -> Patience {
    CURRENT.try_with(Clone::clone).ok().flatten()
}

/// Limits the waits of this work. Inside work that has a limit already, that one goes on.
pub fn limited<F: Future>(work: F) -> impl Future<Output = F::Output> {
    CURRENT.scope(current().or_else(|| fresh(LIMIT)), work)
}

/// Lets a rate limit end this work at once. For work that comes again by itself.
pub fn none<F: Future>(work: F) -> impl Future<Output = F::Output> {
    CURRENT.scope(fresh(Duration::ZERO), work)
}

/// Gives this work the limit of the caller, also when it runs in another task.
pub fn shared<F: Future>(work: F) -> impl Future<Output = F::Output> {
    CURRENT.scope(current(), work)
}

/// Whether the current work may wait so long. Takes the time from what it has left.
pub(super) fn take(wait: Duration) -> bool {
    let Some(left) = current() else { return true };
    let mut left = left.lock().unwrap_or_else(PoisonError::into_inner);
    let now = Instant::now();
    let (start, end) = (now.max(left.until), now + wait);
    let Some(rest) = left.time.checked_sub(end.saturating_duration_since(start)) else { return false };
    *left = Left { time: rest, until: start.max(end) };
    true
}

#[cfg(test)]
mod tests {
    use tokio::time::sleep;

    use super::*;
    use crate::tasks::Tasks;

    const SECOND: Duration = Duration::from_secs(1);

    async fn wait(seconds: u32) -> bool {
        let may_wait = take(seconds * SECOND);
        if may_wait {
            sleep(seconds * SECOND).await;
        }
        may_wait
    }

    #[tokio::test(start_paused = true)]
    async fn all_waits_of_an_update_share_one_minute() {
        limited(async {
            assert!(wait(40).await);
            sleep(100 * SECOND).await;
            assert!(!wait(21).await, "other work takes nothing, but the first wait counts");
            assert!(limited(wait(15)).await, "a limit inside another one is the same");
            assert!(wait(5).await && !wait(1).await);
            assert!(wait(0).await);
        })
        .await;
        assert!(limited(wait(60)).await, "the next update has its own minute");
        assert!(!limited(wait(61)).await);
        assert!(!none(wait(1)).await);
        assert!(!limited(none(wait(1))).await, "also inside work that may wait");
    }

    #[tokio::test(start_paused = true)]
    async fn waits_at_the_same_time_count_once() {
        limited(async {
            let start = Instant::now();
            let waited = tokio::join!(wait(40), wait(30), wait(50));
            assert_eq!((waited, start.elapsed()), ((true, true, true), 50 * SECOND));
            assert!(!wait(11).await);
            assert!(wait(10).await);
        })
        .await;
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_task_that_the_caller_waits_for_shares_its_minute() {
        let tasks = Tasks::default();
        limited(async {
            assert_eq!(tasks.run("payment", wait(50)).await, Some(true));
            assert_eq!(tasks.run("payment", wait(11)).await, Some(false));
            assert!(!wait(11).await);
            assert_eq!(tasks.spawn("alert", wait(500)).await.unwrap(), Some(true));
        })
        .await;
        assert_eq!(tasks.run("job", wait(500)).await, Some(true));
        assert!(wait(500).await);
    }
}
