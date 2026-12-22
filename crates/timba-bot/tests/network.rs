//! The two HTTP clients against real servers on this machine.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::header::LOCATION;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::Router;
use serde_json::{json, Value};
use timba_bot::http::{HttpError, HttpTransport, Network, Request};
use timba_bot::telegram::api::{Body, BotTransport, HttpBotTransport, Upload};
use timba_bot::telegram::{Outgoing, Telegram, TgError};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;

async fn serve(router: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await });
    address
}

#[tokio::test]
async fn sends_json_and_files_to_telegram() {
    type Seen = Arc<Mutex<Vec<(String, String, String)>>>;
    let seen = Seen::default();
    let record = seen.clone();
    let router = Router::new().fallback(move |uri: Uri, headers: HeaderMap, body: Bytes| async move {
        let kind = headers["content-type"].to_str().unwrap().to_string();
        record.lock().unwrap().push((uri.path().into(), kind, String::from_utf8_lossy(&body).into_owned()));
        let message = json!({ "message_id": 3, "date": 1, "chat": { "id": 5, "type": "private" } });
        json!({ "ok": true, "result": message }).to_string()
    });
    let root = format!("http://{}/", serve(router).await);
    let telegram = Telegram::new(Arc::new(HttpBotTransport::new(&root, "1:x").unwrap()));
    assert_eq!(telegram.send(5, "hi").await.unwrap().message_id, 3);
    let photo = Upload { name: "card.png".into(), bytes: b"PNG bytes".to_vec() };
    telegram.send(5, Outgoing::html("<b>card</b>").photo_file(photo)).await.unwrap();

    let seen = seen.lock().unwrap();
    let (path, kind, body) = &seen[0];
    assert_eq!((path.as_str(), kind.as_str()), ("/bot1:x/sendMessage", "application/json"));
    assert_eq!(serde_json::from_str::<Value>(body).unwrap(), json!({ "chat_id": 5, "text": "hi" }));
    let (path, kind, body) = &seen[1];
    assert!(path == "/bot1:x/sendPhoto" && kind.starts_with("multipart/form-data; boundary="), "{path} {kind}");
    for part in [
        "name=\"chat_id\"\r\n\r\n5\r\n",
        "name=\"caption\"\r\n\r\n<b>card</b>\r\n",
        "name=\"photo\"; filename=\"card.png\"\r\n\r\nPNG bytes\r\n",
    ] {
        assert!(body.contains(part), "no {part:?} in {body}");
    }
}

#[tokio::test]
async fn an_error_never_shows_the_token() {
    let page = serve(Router::new().fallback(|| async { (StatusCode::BAD_GATEWAY, "<html>") })).await;
    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap()
    };
    for address in [page, closed] {
        let transport = HttpBotTransport::new(&format!("http://{address}"), "1:secret").unwrap();
        let error = transport.send("getMe", &Body::Json(json!({}))).await.unwrap_err();
        assert!(matches!(error, TgError::NoAnswer { .. }), "{error:?}");
        assert!(!format!("{error} {error:?}").contains("secret"), "{error:?}");
    }
}

#[tokio::test]
async fn only_the_wait_for_updates_is_long() {
    for (method, seconds) in [("sendMessage", 20), ("getUpdates", 60)] {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", server.local_addr().unwrap());
        let transport = HttpBotTransport::new(&root, "1:x").unwrap();
        let body = Body::Json(json!({}));
        let silence = async {
            let (mut connection, _) = server.accept().await.unwrap();
            connection.read_u8().await.unwrap();
            // The request is there. From now on, only the clock moves.
            tokio::time::pause();
            let start = tokio::time::Instant::now();
            (connection, start)
        };
        let (error, (_connection, start)) = tokio::join!(transport.send(method, &body), silence);
        assert!(matches!(error, Err(TgError::NoAnswer { .. })), "{error:?}");
        assert_eq!(start.elapsed().as_secs_f64().round(), f64::from(seconds));
        tokio::time::resume();
    }
}

#[tokio::test]
async fn talks_to_other_services() {
    let router = Router::new().fallback(|method: Method, uri: Uri, headers: HeaderMap, body: Bytes| async move {
        let header = |name: &str| headers.get(name).map(|value| value.to_str().unwrap());
        let about = json!({
            "method": method.as_str(), "path": uri.path(), "type": header("content-type"), "key": header("x-api-key"),
        });
        if body == "slow" {
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
        let about = json!([about, String::from_utf8_lossy(&body)]);
        (StatusCode::CREATED, [("X-Answer", "yes")], about.to_string())
    });
    let address = serve(router).await;
    let network = Network::new().unwrap();
    let limit = Duration::from_secs(10);

    let request = Request::get(format!("http://{address}/a"), limit).header("X-Api-Key", "k");
    let response = network.send(request).await.unwrap();
    assert!(response.is_success() && response.status == 201);
    assert_eq!((response.header("x-answer"), response.header("x-other")), (Some("yes"), None));
    let about = json!([{ "method": "GET", "path": "/a", "type": null, "key": "k" }, ""]);
    assert_eq!(response.json::<Value>(), Ok(about));
    assert!(matches!(response.json::<u8>(), Err(HttpError::Decode(_))));

    let request = Request::post_json(format!("http://{address}/b"), &json!({ "a": 1 }), limit);
    let about = json!([{ "method": "POST", "path": "/b", "type": "application/json", "key": null }, "{\"a\":1}"]);
    assert_eq!(network.send(request).await.unwrap().json::<Value>(), Ok(about));

    let slow = Request {
        body: Some(b"slow".to_vec()),
        ..Request::get(format!("http://{address}/?key=secret"), Duration::from_millis(50))
    };
    let error = network.send(slow).await.unwrap_err();
    assert_eq!(error, HttpError::Timeout { host: "127.0.0.1".into() });
    let closed = network.send(Request::get("http://127.0.0.1:1/?key=secret", limit)).await.unwrap_err();
    assert!(matches!(&closed, HttpError::Unreachable { host, .. } if host == "127.0.0.1"), "{closed:?}");
    assert!(!format!("{closed} {closed:?}").contains("secret"), "{closed:?}");
    assert!(network.send(Request::get("no url", limit)).await.is_err());
}

#[tokio::test]
async fn only_the_same_server_gets_a_request_again() {
    let asked = Arc::new(Mutex::new(0));
    let count = asked.clone();
    let other = serve(Router::new().fallback(move || async move { *count.lock().unwrap() += 1 })).await;
    let router = Router::new().fallback(move |uri: Uri, headers: HeaderMap| async move {
        let to = match uri.path() {
            "/moved" => "/new".to_string(),
            "/away" => format!("http://{other}/"),
            "/circle" => "/circle".to_string(),
            _ => return (StatusCode::OK, HeaderMap::new(), headers["x-api-key"].to_str().unwrap().to_string()),
        };
        (StatusCode::TEMPORARY_REDIRECT, HeaderMap::from_iter([(LOCATION, to.parse().unwrap())]), String::new())
    });
    let address = serve(router).await;
    let network = Network::new().unwrap();
    let get = |path: &str| {
        let url = format!("http://{address}{path}");
        network.send(Request::get(url, Duration::from_secs(10)).header("X-Api-Key", "k"))
    };
    assert_eq!(get("/moved").await.unwrap().body, b"k");
    assert_eq!(get("/away").await.unwrap().status, 307);
    assert_eq!(*asked.lock().unwrap(), 0);
    assert!(matches!(get("/circle").await, Err(HttpError::Unreachable { .. })));
}
