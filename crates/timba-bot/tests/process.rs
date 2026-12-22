//! The program as systemd and Podman run it, against a small Telegram server.

use std::net::SocketAddr;
use std::process::{Output, Stdio};
use std::time::Duration;

use axum::extract::Path;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::process::{Child, Command};

/// Answers every bot like Telegram. The bot `2:x` has no valid token.
async fn telegram() -> SocketAddr {
    let answer = |Path((bot, method)): Path<(String, String)>| async move {
        if bot == "bot2:x" {
            return Json(json!({ "ok": false, "error_code": 401, "description": "Unauthorized" }));
        }
        let result: Value = match method.as_str() {
            "getMe" => json!({ "id": 99, "is_bot": true, "first_name": "Timba", "username": "timba_bot" }),
            "getUpdates" => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                json!([])
            }
            _ => json!(true),
        };
        Json(json!({ "ok": true, "result": result }))
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new().route("/{bot}/{method}", axum::routing::any(answer));
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

async fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port()
}

fn bot(arguments: &[&str], settings: &[(&str, String)]) -> Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_timba-bot"));
    // Only what the coverage tool needs, so that no setting of the developer gets in.
    let kept = std::env::vars().filter(|(key, _)| key.starts_with("LLVM_"));
    let directory = std::env::temp_dir().display().to_string();
    command.env_clear().envs(kept).env("BOT_DB_DIR", directory).envs(settings.iter().cloned()).args(arguments);
    command.stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn().unwrap()
}

async fn output(child: Child) -> (Option<i32>, String) {
    let limit = Duration::from_secs(60);
    let Output { status, stdout, stderr } =
        tokio::time::timeout(limit, child.wait_with_output()).await.expect("the process ends").unwrap();
    (status.code(), String::from_utf8_lossy(&[stdout, stderr].concat()).into_owned())
}

#[tokio::test]
async fn runs_answers_the_probe_and_stops() {
    let port = ("BOT_INTERNAL_PORT", free_port().await.to_string());
    let telegram = ("TELEGRAM_API_ROOT", format!("http://{}", telegram().await));
    let probe = || output(bot(&["healthcheck"], std::slice::from_ref(&port)));
    assert_eq!(probe().await.0, Some(1), "nothing runs yet");

    let settings = [port.clone(), telegram, ("TELEGRAM_TOKEN", "1:x".to_string())];
    let running = bot(&[], &settings);
    let id = running.id().unwrap().to_string();
    let mut healthy = false;
    for _ in 0..100 {
        healthy = healthy || probe().await.0 == Some(0);
        if healthy {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(healthy, "the probe never succeeded");
    assert!(Command::new("kill").args(["-TERM", &id]).status().await.unwrap().success());
    let (code, log) = output(running).await;
    assert_eq!(code, Some(0), "{log}");
    assert!(log.contains("🛑 Received SIGTERM") && log.contains("✅ Bot stopped successfully"), "{log}");
    assert!(!log.contains("1:x"), "the token is in the log");
}

#[tokio::test]
async fn a_bot_that_cannot_work_ends_with_an_error() {
    let (code, log) = output(bot(&["serve"], &[])).await;
    assert!(code == Some(1) && log.contains("TELEGRAM_TOKEN is required"), "{code:?} {log}");

    let telegram = ("TELEGRAM_API_ROOT", format!("http://{}", telegram().await));
    let (code, log) = output(bot(&[], &[telegram, ("TELEGRAM_TOKEN", "2:x".to_string())])).await;
    assert!(code == Some(1) && log.contains("Unauthorized"), "{code:?} {log}");
    assert!(!log.contains("2:x"), "the token is in the log");
}

#[tokio::test]
async fn operators_have_their_commands() {
    let token = ("TELEGRAM_TOKEN", "1:x".to_string());
    let (code, log) = output(bot(&["show-swap-stats"], &[token])).await;
    assert!(code == Some(1) && log.contains("not ported yet"), "{code:?} {log}");
    let (code, log) = output(bot(&["resolve-pending-game-creation"], &[])).await;
    assert!(code == Some(2) && log.contains("--confirm"), "{code:?} {log}");
}
