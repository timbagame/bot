//! Long polling. Each update is parsed alone, so one bad update cannot block the others.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use timba_runtime::{error, warn, Shutdown};

use super::{parse, Ctx, TgError};
use crate::app::App;
use crate::router;

const ALLOWED_UPDATES: &[&str] = &["message", "callback_query"];
/// Updates handled at the same time, as in the grammY runner.
const MAX_RUNNING: usize = 500;
const FIRST_RETRY: Duration = Duration::from_millis(100);
const MAX_RETRY: Duration = Duration::from_secs(60);
const CONFIRM_LIMIT: Duration = Duration::from_secs(5);

/// Fetches and handles updates until the shutdown starts. Handlers keep running in
/// `app.tasks`; wait for those before the process ends.
pub async fn run(app: &Arc<App>, shutdown: &Shutdown) -> Result<(), TgError> {
    // The ID after the last update. Asking for it confirms all updates before it.
    let mut offset: i64 = 0;
    let mut retry = FIRST_RETRY;
    while !shutdown.is_triggered() {
        let free = MAX_RUNNING.saturating_sub(app.tasks.running());
        if free == 0 {
            shutdown.sleep(50).await;
            continue;
        }
        let params = json!({
            "timeout": 30, "offset": offset, "limit": free.min(100), "allowed_updates": ALLOWED_UPDATES,
        });
        let updates = tokio::select! {
            updates = app.tg.updates(params) => updates,
            () = shutdown.wait() => break,
        };
        let error = match updates {
            Ok(updates) => {
                retry = FIRST_RETRY;
                for update in updates {
                    // The last one counts, not the highest: after a quiet week Telegram starts
                    // again with a lower ID.
                    if let Some(id) = update.get("update_id").and_then(Value::as_i64) {
                        offset = id + 1;
                    }
                    handle(app, update);
                }
                continue;
            }
            Err(error) => error,
        };
        // The token is wrong, or another instance polls with it.
        if matches!(error.code(), Some(401 | 404 | 409)) {
            return Err(error);
        }
        error!("Could not fetch updates: {error}");
        let wait = error.retry_after().unwrap_or(retry);
        shutdown.sleep(u64::try_from(wait.as_millis()).unwrap_or(u64::MAX)).await;
        retry = (retry * 2).min(MAX_RETRY);
    }
    if offset != 0 {
        // Without this, Telegram sends the last updates again after the restart, and a tip would
        // be paid twice. A new update in the answer stays unconfirmed, so it is not lost.
        let confirm = app.tg.updates(json!({ "timeout": 0, "offset": offset, "limit": 1 }));
        match tokio::time::timeout(CONFIRM_LIMIT, confirm).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => warn!("Could not confirm the last updates: {error}"),
            Err(_) => warn!("Could not confirm the last updates in time"),
        }
    }
    Ok(())
}

fn handle(app: &Arc<App>, update: Value) {
    let id = update.get("update_id").cloned().unwrap_or_default();
    let update = match parse::update(update) {
        Ok(update) => update,
        Err(error) => {
            warn!("Skipped update {id}: {error}");
            return;
        }
    };
    let ctx = Ctx::new(app.clone(), update);
    let turn = app.order.enqueue(router::order_keys(&ctx));
    drop(app.tasks.spawn(format!("update {id}"), async move {
        turn.ready().await;
        router::route(&ctx).await;
        drop(turn);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{message, test_app, TestApp};
    use tokio::time::Instant;

    fn answer(test: &TestApp, updates: Value) {
        test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": updates })));
    }

    fn offsets(test: &TestApp) -> Vec<i64> {
        test.tg.calls("getUpdates").iter().map(|params| params["offset"].as_i64().unwrap()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_bad_update_is_skipped_and_confirmed() {
        let test = test_app();
        answer(
            &test,
            json!([
                { "update_id": 10, "message": { "message_id": "not a number" } },
                { "update_id": 11, "message": message(5, "/help", false) },
                { "message": message(5, "no ID", false) },
            ]),
        );
        test.tg.refuse("getUpdates", 409, "Conflict");
        let error = run(&test.app, &Shutdown::new()).await.unwrap_err();
        assert_eq!(error.code(), Some(409));
        assert_eq!(offsets(&test), [0, 12]);
        assert_eq!(
            test.tg.calls("getUpdates")[0],
            json!({ "timeout": 30, "offset": 0, "limit": 100, "allowed_updates": ["message", "callback_query"] })
        );
        assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
        assert_eq!(test.tg.calls("sendMessage").len(), 1, "the good update was handled");
    }

    #[tokio::test(start_paused = true)]
    async fn failures_wait_longer_each_time() {
        let test = test_app();
        for _ in 0..12 {
            test.tg.refuse("getUpdates", 502, "Bad Gateway");
        }
        let limited = json!({
            "ok": false, "error_code": 429, "description": "Too Many Requests", "parameters": { "retry_after": 90 },
        });
        test.tg.answer("getUpdates", Ok(limited));
        answer(&test, json!([]));
        test.tg.refuse("getUpdates", 500, "Internal");
        test.tg.refuse("getUpdates", 401, "Unauthorized");
        let start = Instant::now();
        assert_eq!(run(&test.app, &Shutdown::new()).await.unwrap_err().code(), Some(401));
        let doubled: u64 = (0..10).map(|step| 100 << step).sum();
        assert_eq!(start.elapsed().as_millis() as u64, doubled + 2 * 60_000 + 90_000 + 100);
    }

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_confirms_what_was_handled() {
        let test = test_app();
        let shutdown = Shutdown::new();
        shutdown.trigger();
        run(&test.app, &shutdown).await.unwrap();
        assert!(test.tg.methods().is_empty(), "nothing to confirm");

        let shutdown = Shutdown::new();
        answer(&test, json!([{ "update_id": 700, "message": message(5, "hi", false) }]));
        answer(&test, json!([{ "update_id": 20, "message": message(5, "hi", false) }]));
        test.tg.hang("getUpdates");
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            shutdown.trigger();
        };
        let (done, ()) = tokio::join!(run(&test.app, &shutdown), stop);
        done.unwrap();
        assert_eq!(offsets(&test), [0, 701, 21, 21], "a lower ID after a pause is followed");
        assert_eq!(test.tg.calls("getUpdates")[3], json!({ "timeout": 0, "offset": 21, "limit": 1 }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_confirmation_does_not_stop_the_shutdown() {
        for hangs in [true, false] {
            let test = test_app();
            let shutdown = Shutdown::new();
            answer(&test, json!([{ "update_id": 1, "message": message(5, "hi", false) }]));
            test.tg.hang("getUpdates");
            if hangs {
                test.tg.hang("getUpdates");
            } else {
                test.tg.refuse("getUpdates", 401, "Unauthorized");
            }
            let stop = async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                shutdown.trigger();
            };
            let start = Instant::now();
            let (done, ()) = tokio::join!(run(&test.app, &shutdown), stop);
            done.unwrap();
            assert_eq!(start.elapsed().as_secs(), if hangs { 6 } else { 1 });
        }
    }

    #[tokio::test(start_paused = true)]
    async fn waits_while_too_many_updates_run() {
        let test = test_app();
        let shutdown = Shutdown::new();
        let (release, released) = tokio::sync::watch::channel(false);
        for _ in 0..MAX_RUNNING - 1 {
            let mut released = released.clone();
            drop(test.app.tasks.spawn("busy", async move { drop(released.wait_for(|released| *released).await) }));
        }
        test.tg.hang("getUpdates");
        let limited = tokio::time::timeout(Duration::from_secs(1), run(&test.app, &shutdown)).await;
        assert!(limited.is_err());
        assert_eq!(test.tg.calls("getUpdates")[0]["limit"], 1, "only one more fits");
        let mut last = released.clone();
        drop(test.app.tasks.spawn("busy", async move { drop(last.wait_for(|released| *released).await) }));
        let full = tokio::time::timeout(Duration::from_secs(1), run(&test.app, &shutdown)).await;
        assert!(full.is_err());
        assert_eq!(test.tg.calls("getUpdates").len(), 1);
        release.send(true).unwrap();
        test.tg.refuse("getUpdates", 401, "Unauthorized");
        run(&test.app, &shutdown).await.unwrap_err();
    }
}
