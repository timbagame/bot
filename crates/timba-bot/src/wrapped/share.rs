//! The two requests of the Wrapped server. Only it knows the key that signs them.

use std::sync::Arc;

use axum::body::Bytes;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::Sha256;
use timba_protocol::schema::js_to_number;
use timba_runtime::error;
use timba_runtime::time::now_secs;

use super::auth::{verify, Visitor};
use super::{Identity, YEAR_START};
use crate::app::App;
use crate::handlers::services;
use crate::telegram::{harmless, TgError};

/// The most a request may hold, in bytes.
pub const MAX_BODY: usize = 24_000;
/// 2027-01-01 in UTC, in Unix seconds.
const YEAR_END: i64 = 1_798_761_600;
/// Seconds after the launch: a recap is asked for at once, a card is shared later.
const IDENTITY_AGE: i64 = 300;
const SHARE_AGE: i64 = 1_500;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdentityRequest {
    init_data: String,
    cutoff: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardRequest {
    init_data: String,
    photo: String,
    thumb: String,
    #[serde(default)]
    show_name: Value,
}

/// Which player opened the mini app, and what the bot knows about them.
pub async fn identity(app: Arc<App>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(refused) = authenticate(&app, &headers, &body) {
        return refused.into_response();
    }
    let Some((user, cutoff)) = identity_request(&app, &body) else { return bad_request() };
    identity_answer(services::wrapped_identity(&app, user, cutoff))
}

/// Who opened the mini app, and until when their tips count.
fn identity_request(app: &App, body: &[u8]) -> Option<(u64, i64)> {
    let request: IdentityRequest = serde_json::from_slice(body).ok()?;
    let visitor = visitor(app, &request.init_data, IDENTITY_AGE)?;
    // The year ends with the first second of the next one.
    (request.cutoff > YEAR_START && request.cutoff <= YEAR_END).then_some((visitor.id, request.cutoff))
}

fn identity_answer(identity: anyhow::Result<Option<Identity>>) -> Response {
    match identity {
        Ok(identity) => Json(json!({ "identity": identity })).into_response(),
        Err(error) => {
            error!("Could not read a Wrapped identity: {error:#}");
            bad_request()
        }
    }
}

/// Prepares a card that the player can send to any chat.
pub async fn prepare_card(app: Arc<App>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(origin) = app.config.wrapped.origin.as_deref() else { return StatusCode::FORBIDDEN.into_response() };
    if let Err(refused) = authenticate(&app, &headers, &body) {
        return refused.into_response();
    }
    let Ok(request) = serde_json::from_slice::<CardRequest>(&body) else { return bad_request() };
    if !is_card(&request.photo) || !is_card(&request.thumb) {
        return bad_request();
    }
    let Some(visitor) = visitor(&app, &request.init_data, SHARE_AGE) else { return bad_request() };
    let name = visitor.name.as_str();
    let name = Some(name).filter(|name| request.show_name == Value::Bool(true) && !name.is_empty());
    match save_card(&app, visitor.id, origin, &request, name).await {
        Ok(Some(id)) => Json(json!({ "id": id })).into_response(),
        Ok(None) => bad_request(),
        Err(error) => {
            error!("Could not prepare a Wrapped card: {error}");
            bad_request()
        }
    }
}

async fn save_card(
    app: &App,
    user_id: u64,
    origin: &str,
    request: &CardRequest,
    name: Option<&str>,
) -> Result<Option<String>, TgError> {
    let owner = name.map_or_else(
        || "My ".to_string(),
        |name| format!("{} · ", harmless(name).replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")),
    );
    let username = app.tg.me().map(|me| me.username.as_str()).unwrap_or_default();
    let open = json!({
        "text": "Get your Wrapped",
        "url": format!("https://t.me/{username}/wrapped?startapp=wrapped_2026"),
    });
    let card = json!({
        "type": "photo",
        "id": hex::encode(rand::random::<[u8; 16]>()),
        "photo_url": format!("{origin}{}", request.photo),
        "thumbnail_url": format!("{origin}{}", request.thumb),
        "parse_mode": "HTML",
        "caption": format!("<b>{owner}Timba Wrapped 2026</b>\n\n<i>Think you can beat me?</i>"),
        "reply_markup": { "inline_keyboard": [[open]] },
    });
    let fields = Map::from_iter([
        ("user_id".to_string(), json!(user_id)),
        ("result".to_string(), card),
        ("allow_user_chats".to_string(), json!(true)),
        ("allow_bot_chats".to_string(), json!(false)),
        ("allow_group_chats".to_string(), json!(true)),
        ("allow_channel_chats".to_string(), json!(true)),
    ]);
    let saved = app.tg.call_raw("savePreparedInlineMessage", fields, None).await?;
    let is_usable = saved.get("expiration_date").and_then(Value::as_i64).is_some_and(|until| until > now_secs());
    let id = saved.get("id").and_then(Value::as_str).filter(|id| is_usable && !id.is_empty());
    Ok(id.map(str::to_string))
}

/// Checks that the Wrapped server signed this body.
fn authenticate(app: &App, headers: &HeaderMap, body: &[u8]) -> Result<(), StatusCode> {
    let header = |name: header::HeaderName| headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default();
    let key = app.config.wrapped.share_key.as_deref().ok_or(StatusCode::FORBIDDEN)?;
    let signature = header(header::AUTHORIZATION).strip_prefix("HMAC ").filter(|signature| {
        signature.len() == 64 && signature.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    });
    let signature = signature.and_then(|signature| hex::decode(signature).ok()).ok_or(StatusCode::FORBIDDEN)?;
    let length = js_to_number(header(header::CONTENT_LENGTH));
    let is_length = length != 0.0 && length <= MAX_BODY as f64;
    if !is_length || body.len() > MAX_BODY || header(header::CONTENT_TYPE) != "application/json" {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut expected = Hmac::<Sha256>::new_from_slice(key.as_bytes()).map_err(|_| StatusCode::FORBIDDEN)?;
    expected.update(body);
    // This comparison takes the same time for every wrong signature.
    expected.verify_slice(&signature).map_err(|_| StatusCode::FORBIDDEN)
}

fn visitor(app: &App, init_data: &str, max_age: i64) -> Option<Visitor> {
    verify(init_data, app.tg.me()?.id, now_secs(), max_age, &app.config.wrapped.telegram_key)
}

/// `/cards/<sha256>.jpg`, so that nobody shares other pictures in the name of the bot.
fn is_card(path: &str) -> bool {
    let name = path.strip_prefix("/cards/").and_then(|name| name.strip_suffix(".jpg"));
    name.is_some_and(|name| name.len() == 64 && name.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
}

fn bad_request() -> Response {
    StatusCode::BAD_REQUEST.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server;
    use crate::testing::{test_app_with, TestApp, ERROR_SHOWN};
    use crate::wrapped::auth::tests::{key, launch};
    use crate::wrapped::Tips;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    const SHARE_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const CUTOFF: i64 = YEAR_START + 1;

    /// What the Wrapped server sends and reads. Its own tests (`wrapped/telegram`) use the same file.
    fn bridge() -> Value {
        serde_json::from_str(include_str!("../../fixtures/wrapped/bridge.json")).unwrap()
    }

    async fn wrapped_app() -> TestApp {
        let test = test_app_with(|config| {
            config.wrapped.share_key = Some(SHARE_KEY.into());
            config.wrapped.origin = Some("https://wrapped.invalid".into());
            config.wrapped.telegram_key = key();
        });
        test.app.tg.identify().await.unwrap();
        test
    }

    fn signature(body: &[u8]) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(SHARE_KEY.as_bytes()).unwrap();
        mac.update(body);
        format!("HMAC {}", hex::encode(mac.finalize().into_bytes()))
    }

    fn headers(body: &[u8]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, signature(body).parse().unwrap());
        headers.insert(header::CONTENT_LENGTH, body.len().into());
        headers.insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
        headers
    }

    fn init_data(age: i64) -> String {
        launch(json!({ "id": 42, "first_name": "A & <B>" }), now_secs() - age)
    }

    fn card(age: i64, show_name: Value) -> Value {
        let path = |digit: &str| format!("/cards/{}.jpg", digit.repeat(64));
        json!({ "initData": init_data(age), "photo": path("a"), "thumb": path("0"), "showName": show_name })
    }

    async fn share(test: &TestApp, body: &Value) -> (u16, String) {
        let body = body.to_string();
        read(prepare_card(test.app.clone(), headers(body.as_bytes()), body.into()).await).await
    }

    async fn read(response: Response) -> (u16, String) {
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 10_000).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    fn prepared(test: &TestApp, id: &str, expires_in: i64) {
        let result = json!({ "id": id, "expiration_date": now_secs() + expires_in });
        test.tg.answer("savePreparedInlineMessage", Ok(json!({ "ok": true, "result": result })));
    }

    #[test]
    fn only_the_wrapped_server_is_answered() {
        let test = test_app_with(|config| config.wrapped.share_key = Some(SHARE_KEY.into()));
        let body = b"{}";
        let check = |name: header::HeaderName, value: &str| {
            let mut headers = headers(body);
            headers.insert(name, value.parse().unwrap());
            authenticate(&test.app, &headers, body).map_err(|status| status.as_u16())
        };
        let valid = signature(body);
        assert_eq!(check(header::AUTHORIZATION, &valid), Ok(()));
        for wrong in ["", "HMAC ", &valid[5..], &valid.to_uppercase(), &format!("{valid}0"), &signature(b"{ }")] {
            assert_eq!(check(header::AUTHORIZATION, wrong), Err(403), "{wrong}");
        }
        assert_eq!(check(header::CONTENT_TYPE, "application/json; charset=utf-8"), Err(400));
        assert_eq!(check(header::CONTENT_LENGTH, "24000"), Ok(()));
        for wrong in ["", "0", "24001", "x"] {
            assert_eq!(check(header::CONTENT_LENGTH, wrong), Err(400), "{wrong}");
        }
        let long = |length: usize| {
            let body = vec![b' '; length];
            let mut headers = headers(&body);
            headers.insert(header::CONTENT_LENGTH, 1.into());
            authenticate(&test.app, &headers, &body).map_err(|status| status.as_u16())
        };
        assert_eq!((long(MAX_BODY), long(MAX_BODY + 1)), (Ok(()), Err(400)));
        let off = test_app_with(|_| ());
        assert_eq!(authenticate(&off.app, &headers(body), body), Err(StatusCode::FORBIDDEN));
    }

    #[tokio::test]
    async fn the_requests_of_the_server_are_understood() {
        let (test, bridge) = (wrapped_app().await, bridge());
        let (launch, at) = (&bridge["launch"], bridge["launch"]["at"].as_i64().unwrap());
        assert!(bridge["telegramKey"].as_str().unwrap().ends_with(&hex::encode(key())));
        for call in ["identity", "share"] {
            let text = |field: &str| bridge[call][field].as_str().unwrap().to_string();
            let request = Request::post(text("path"))
                .header(header::AUTHORIZATION, text("authorization"))
                .header(header::CONTENT_TYPE, bridge["contentType"].as_str().unwrap())
                .header(header::CONTENT_LENGTH, text("body").len())
                .body(Body::from(text("body")))
                .unwrap();
            let answer = server::router(test.app.clone()).oneshot(request).await.unwrap();
            // Only the launch is too old. An unknown path is 404, and a wrong signature 403.
            assert_eq!(read(answer).await, (400, String::new()), "{call}");
        }
        let body = |call: &str| bridge[call]["body"].as_str().unwrap();
        let identity: IdentityRequest = serde_json::from_str(body("identity")).unwrap();
        let card: CardRequest = serde_json::from_str(body("share")).unwrap();
        for init_data in [&identity.init_data, &card.init_data] {
            let visitor = verify(init_data, bridge["botId"].as_u64().unwrap(), at, IDENTITY_AGE, &key()).unwrap();
            assert_eq!((json!(visitor.id), json!(visitor.name)), (launch["id"].clone(), launch["name"].clone()));
        }
        assert_eq!((identity.cutoff, card.show_name), (at, json!(true)));
        assert!(is_card(&card.photo) && is_card(&card.thumb) && card.photo != card.thumb);
    }

    #[tokio::test]
    async fn an_identity_needs_a_fresh_launch_and_a_moment_of_the_year() {
        let test = wrapped_app().await;
        let body = |age, cutoff| json!({ "initData": init_data(age), "cutoff": cutoff }).to_string();
        let request = |age, cutoff| identity_request(&test.app, body(age, cutoff).as_bytes());
        for cutoff in [YEAR_START + 1, CUTOFF, YEAR_END] {
            assert_eq!(request(0, json!(cutoff)), Some((42, cutoff)));
        }
        for cutoff in [json!(YEAR_START), json!(YEAR_END + 1), json!("1"), json!(1.5)] {
            assert_eq!(request(0, cutoff.clone()), None, "{cutoff}");
        }
        assert_eq!(request(310, json!(CUTOFF)), None);

        let ask = |body: String| identity(test.app.clone(), headers(body.as_bytes()), body.into());
        assert_eq!(read(ask(body(310, json!(CUTOFF))).await).await, (400, String::new()));
        let known = identity_answer(services::wrapped_identity(&test.app, 42, CUTOFF));
        assert_eq!(read(ask(body(0, json!(CUTOFF))).await).await, read(known).await);
        assert_eq!(read(identity(test.app.clone(), HeaderMap::new(), Bytes::new()).await).await.0, 403);
        test.sql("games.sqlite", "DROP TABLE player_mappings");
        assert_eq!(read(ask(body(0, json!(CUTOFF))).await).await, (400, String::new()));
    }

    #[tokio::test]
    async fn an_identity_has_the_fields_that_the_server_reads() {
        let identity = Identity {
            wallet: "w".into(),
            tips: Tips { sent: 1, received: 2 },
            tokens: [("mint".to_string(), ("TIMBA".to_string(), 6))].into(),
        };
        let answer = read(identity_answer(Ok(Some(identity)))).await;
        assert_eq!((answer.0, answer.1.as_str()), (200, bridge()["identity"]["answer"].as_str().unwrap()));
        assert_eq!(read(identity_answer(Ok(None))).await, (200, r#"{"identity":null}"#.into()));
    }

    #[tokio::test]
    async fn a_card_is_prepared_for_every_chat_but_bots() {
        let test = wrapped_app().await;
        prepared(&test, "prepared-1", 60);
        let answer = share(&test, &card(1_490, json!(true))).await;
        assert_eq!((answer.0, answer.1.as_str()), (200, bridge()["share"]["answer"].as_str().unwrap()));
        let mut call = test.tg.calls("savePreparedInlineMessage").remove(0);
        let id = call["result"]["id"].take();
        assert_eq!(id.as_str().unwrap().len(), 32);
        let open = json!({ "text": "Get your Wrapped", "url": "https://t.me/timba_bot/wrapped?startapp=wrapped_2026" });
        let expected = json!({
            "user_id": 42,
            "result": {
                "type": "photo",
                "id": null,
                "photo_url": format!("https://wrapped.invalid/cards/{}.jpg", "a".repeat(64)),
                "thumbnail_url": format!("https://wrapped.invalid/cards/{}.jpg", "0".repeat(64)),
                "parse_mode": "HTML",
                "caption": "<b>A &amp; &lt;B&gt; · Timba Wrapped 2026</b>\n\n<i>Think you can beat me?</i>",
                "reply_markup": { "inline_keyboard": [[open]] },
            },
            "allow_user_chats": true,
            "allow_bot_chats": false,
            "allow_group_chats": true,
            "allow_channel_chats": true,
        });
        assert_eq!(call, expected);
        for hidden in [json!(false), json!("true"), Value::Null] {
            prepared(&test, "prepared-2", 60);
            assert_eq!(share(&test, &card(0, hidden)).await.0, 200);
            let call = test.tg.calls("savePreparedInlineMessage").pop().unwrap();
            assert_eq!(call["result"]["caption"], "<b>My Timba Wrapped 2026</b>\n\n<i>Think you can beat me?</i>");
        }
        prepared(&test, "prepared-3", 60);
        let mut named = card(0, json!(true));
        named["initData"] = launch(json!({ "id": 42, "first_name": "ERROR" }), now_secs()).into();
        assert_eq!(share(&test, &named).await.0, 200);
        let call = test.tg.calls("savePreparedInlineMessage").pop().unwrap();
        let caption = call["result"]["caption"].as_str().unwrap();
        assert!(caption.starts_with(&format!("<b>{ERROR_SHOWN} · Timba Wrapped 2026</b>")), "{caption}");
    }

    #[tokio::test]
    async fn other_pictures_and_old_launches_are_refused() {
        let test = wrapped_app().await;
        let refused = (400, String::new());
        assert_eq!(share(&test, &card(1_510, json!(true))).await, refused);
        let (hash, valid) = ("a".repeat(64), card(0, json!(true)));
        for path in [
            format!("/cards/{hash}.png"),
            format!("/other/{hash}.jpg"),
            format!("/cards/{}.jpg", "A".repeat(64)),
            format!("/cards/{hash}a.jpg"),
            format!("/cards/{hash}.jpg\n"),
        ] {
            for key in ["photo", "thumb"] {
                let mut card = valid.clone();
                card[key] = json!(path);
                assert_eq!(share(&test, &card).await, refused, "{key} {path}");
            }
        }
        assert_eq!(share(&test, &json!([])).await, refused);
        assert!(test.tg.calls("savePreparedInlineMessage").is_empty());
    }

    #[tokio::test]
    async fn a_card_that_telegram_did_not_keep_is_an_error() {
        let test = wrapped_app().await;
        let refused = (400, String::new());
        prepared(&test, "", 60);
        assert_eq!(share(&test, &card(0, json!(true))).await, refused);
        prepared(&test, "late", 0);
        assert_eq!(share(&test, &card(0, json!(true))).await, refused);
        test.tg.refuse("savePreparedInlineMessage", 400, "Bad Request");
        assert_eq!(share(&test, &card(0, json!(true))).await, refused);
    }

    #[tokio::test]
    async fn without_an_origin_there_are_no_cards() {
        let test = test_app_with(|config| config.wrapped.share_key = Some(SHARE_KEY.into()));
        assert_eq!(share(&test, &json!({})).await, (403, String::new()));
        let test = wrapped_app().await;
        let response = prepare_card(test.app.clone(), HeaderMap::new(), Bytes::new()).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}
