//! Internal HTTP API, reachable only from the Podman network and the health probe.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use timba_runtime::http::limit_bodies;

use crate::app::App;

pub fn router(app: Arc<App>) -> Router {
    limit_bodies(
        Router::new()
            .route("/health", get(|| async { Json(json!({ "status": "ok" })) }))
            .fallback(not_found)
            .method_not_allowed_fallback(not_found)
            .with_state(app),
    )
}

async fn not_found() -> impl IntoResponse {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" })))
}
