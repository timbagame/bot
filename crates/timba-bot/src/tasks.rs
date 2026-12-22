//! Background work that must finish: a dropped future would stop a payment halfway.

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt;
use timba_runtime::error;
use tokio::sync::Notify;

use crate::telegram::patience;

/// Spawned work, counted so that a shutdown can wait for it.
#[derive(Clone, Default)]
pub struct Tasks {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    running: AtomicUsize,
    idle: Notify,
}

struct Running(Arc<Inner>);

impl Drop for Running {
    fn drop(&mut self) {
        if self.0.running.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.idle.notify_waiters();
        }
    }
}

impl Tasks {
    /// Runs `work` to its end, whatever happens to the caller. Await the returned handle for the
    /// result; dropping it only stops the waiting. A panic is logged and gives `None`.
    pub fn spawn<T: Send + 'static>(
        &self,
        name: impl Into<String>,
        work: impl Future<Output = T> + Send + 'static,
    ) -> tokio::task::JoinHandle<Option<T>> {
        self.inner.running.fetch_add(1, Ordering::SeqCst);
        let running = Running(self.inner.clone());
        let name = name.into();
        tokio::spawn(async move {
            let _running = running;
            match AssertUnwindSafe(work).catch_unwind().await {
                Ok(value) => Some(value),
                Err(_) => {
                    error!("Task '{name}' panicked");
                    None
                }
            }
        })
    }

    /// The same for a caller that needs the result. While it waits, the work shares its
    /// [`patience`] with Telegram. A panic gives `None`.
    pub async fn run<T: Send + 'static>(
        &self,
        name: impl Into<String>,
        work: impl Future<Output = T> + Send + 'static,
    ) -> Option<T> {
        self.spawn(name, patience::shared(work)).await.ok().flatten()
    }

    pub fn running(&self) -> usize {
        self.inner.running.load(Ordering::SeqCst)
    }

    /// Waits until no task runs, or until `limit`. Returns whether all of them finished.
    pub async fn wait_idle(&self, limit: Duration) -> bool {
        let idle = async {
            loop {
                let notified = self.inner.idle.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.running() == 0 {
                    return;
                }
                notified.await;
            }
        };
        tokio::time::timeout(limit, idle).await.is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test(start_paused = true)]
    async fn work_outlives_its_handle_and_shutdown_waits_for_it() {
        let tasks = Tasks::default();
        assert!(tasks.wait_idle(Duration::ZERO).await, "nothing runs yet");
        let (release, released) = oneshot::channel::<()>();
        let (done, finished) = oneshot::channel();
        drop(tasks.spawn("payment", async move {
            let _ = released.await;
            let _ = done.send("paid");
        }));
        assert_eq!(tasks.running(), 1);
        assert!(!tasks.wait_idle(Duration::from_secs(5)).await);
        release.send(()).unwrap();
        assert!(tasks.wait_idle(Duration::from_secs(5)).await);
        assert_eq!(finished.await, Ok("paid"));
        assert_eq!(tasks.running(), 0);
    }

    #[tokio::test]
    async fn a_panic_ends_only_its_own_task() {
        let tasks = Tasks::default();
        assert_eq!(tasks.spawn("broken", async { panic!("bug") }).await.unwrap(), None::<()>);
        assert_eq!(tasks.run("broken", async { panic!("bug") }).await, None::<()>);
        assert_eq!(tasks.spawn("fine", async { 7 }).await.unwrap(), Some(7));
        assert!(tasks.wait_idle(Duration::from_secs(1)).await);
    }
}
