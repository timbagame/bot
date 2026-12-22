//! Work that runs as long as the bot: schedules, listeners, the internal API.

use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use timba_runtime::{error, Shutdown};
use tokio::task::JoinError;
use tokio::time::{interval_at, Instant, MissedTickBehavior};

use crate::tasks::Tasks;

/// Starts jobs. A job that ends before the shutdown ends the bot with an error, so that systemd
/// starts it again: a bot without one of its jobs looks healthy but does not work.
#[derive(Clone)]
pub struct Jobs {
    tasks: Tasks,
    shutdown: Shutdown,
    dead: Arc<OnceLock<&'static str>>,
}

impl Jobs {
    pub fn new(tasks: Tasks, shutdown: Shutdown) -> Self {
        Self { tasks, shutdown, dead: Arc::default() }
    }

    /// Runs a job that lives until the shutdown.
    pub fn run(&self, name: &'static str, job: impl Future<Output = anyhow::Result<()>> + Send + 'static) {
        let job = self.tasks.spawn(name, job);
        let (shutdown, dead) = (self.shutdown.clone(), self.dead.clone());
        tokio::spawn(async move {
            let Some(reason) = death(job.await, shutdown.is_triggered()) else { return };
            error!("The job '{name}' died: {reason}");
            if !shutdown.is_triggered() {
                let _ = dead.set(name);
                shutdown.trigger();
            }
        });
    }

    /// Runs `work` once and waits for it. It ends even when nobody waits any more. An error is
    /// only logged.
    pub async fn once<F>(&self, name: &'static str, work: F)
    where
        F: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        if let Ok(Some(Err(error))) = self.tasks.spawn(name, work).await {
            error!("The job '{name}' failed: {error:#}");
        }
    }

    /// Runs `work` every `period`, the first time after one period. A run that takes longer
    /// delays the next one. An error or a panic ends only its own run.
    pub fn every<F>(&self, name: &'static str, period: Duration, work: impl Fn() -> F + Send + Sync + 'static)
    where
        F: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        self.repeat(name, Instant::now() + period, period, work);
    }

    /// Like [`Jobs::every`], with the first run now.
    pub fn now_and_every<F>(&self, name: &'static str, period: Duration, work: impl Fn() -> F + Send + Sync + 'static)
    where
        F: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        self.repeat(name, Instant::now(), period, work);
    }

    fn repeat<F>(
        &self,
        name: &'static str,
        first: Instant,
        period: Duration,
        work: impl Fn() -> F + Send + Sync + 'static,
    ) where
        F: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let jobs = self.clone();
        self.run(name, async move {
            let mut ticks = interval_at(first, period);
            ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    biased;
                    () = jobs.shutdown.wait() => return Ok(()),
                    _ = ticks.tick() => {}
                }
                jobs.once(name, work()).await;
            }
        });
    }

    /// The first job that died.
    pub fn dead(&self) -> Option<&'static str> {
        self.dead.get().copied()
    }
}

/// Why a job ended, unless it ended as it should: without an error and because the bot stops.
fn death(outcome: Result<Option<anyhow::Result<()>>, JoinError>, stopping: bool) -> Option<String> {
    match outcome {
        Ok(Some(Ok(()))) => (!stopping).then(|| "it ended".into()),
        Ok(Some(Err(error))) => Some(format!("{error:#}")),
        Ok(None) | Err(_) => Some("it panicked".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::time::{sleep, timeout};

    const SECOND: Duration = Duration::from_secs(1);

    fn jobs() -> Jobs {
        Jobs::new(Tasks::default(), Shutdown::new())
    }

    #[tokio::test(start_paused = true)]
    async fn repeats_without_overlap_whatever_a_run_does() {
        let jobs = jobs();
        let runs = Arc::new(Mutex::new(Vec::new()));
        let started = Instant::now();
        jobs.every("sweep", SECOND * 10, {
            let runs = runs.clone();
            move || {
                let run = {
                    let mut runs = runs.lock().unwrap();
                    runs.push(started.elapsed().as_secs());
                    runs.len()
                };
                async move {
                    match run {
                        1 => sleep(SECOND * 25).await,
                        2 => anyhow::bail!("no connection"),
                        3 => panic!("bug"),
                        _ => {}
                    }
                    Ok(())
                }
            }
        });
        sleep(SECOND * 66).await;
        assert_eq!(*runs.lock().unwrap(), [10, 35, 45, 55, 65]);
        assert_eq!((jobs.dead(), jobs.shutdown.is_triggered()), (None, false));

        jobs.shutdown.trigger();
        assert!(jobs.tasks.wait_idle(SECOND).await);
        sleep(SECOND * 60).await;
        assert_eq!((runs.lock().unwrap().len(), jobs.dead()), (5, None));
    }

    #[tokio::test(start_paused = true)]
    async fn a_job_can_start_with_a_run() {
        let jobs = jobs();
        let runs = Arc::new(Mutex::new(0));
        jobs.now_and_every("recovery", SECOND * 3, {
            let runs = runs.clone();
            move || {
                *runs.lock().unwrap() += 1;
                async { Ok(()) }
            }
        });
        sleep(SECOND).await;
        assert_eq!(*runs.lock().unwrap(), 1);
        sleep(SECOND * 3).await;
        assert_eq!(*runs.lock().unwrap(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_waits_for_the_run() {
        let jobs = jobs();
        let done = Arc::new(OnceLock::new());
        jobs.every("payment", SECOND, {
            let done = done.clone();
            move || {
                let done = done.clone();
                async move {
                    sleep(SECOND * 5).await;
                    done.set(()).map_err(|()| anyhow::anyhow!("it ran twice"))
                }
            }
        });
        sleep(SECOND * 2).await;
        jobs.shutdown.trigger();
        assert!(!jobs.tasks.wait_idle(SECOND).await && done.get().is_none());
        assert!(jobs.tasks.wait_idle(SECOND * 5).await && done.get().is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn a_dead_job_stops_the_bot() {
        let ended = async { Ok(()) };
        let failed = async { anyhow::bail!("no connection") };
        let panicked = async { panic!("bug") };
        let deaths: [futures::future::BoxFuture<'static, anyhow::Result<()>>; 3] =
            [Box::pin(ended), Box::pin(failed), Box::pin(panicked)];
        for death in deaths {
            let jobs = jobs();
            jobs.run("listener", death);
            timeout(SECOND, jobs.shutdown.wait()).await.unwrap();
            assert_eq!(jobs.dead(), Some("listener"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_error_during_the_shutdown_kills_nothing() {
        let jobs = jobs();
        let shutdown = jobs.shutdown.clone();
        jobs.run("listener", async move {
            shutdown.wait().await;
            anyhow::bail!("closed")
        });
        jobs.shutdown.trigger();
        sleep(SECOND).await;
        assert_eq!(jobs.dead(), None);
    }

    #[test]
    fn only_a_job_that_the_bot_stops_ends_well() {
        assert_eq!(death(Ok(Some(Ok(()))), true), None);
        assert_eq!(death(Ok(Some(Ok(()))), false).as_deref(), Some("it ended"));
        for stopping in [true, false] {
            let failed = Ok(Some(Err(anyhow::anyhow!("closed").context("listener"))));
            assert_eq!(death(failed, stopping).as_deref(), Some("listener: closed"));
            assert_eq!(death(Ok(None), stopping).as_deref(), Some("it panicked"));
        }
    }
}
