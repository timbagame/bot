//! Internal HTTP API, reachable only from the Podman network and the health probe.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use timba_protocol::http::bot::COMPLETED_GAME_NOTIFICATION;
use timba_runtime::error;

use crate::app::App;
use crate::handlers::games::{self, CompletedGame};
use crate::wrapped;

/// The most bytes a request may hold. Room for the largest one, which checks its own limit.
pub const MAX_BODY: usize = 32 * 1024;
const _: () = assert!(MAX_BODY > wrapped::MAX_BODY);

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/health", get(|| async { Json(json!({ "status": "ok" })) }))
        .route("/internal/completed", post(completed))
        .route("/internal/wrapped/identity", post(wrapped_identity))
        .route("/internal/wrapped/share", post(wrapped_card))
        .fallback(not_found)
        .method_not_allowed_fallback(not_found)
        .with_state(app)
}

/// The oracle paid the winner of a coinflip.
async fn completed(State(app): State<Arc<App>>, body: Bytes) -> Response {
    let Ok(body) = serde_json::from_slice::<Value>(&body) else { return internal_error() };
    let Some(completed) = completed_game(&body) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Invalid completion notification" }))).into_response();
    };
    // The oracle may hang up before the game is stored and shown.
    let work = app.tasks.spawn("completed game", {
        let app = app.clone();
        async move { games::game_completed(&app, completed).await }
    });
    // The task itself logs that it panicked.
    let result = work.await.ok().flatten().unwrap_or_else(|| Err(anyhow::anyhow!("no result")));
    completion_answer(result)
}

fn completion_answer(result: anyhow::Result<()>) -> Response {
    match result {
        Ok(()) => Json(json!({ "success": true })).into_response(),
        Err(error) => {
            error!("Error handling /internal/completed: {error:#}");
            internal_error()
        }
    }
}

fn internal_error() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "Internal server error" }))).into_response()
}

fn completed_game(body: &Value) -> Option<CompletedGame> {
    let parsed = timba_protocol::schema::parse(&COMPLETED_GAME_NOTIFICATION, body).ok()?;
    let text = |key: &str| parsed.get(key).and_then(Value::as_str).map(str::to_string);
    Some(CompletedGame {
        game: text("gameAddress")?,
        winner: text("winnerAddress")?,
        pot: parsed.get("totalPot")?.as_f64()?,
        signature: text("winnerTxSignature")?,
    })
}

async fn wrapped_identity(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    wrapped::identity(app, headers, body).await
}

async fn wrapped_card(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    wrapped::prepare_card(app, headers, body).await
}

async fn not_found() -> impl IntoResponse {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::test_app;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    async fn ask(method: &str, path: &str, body: &str) -> (u16, String) {
        let request = Request::builder().method(method).uri(path).body(Body::from(body.to_string())).unwrap();
        read(router(test_app().app).oneshot(request).await.unwrap()).await
    }

    async fn read(response: Response) -> (u16, String) {
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 10_000).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn answers_the_health_probe_and_nothing_unknown() {
        assert_eq!(ask("GET", "/health", "").await, (200, r#"{"status":"ok"}"#.into()));
        let not_found = (404, r#"{"error":"Not found"}"#.to_string());
        for (method, path) in [("POST", "/health"), ("GET", "/"), ("GET", "/internal/completed")] {
            assert_eq!(ask(method, path, "").await, not_found, "{method} {path}");
        }
    }

    #[tokio::test]
    async fn wrapped_requests_need_the_key() {
        for path in ["/internal/wrapped/identity", "/internal/wrapped/share"] {
            assert_eq!(ask("POST", path, "{}").await, (403, String::new()), "{path}");
        }
    }

    #[tokio::test]
    async fn the_oracle_learns_whether_a_result_was_handled() {
        let address = "11111111111111111111111111111111";
        let signature = "1".repeat(64);
        let valid = json!({
            "gameAddress": address, "winnerAddress": "So11111111111111111111111111111111111111112",
            "winnerTxSignature": signature, "totalPot": 1.5,
        });
        let expected = CompletedGame {
            game: address.into(),
            winner: "So11111111111111111111111111111111111111112".into(),
            pot: 1.5,
            signature,
        };
        assert_eq!(completed_game(&valid), Some(expected));
        let failed = (500, r#"{"error":"Internal server error"}"#.to_string());
        assert_eq!(ask("POST", "/internal/completed", &valid.to_string()).await, failed, "not ported yet");
        assert_eq!(ask("POST", "/internal/completed", "{").await, failed);
        let invalid = (400, r#"{"error":"Invalid completion notification"}"#.to_string());
        assert_eq!(ask("POST", "/internal/completed", "{}").await, invalid);
        assert_eq!(read(completion_answer(Ok(()))).await, (200, r#"{"success":true}"#.into()));
    }
}
