//! Long polling. Each update is parsed alone, so one bad update cannot block the others.

use std::sync::Arc;
use std::time::Duration;

use frankenstein::updates::Update;
use serde_json::{json, Value};
use timba_runtime::{error, warn, Shutdown};

use super::{Ctx, TgError};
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
    let mut offset: i64 = 0;
    let result = poll(app, shutdown, &mut offset).await;
    if result.is_ok() && offset > 0 {
        confirm(app, offset).await;
    }
    result
}

/// A shutdown can cut off the request that tells Telegram which updates arrived. Without that,
/// the next start gets them again, and a button that pays would pay twice.
async fn confirm(app: &Arc<App>, offset: i64) {
    let params = json!({ "timeout": 0, "offset": offset, "limit": 1, "allowed_updates": ALLOWED_UPDATES });
    match tokio::time::timeout(CONFIRM_LIMIT, app.tg.call_raw("getUpdates", params)).await {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => warn!("Could not confirm the last updates: {error}"),
        Err(_) => warn!("Could not confirm the last updates in time"),
    }
}

async fn poll(app: &Arc<App>, shutdown: &Shutdown, offset: &mut i64) -> Result<(), TgError> {
    let mut retry = FIRST_RETRY;
    while !shutdown.is_triggered() {
        let free = MAX_RUNNING.saturating_sub(app.tasks.running());
        if free == 0 {
            shutdown.sleep(50).await;
            continue;
        }
        let params = json!({
            "timeout": 30, "offset": *offset, "limit": free.min(100), "allowed_updates": ALLOWED_UPDATES,
        });
        let updates = tokio::select! {
            updates = app.tg.call_raw("getUpdates", params) => updates,
            () = shutdown.wait() => return Ok(()),
        };
        match updates {
            Ok(updates) => {
                retry = FIRST_RETRY;
                for update in updates.as_array().into_iter().flatten() {
                    // Without an ID the update cannot be confirmed, but it cannot be skipped either.
                    if let Some(id) = update.get("update_id").and_then(Value::as_i64) {
                        // Not the highest ID: after a quiet week Telegram continues at a random one.
                        *offset = id + 1;
                    }
                    handle(app, update);
                }
            }
            // The token is wrong, or another instance polls with it.
            Err(error) if matches!(error.code(), Some(401 | 409)) => return Err(error),
            Err(error) => {
                error!("Could not fetch updates: {error}");
                shutdown.sleep(retry.as_millis() as u64).await;
                retry = (retry * 2).min(MAX_RETRY);
            }
        }
    }
    Ok(())
}

fn handle(app: &Arc<App>, update: &Value) {
    let update = match serde_json::from_value::<Update>(update.clone()) {
        Ok(update) => update,
        Err(error) => {
            warn!("Skipped update {}: {error}", update.get("update_id").unwrap_or(&Value::Null));
            return;
        }
    };
    let ctx = Ctx::new(app.clone(), update);
    let turn = app.order.enqueue(router::order_keys(&ctx));
    drop(app.tasks.spawn(format!("update {}", ctx.update.update_id), async move {
        turn.ready().await;
        if let Err(error) = router::route(&ctx).await {
            error!("Failed to handle update {}: {error:#}", ctx.update.update_id);
        }
        drop(turn);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{message, test_app};

    #[tokio::test(start_paused = true)]
    async fn a_bad_update_is_skipped_and_confirmed() {
        let test = test_app();
        let updates = json!([
            { "update_id": 90, "message": { "message_id": "not a number" } },
            { "update_id": 11, "message": message(5, "hi", false) },
        ]);
        test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": updates })));
        test.tg.refuse("getUpdates", 400, "Bad Request");
        test.tg.refuse("getUpdates", 409, "Conflict");
        let error = run(&test.app, &Shutdown::new()).await.unwrap_err();
        assert_eq!(error.code(), Some(409));
        let offsets: Vec<_> = test.tg.calls("getUpdates").iter().map(|params| params["offset"].clone()).collect();
        assert_eq!(offsets, [0, 12, 12]);
        assert_eq!(test.tg.calls("getUpdates")[0]["allowed_updates"], json!(["message", "callback_query"]));
    }

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_confirms_the_updates_that_arrived() {
        let test = test_app();
        let shutdown = Shutdown::new();
        let updates = json!([{ "update_id": 11, "message": message(5, "hi", false) }]);
        test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": updates })));
        test.tg.refuse("getUpdates", 500, "Internal Server Error");
        let stop = async {
            tokio::time::sleep(FIRST_RETRY / 2).await;
            shutdown.trigger();
        };
        let (result, ()) = tokio::join!(run(&test.app, &shutdown), stop);
        result.unwrap();
        let calls = test.tg.calls("getUpdates");
        assert_eq!(calls.len(), 3);
        let confirmation = json!({
            "timeout": 0, "offset": 12, "limit": 1, "allowed_updates": ["message", "callback_query"],
        });
        assert_eq!(calls[2], confirmation);
    }

    #[tokio::test]
    async fn a_shutdown_ends_the_polling() {
        let test = test_app();
        let shutdown = Shutdown::new();
        shutdown.trigger();
        run(&test.app, &shutdown).await.unwrap();
        assert!(test.tg.methods().is_empty());
    }
}
