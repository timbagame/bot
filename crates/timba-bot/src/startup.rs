//! Starts everything in order, runs until the shutdown, and stops without losing work.

use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use timba_runtime::{http, info, Shutdown};
use tokio::net::TcpListener;

use crate::app::App;
use crate::games;
use crate::handlers::{self, evm, services, swaps, wallet};
use crate::jobs::Jobs;
use crate::router::commands::publish_menu;
use crate::server;
use crate::telegram::poll;

/// Shorter than `TimeoutStopSec` in the Quadlet, so that the bot still ends by itself.
const FINISH_LIMIT: Duration = Duration::from_secs(70);
const CREATION_RECOVERY: Duration = Duration::from_secs(3);
const PAYMENT_CHECKS: Duration = Duration::from_secs(20);
const FAUCET_EXPIRY: Duration = Duration::from_secs(60);
const GAME_EXPIRY: Duration = Duration::from_secs(60);
const LATE_MESSAGES: Duration = Duration::from_secs(15);
const SWAP_RECOVERY: Duration = Duration::from_secs(60);
/// A day.
const CLEANUP: Duration = Duration::from_secs(86_400);

/// Runs the bot until the shutdown. An error means that it must start again.
pub async fn run(app: Arc<App>) -> anyhow::Result<()> {
    let shutdown = &app.shutdown;
    let jobs = Jobs::new(app.tasks.clone(), shutdown.clone());
    let ran = tokio::select! {
        biased;
        () = shutdown.wait() => Ok(()),
        started = start(&app, &jobs, shutdown) => started,
    };
    let ran = match ran {
        Ok(()) => poll::run(&app, shutdown).await.context("Could not fetch updates"),
        Err(error) => Err(error),
    };
    shutdown.trigger();
    finish(&app, &jobs, ran).await
}

/// Waits for the work that is not done yet, and decides how the bot ends.
async fn finish(app: &App, jobs: &Jobs, ran: anyhow::Result<()>) -> anyhow::Result<()> {
    if !app.tasks.wait_idle(FINISH_LIMIT).await {
        let unfinished = format!("{} task(s) did not finish in time", app.tasks.running());
        return Err(match ran {
            Ok(()) => anyhow::anyhow!(unfinished),
            Err(error) => error.context(unfinished),
        });
    }
    ran?;
    if let Some(name) = jobs.dead() {
        anyhow::bail!("The job '{name}' died");
    }
    info!("✅ Bot stopped successfully");
    Ok(())
}

/// Never waits for Telegram: also during an outage, payments get their checks and the bot answers
/// the health probe. A shutdown can stop this at any `await`, so payments run as jobs.
async fn start(app: &Arc<App>, jobs: &Jobs, shutdown: &Shutdown) -> anyhow::Result<()> {
    // First, because a key must not stay in a chat when a later step waits or fails.
    wallet::delete_shown_keys(app)?;
    games::start(app).await.context("Failed to set up the program client")?;
    info!("Starting bot...");
    jobs.run("verified tokens", follow_verified_tokens(app.clone(), shutdown.clone()));
    evm::start(app, jobs, shutdown)?;
    jobs.run("Lightning deposits", services::follow_deposits(app.clone(), shutdown.clone()));
    let tg = app.tg.clone();
    // Not even a stop waits for it.
    drop(tokio::spawn(async move { publish_menu(&tg).await }));
    jobs.now_and_every("payments of users", PAYMENT_CHECKS, repeat(app, wallet::follow_payments));

    handlers::games::start(app)?;
    games::resume_recovery(app)?;
    jobs.now_and_every("game recovery", CREATION_RECOVERY, repeat(app, games::recover));
    jobs.run("game events", games::follow(app.clone(), shutdown.clone()));

    jobs.now_and_every("swap recovery", SWAP_RECOVERY, repeat(app, swaps::recover));
    jobs.run("finance history", services::fill_finance_history(app.clone(), shutdown.clone()));
    info!("Finance history backfill worker scheduled");
    jobs.run("buy alerts", services::follow_buys(app.clone(), shutdown.clone()));
    info!("Buy alert feed synchronized");
    jobs.now_and_every("faucet expiry", FAUCET_EXPIRY, repeat(app, services::expire_faucets));
    let sweep = &app.config.fee_sweep;
    if sweep.enabled {
        info!("🧹 Automated fee sweeper enabled (interval: {} min)", (sweep.interval.as_secs_f64() / 60.0).round());
        jobs.every("fee sweep", sweep.interval, repeat(app, swaps::sweep_fees));
    } else {
        info!("ℹ️ Automated fee sweeper disabled; skipping scheduled runs.");
    }
    info!("🗑️ Database cleanup scheduled (interval: 24h, threshold: {} days)", games::KEPT_DAYS);
    jobs.every("database cleanup", CLEANUP, until_stop(app, games::clean_up));
    jobs.now_and_every("tip details", CLEANUP, repeat(app, handlers::tips::erase_old_details));
    jobs.every("game expiry", GAME_EXPIRY, until_stop(app, games::expire));
    jobs.now_and_every("late messages", LATE_MESSAGES, until_stop(app, handlers::games::catch_up));

    let port = app.config.internal_port;
    let listener = TcpListener::bind(("0.0.0.0", port)).await.with_context(|| format!("Could not listen on {port}"))?;
    info!("🤖 Bot internal API listening on port {}", listener.local_addr()?.port());
    let (router, stop) = (server::router(app.clone()), shutdown.clone());
    jobs.run("internal API", async move {
        Ok(http::serve(listener, router, server::MAX_BODY, async move { stop.wait().await }).await?)
    });
    info!("Starting bot with concurrent processing...");
    Ok(())
}

/// A stop can cut this off: it only reads.
async fn follow_verified_tokens(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    tokio::select! {
        () = shutdown.wait() => {}
        () = app.tokens.keep_current() => {}
    }
    Ok(())
}

/// Gives each run of a job its own handle to the app.
fn repeat<F>(app: &Arc<App>, work: fn(Arc<App>) -> F) -> impl Fn() -> F + Send + Sync + 'static
where
    F: 'static,
{
    let app = app.clone();
    move || work(app.clone())
}

/// Like [`repeat`], for work with many steps, which must not start another one after a stop.
fn until_stop<F>(app: &Arc<App>, work: fn(Arc<App>, Shutdown) -> F) -> impl Fn() -> F + Send + Sync + 'static
where
    F: 'static,
{
    let app = app.clone();
    move || work(app.clone(), app.shutdown.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::key_messages::KeyMessage;
    use crate::telegram::MessageRef;
    use crate::testing::{test_app, test_app_with, TestApp};
    use crate::wallet::testing::OWN_RPC;

    fn on_free_port(sweep: bool) -> TestApp {
        test_app_with(|config| {
            config.internal_port = 0;
            config.fee_sweep.enabled = sweep;
        })
    }

    async fn stop_once_polling(test: &TestApp) {
        stop_once(test, "getUpdates").await;
    }

    async fn stop_once(test: &TestApp, method: &str) {
        while test.tg.calls(method).is_empty() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        test.app.shutdown.trigger();
    }

    #[tokio::test]
    async fn a_start_ends_the_messages_that_a_crash_left() {
        let test = on_free_port(false);
        test.tg.hang("getUpdates");
        let at = MessageRef { chat_id: 7, message_id: 50 };
        test.app.stores.games.save_creating_message(at).unwrap();
        let (ran, ()) = tokio::join!(run(test.app.clone()), stop_once(&test, "editMessageText"));
        ran.unwrap();
        assert_eq!(test.tg.calls("editMessageText")[0]["message_id"], 50);
        assert!(test.app.stores.games.creating_messages().unwrap().is_empty());
    }

    #[tokio::test]
    async fn runs_until_the_shutdown() {
        for sweep in [true, false] {
            let test = on_free_port(sweep);
            test.tg.hang("getUpdates");
            let at = MessageRef { chat_id: 7, message_id: 50 };
            test.app.stores.key_messages.add(&KeyMessage { at, shown_at: 0 }).unwrap();
            let (ran, ()) = tokio::join!(run(test.app.clone()), stop_once_polling(&test));
            ran.unwrap();
            assert_eq!(test.tg.calls("getMe").len(), 1);
            assert!(!test.tg.calls("setMyCommands").is_empty());
            assert_eq!(test.app.tasks.running(), 0);
            assert_eq!(test.tg.calls("deleteMessage").len(), 1, "a key that an earlier process left");
        }
    }

    #[tokio::test]
    async fn telegram_does_not_hold_up_the_start() {
        let test = on_free_port(false);
        test.tg.hang("setMyCommands");
        test.tg.hang("getUpdates");
        let work = async { tokio::join!(run(test.app.clone()), stop_once_polling(&test)) };
        let (ran, ()) = tokio::time::timeout(Duration::from_secs(5), work).await.unwrap();
        ran.unwrap();
        assert_eq!(test.app.tasks.running(), 0, "a stop does not wait for the menu");
    }

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_ends_a_start_that_hangs() {
        let test = test_app();
        test.chain.rpc.delay(OWN_RPC, Duration::from_secs(5));
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            test.app.shutdown.trigger();
        };
        let (ran, ()) = tokio::join!(run(test.app.clone()), stop);
        ran.unwrap();
        assert!(!test.chain.rpc.calls.lock().unwrap().is_empty());
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn keys_do_not_wait_for_the_rest_of_the_start() {
        let at = MessageRef { chat_id: 7, message_id: 50 };
        let hangs = test_app();
        hangs.chain.rpc.delay(OWN_RPC, Duration::from_secs(500));
        let fails = test_app_with(|config| config.evm_file = Some("no such file".into()));
        for (test, is_error) in [(hangs, false), (fails, true)] {
            test.app.stores.key_messages.add(&KeyMessage { at, shown_at: 0 }).unwrap();
            let stop = async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let deleted = test.tg.calls("deleteMessage").len();
                test.app.shutdown.trigger();
                deleted
            };
            let (ran, deleted) = tokio::join!(run(test.app.clone()), stop);
            assert_eq!((ran.is_err(), deleted), (is_error, 1));
        }
    }

    #[tokio::test]
    async fn a_start_or_a_polling_that_fails_is_an_error() {
        let test = on_free_port(false);
        test.tg.refuse("getMe", 401, "Unauthorized");
        let error = run(test.app.clone()).await.unwrap_err();
        assert!(format!("{error:#}").starts_with("Could not fetch updates: "), "{error:#}");
        assert!(test.tg.calls("getUpdates").is_empty());

        let test = on_free_port(false);
        test.tg.refuse("getUpdates", 409, "Conflict: terminated by other getUpdates request");
        let error = run(test.app.clone()).await.unwrap_err();
        assert!(format!("{error:#}").starts_with("Could not fetch updates: "), "{error:#}");
        assert!(test.app.shutdown.is_triggered());
    }

    #[tokio::test]
    async fn the_port_must_be_free() {
        let taken = TcpListener::bind("0.0.0.0:0").await.unwrap();
        let port = taken.local_addr().unwrap().port();
        let test = test_app_with(|config| config.internal_port = port);
        let error = run(test.app.clone()).await.unwrap_err();
        assert!(error.to_string().starts_with("Could not listen on "), "{error}");
        assert!(test.tg.calls("getUpdates").is_empty());
    }

    #[test]
    fn the_quadlet_lets_the_bot_end_by_itself() {
        let quadlet = include_str!("../../../deploy/quadlet/timba-bot.container");
        let seconds = |key: &str| quadlet.lines().find_map(|line| line.strip_prefix(key)?.parse().ok()).unwrap();
        let (podman, systemd): (u64, u64) = (seconds("StopTimeout="), seconds("TimeoutStopSec="));
        assert!(FINISH_LIMIT.as_secs() < podman && podman < systemd, "{podman} {systemd}");
        // Without the init process, a stop during the start waits until Podman kills the bot.
        assert!(quadlet.lines().any(|line| line == "RunInit=true"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_waits_for_work_and_reports_a_dead_job() {
        let test = test_app();
        let shutdown = Shutdown::new();
        let jobs = Jobs::new(test.app.tasks.clone(), shutdown.clone());
        let started = tokio::time::Instant::now();
        drop(test.app.tasks.spawn("payment", tokio::time::sleep(Duration::from_secs(69))));
        finish(&test.app, &jobs, Ok(())).await.unwrap();
        assert_eq!(started.elapsed().as_secs(), 69);
        drop(test.app.tasks.spawn("payment", tokio::time::sleep(Duration::from_secs(200))));
        let error = finish(&test.app, &jobs, Ok(())).await.unwrap_err();
        assert_eq!(error.to_string(), "1 task(s) did not finish in time");
        assert_eq!(started.elapsed().as_secs(), 69 + 70);
        let offline = || Err(anyhow::anyhow!("no connection"));
        drop(test.app.tasks.spawn("payment", tokio::time::sleep(Duration::from_secs(200))));
        let error = finish(&test.app, &jobs, offline()).await.unwrap_err();
        assert_eq!(format!("{error:#}"), "2 task(s) did not finish in time: no connection");
        tokio::time::sleep(Duration::from_secs(200)).await;
        let error = finish(&test.app, &jobs, offline()).await.unwrap_err();
        assert_eq!(error.to_string(), "no connection");

        jobs.run("listener", async { Ok(()) });
        tokio::time::timeout(Duration::from_secs(1), shutdown.wait()).await.unwrap();
        let error = finish(&test.app, &jobs, Ok(())).await.unwrap_err();
        assert_eq!(error.to_string(), "The job 'listener' died");
    }
}
