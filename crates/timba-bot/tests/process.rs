//! The program as systemd and Podman run it, against a small Telegram server.

use std::net::SocketAddr;
use std::path::Path;
use std::process::{Output, Stdio};
use std::time::Duration;

use axum::extract;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::process::{Child, Command};

/// Answers every bot like Telegram. The bot `2:x` has no valid token.
async fn telegram() -> SocketAddr {
    let answer = |extract::Path((bot, method)): extract::Path<(String, String)>, body: String| async move {
        if bot == "bot2:x" {
            return Json(json!({ "ok": false, "error_code": 401, "description": "Unauthorized" }));
        }
        let result: Value = match method.as_str() {
            "getMe" => json!({ "id": 99, "is_bot": true, "first_name": "Timba", "username": "timba_bot" }),
            // Only the last request of a stop does not wait for updates. It takes a second here.
            "getUpdates" if body.contains(r#""timeout":0"#) => {
                tokio::time::sleep(Duration::from_secs(1)).await;
                json!([])
            }
            "getUpdates" => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                json!([{ "update_id": 10 }])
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

/// A public test phrase, which holds nothing.
const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

/// Settings of a bot that can start: its Telegram and its wallets.
fn settings(telegram: SocketAddr, token: &str) -> Vec<(&'static str, String)> {
    vec![
        ("TELEGRAM_API_ROOT", format!("http://{telegram}")),
        ("TELEGRAM_TOKEN", token.into()),
        ("MNEMONIC", PHRASE.into()),
        // Nothing listens there.
        ("SOLANA_NETWORK", "http://127.0.0.1:9".into()),
        ("HTTPS_PROXY", "http://127.0.0.1:9".into()),
    ]
}

/// Runs the program with its databases in `directory`.
fn bot(directory: &Path, arguments: &[&str], settings: &[(&str, String)]) -> Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_timba-bot"));
    // Only what the coverage tool needs, so that no setting of the developer gets in.
    let kept = std::env::vars().filter(|(key, _)| key.starts_with("LLVM_"));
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
    let directory = tempfile::tempdir().unwrap();
    let probe = || output(bot(directory.path(), &["healthcheck"], std::slice::from_ref(&port)));
    assert_eq!(probe().await.0, Some(1), "nothing runs yet");

    let mut settings = settings(telegram().await, "1:x");
    settings.push(port.clone());
    let running = bot(directory.path(), &[], &settings);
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
    let stop = || async { Command::new("kill").args(["-TERM", &id]).status().await.unwrap().success() };
    assert!(stop().await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(stop().await, "it still talks to Telegram");
    let (code, log) = output(running).await;
    assert_eq!(code, Some(0), "a second signal cuts nothing off: {log}");
    assert!(log.contains("🛑 Received SIGTERM") && log.contains("✅ Bot stopped successfully"), "{log}");
    assert!(!log.contains("1:x") && !log.contains("abandon"), "a secret is in the log");
}

#[tokio::test]
async fn a_bot_that_cannot_work_ends_with_an_error() {
    let directory = tempfile::tempdir().unwrap();
    let (code, log) = output(bot(directory.path(), &["serve"], &[])).await;
    assert!(code == Some(1) && log.contains("TELEGRAM_TOKEN is required"), "{code:?} {log}");

    let mut settings = settings(telegram().await, "2:x");
    // Another program can have the default port.
    settings.push(("BOT_INTERNAL_PORT", free_port().await.to_string()));
    let (code, log) = output(bot(directory.path(), &[], &settings)).await;
    assert!(code == Some(1) && log.contains("Unauthorized"), "{code:?} {log}");
    assert!(!log.contains("2:x"), "the token is in the log");
}

#[tokio::test]
async fn operators_have_their_commands() {
    let directory = tempfile::tempdir().unwrap();
    let settings = settings(telegram().await, "1:x");
    let (code, log) = output(bot(directory.path(), &["show-swap-stats"], &settings)).await;
    assert!(code == Some(0) && log.contains("No successful Jupiter swaps recorded yet."), "{code:?} {log}");
    let databases = directory.path().to_str().unwrap();
    let (code, log) = output(bot(directory.path(), &["verify-state", "--databases", databases], &settings)).await;
    assert!(code == Some(0) && log.contains("games.sqlite"), "{code:?} {log}");
    let (code, log) = output(bot(directory.path(), &["resolve-pending-game-creation"], &[])).await;
    assert!(code == Some(2) && log.contains("--confirm"), "{code:?} {log}");
}
