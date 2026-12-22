//! Following the program on Solana.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::PROGRAM_ID;
use timba_protocol::events::ProgramEvent;
use timba_protocol::Address;
use timba_runtime::solana::ws::{subscribe_logs, websocket_url, LogsNotification};
use timba_runtime::{info, warn, Shutdown};

use super::view::{adopt, open_view};
use super::{expiry, history, progress, GameEvent};
use crate::app::App;

const RECONNECT: Duration = Duration::from_secs(5);
/// An event can be faster than the account of the new game.
const ACCOUNT_WAITS: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(1), Duration::from_secs(2)];

/// Follows the program until the shutdown. After each connection it looks at all open games, so
/// that nothing is lost while nobody listened.
pub async fn follow(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    // Only the listening stops here: the work on events runs in tasks.
    let listen = async {
        loop {
            let Err(error) = listen(&app, &shutdown).await;
            warn!("⚠️ The events of the program stopped: {error}");
            tokio::time::sleep(RECONNECT).await;
        }
    };
    tokio::select! {
        () = shutdown.wait() => {}
        () = listen => {}
    }
    Ok(())
}

async fn listen(app: &Arc<App>, stop: &Shutdown) -> Result<Infallible, String> {
    let rpc = app.wallet.rpc();
    let mut changes = rpc.subscribe_endpoint_changes();
    let own = app.config.solana_websocket.clone();
    let url = own.clone().map_or_else(|| websocket_url(rpc.active_endpoint()), Ok)?;
    let mut events = subscribe_logs(&url, &PROGRAM_ID).await?;
    info!("Listening to the events of {PROGRAM_ID}");
    let (bot, stop) = (app.clone(), stop.clone());
    app.tasks.spawn("catch up with the games", async move {
        if let Err(error) = expiry::expire(bot, stop).await {
            warn!("The open games are not up to date: {error:#}");
        }
    });
    loop {
        tokio::select! {
            notification = events.next() => note(app, notification?),
            _ = changes.recv(), if own.is_none() => return Err("the bot uses another RPC now".into()),
        }
    }
}

/// Handles the events of a transaction. The events of one game keep their order.
fn note(app: &Arc<App>, notification: LogsNotification) {
    if notification.err.is_some() {
        return;
    }
    for event in history::events(&notification.logs) {
        let Some(game) = event.game_key().copied() else { continue };
        let (turn, bot, signature) = (app.games.line(&game), app.clone(), notification.signature.clone());
        app.tasks.spawn("program event", async move {
            turn.ready().await;
            let result = match &event {
                ProgramEvent::GameCreated(_) => announce(&bot, &game).await,
                event => progress::note(&bot, &game, event, &signature).await,
            };
            if let Err(error) = result {
                warn!("The event of game {game} in {signature} waits for the next look: {error:#}");
            }
        });
    }
}

/// Shows a new public game of another app in the chats that follow all public games.
async fn announce(app: &Arc<App>, game: &Address) -> anyhow::Result<()> {
    let (address, games) = (game.to_base58(), &app.stores.games);
    app.games.public.changed();
    // The creation of an own game announces it.
    let is_known = games.game_exists(&address)? || games.creation(&address)?.is_some();
    if is_known || app.stores.chats.public_feed_chats()?.is_empty() {
        return Ok(());
    }
    for wait in ACCOUNT_WAITS {
        tokio::time::sleep(wait).await;
        let Some(account) = app.games.program.game(game).await? else { continue };
        if account.is_private {
            return Ok(());
        }
        let Some(row) = adopt(app, game, &account).await? else { return Ok(()) };
        let view = open_view(app, game, &account, Some(&row)).await?;
        return progress::show(app, GameEvent::Announced { game: view }).await;
    }
    anyhow::bail!("the RPC does not have the new game")
}

#[cfg(test)]
mod tests {
    use futures::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use timba_protocol::contracts::{ata, ContractVersion, GameType};
    use timba_runtime::solana::rpc::RpcError;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::tungstenite::Message;

    use super::super::testing::{table, table_with, Table, ONE, SOL, TIMBA};
    use super::super::{public_games, NewGame};
    use super::*;
    use crate::config::Config;
    use crate::telegram::Telegram;
    use crate::testing::{test_config, FakeTelegram};
    use crate::wallet::testing::{FakeChain, OTHER_RPC};
    use crate::wallet::Payment;

    /// Lets chat -200 follow all public games.
    fn feed(table: &Table) {
        let chats = &table.test.app.stores.chats;
        chats.update_game_settings(-200, 1, |settings| settings.global_public_game_feed = Some(true)).unwrap();
    }

    async fn hears(table: &Table, notification: LogsNotification) -> Vec<String> {
        note(&table.test.app, notification);
        table.idle().await;
        table.shown()
    }

    /// The transaction in which a game came to the chain.
    fn creation(table: &Table, game: &Address) -> LogsNotification {
        let find = |events: &[ProgramEvent]| {
            events.iter().any(|event| matches!(event, ProgramEvent::GameCreated(_)) && event.game_key() == Some(game))
        };
        let signatures: Vec<String> = table.chain().ledger.transactions.keys().cloned().collect();
        let mut notifications = signatures.iter().map(|signature| table.logs(signature));
        notifications.find(|notification| find(&history::events(&notification.logs))).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn the_events_of_a_game_reach_its_chat_in_order() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.shown();
        let joins = ["bob", "eve"].map(|name| table.logs(&table.join_outside(&game, &table.stranger(name))));
        let (_, signature) = table.chain().settle(&game).unwrap();
        for notification in &joins {
            note(&table.test.app, notification.clone());
        }
        let failed = LogsNotification { err: Some(json!("AccountInUse")), ..table.logs(&signature) };
        assert!(hears(&table, failed).await.is_empty(), "a failed transaction changed nothing");
        let shown = hears(&table, table.logs(&signature)).await;
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert!(shown[0].contains(" won 14.7 of "), "{shown:?}");
        assert!(hears(&table, joins[0].clone()).await.is_empty(), "the game is over");
    }

    #[tokio::test(start_paused = true)]
    async fn public_games_of_other_apps_reach_the_chats_that_follow_them() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let bob = table.stranger("bob");
        let open = table.create_outside(&bob, &table.wish(GameType::Coinflip));
        assert!(hears(&table, creation(&table, &open)).await.is_empty(), "no chat follows them");
        assert_eq!(table.test.app.stores.games.game(&open.to_base58()).unwrap(), None);

        feed(&table);
        let own = table.play(table.wish(GameType::Coinflip)).await;
        table.shown();
        assert!(hears(&table, creation(&table, &own)).await.is_empty(), "its creation showed it");
        let private = NewGame { is_private: true, ..table.wish(GameType::Coinflip) };
        let private = table.create_outside(&bob, &private);
        assert!(hears(&table, creation(&table, &private)).await.is_empty());

        // The RPC knows the account only at the second look.
        table.test.chain.rpc.push("getAccountInfo", Ok(json!({ "context": { "slot": 1 }, "value": null })));
        assert_eq!(hears(&table, creation(&table, &open)).await, ["announced []/3 for 0"]);
        assert!(hears(&table, creation(&table, &open)).await.is_empty());

        let listed = async || public_games(&table.test.app).await.unwrap().len();
        let before = listed().await;
        let new = table.create_outside(&bob, &table.wish(GameType::Coinflip));
        assert_eq!(hears(&table, creation(&table, &new)).await.len(), 1);
        assert_eq!(listed().await, before + 1, "the list of public games has it at once");

        let gone = table.create_outside(&bob, &table.wish(GameType::Coinflip));
        table.chain().ledger.accounts.remove(&gone);
        let started = tokio::time::Instant::now();
        assert!(hears(&table, creation(&table, &gone)).await.is_empty());
        assert_eq!(started.elapsed().as_secs(), 4);
        let late = table.create_outside(&bob, &table.wish(GameType::Coinflip));
        table.wait(Duration::from_secs(600)).await;
        assert!(hears(&table, creation(&table, &late)).await.is_empty(), "nobody can join any more");
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_without_a_game_changes_no_chat() {
        let table = table_with(ContractVersion::V0_2_0, |_| ());
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        for name in ["bob", "eve"] {
            table.join_outside(&game, &table.stranger(name));
        }
        table.chain().settle(&game).unwrap();
        let operator = app.wallet.oracle_operator().unwrap();
        let seat = ata(&operator.address(), &TIMBA);
        let withdrawal = app.games.program.withdraw_fee(&TIMBA, &operator.address(), &seat);
        let signature = app.wallet.pay(&Payment::new("fee", &operator, vec![withdrawal])).await.unwrap();
        let notification = table.logs(&signature);
        assert_eq!(history::events(&notification.logs).len(), 1);
        table.shown();
        assert!(hears(&table, notification).await.is_empty());
    }

    /// A node that takes one listener after the other. It sends them what comes through the
    /// channel, and hangs up at `null`.
    async fn node() -> (String, mpsc::UnboundedSender<Value>, mpsc::UnboundedReceiver<Value>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (say, mut said) = mpsc::unbounded_channel::<Value>();
        let (asked, requests) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                let request = socket.next().await.unwrap().unwrap();
                asked.send(serde_json::from_str(request.to_text().unwrap()).unwrap()).unwrap();
                socket
                    .send(Message::text(json!({ "jsonrpc": "2.0", "id": 1, "result": 9 }).to_string()))
                    .await
                    .unwrap();
                while let Some(value) = said.recv().await.filter(|value| !value.is_null()) {
                    socket.send(Message::text(value.to_string())).await.unwrap();
                }
                let _ = socket.close(None).await;
            }
        });
        (format!("127.0.0.1:{}", address.port()), say, requests)
    }

    // The next tests use real sockets, so their clock runs.

    #[tokio::test]
    async fn a_listener_catches_up_and_then_follows() {
        let (address, say, mut requests) = node().await;
        let table = table_with(ContractVersion::V0_2_0, |config| {
            config.solana_websocket = Some(format!("ws://{address}"));
        });
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.join_outside(&game, &table.stranger("bob"));
        table.shown();
        let next = async || {
            for _ in 0..4_000 {
                if table.answers(|answers| !answers.events.is_empty()) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            table.shown()
        };
        let talk = async {
            let request = requests.recv().await.unwrap();
            assert_eq!(request["params"][0], json!({ "mentions": [PROGRAM_ID.to_base58()] }));
            assert_eq!(next().await, ["stranger joined [7 stranger]/3 for 10"], "nobody listened before");
            let LogsNotification { slot, signature, logs, .. } =
                table.logs(&table.join_outside(&game, &table.stranger("eve")));
            let value = json!({ "signature": signature, "err": null, "logs": logs });
            say.send(json!({
                "jsonrpc": "2.0", "method": "logsNotification",
                "params": { "subscription": 9, "result": { "context": { "slot": slot }, "value": value } },
            }))
            .unwrap();
            assert_eq!(next().await, ["stranger joined [7 stranger stranger]/3 for 15"]);
            say.send(Value::Null).unwrap();
        };
        let stop = Shutdown::new();
        let (Err(error), ()) = tokio::join!(listen(&table.test.app, &stop), talk);
        assert!(error.starts_with("WebSocket"), "{error}");
        table.idle().await;
    }

    #[tokio::test]
    async fn a_listener_follows_the_rpc_of_the_bot() {
        let (address, _say, mut requests) = node().await;
        let dir = tempfile::tempdir().unwrap();
        let config = Config { solana_websocket: None, ..test_config(dir.path().into()) };
        let chain = FakeChain::default();
        let own = format!("http://{address}");
        let wallet = chain.wallet_on(&[&own, OTHER_RPC]);
        let tg = Telegram::new(Arc::new(FakeTelegram::default()));
        let app = Arc::new(App::with_transports(config, tg, chain.http.clone(), wallet).unwrap());
        // The look at the open games fails, and the listener goes on.
        rusqlite::Connection::open(dir.path().join("games.sqlite")).unwrap().execute("DROP TABLE games", []).unwrap();
        let change = async {
            requests.recv().await.unwrap();
            chain.rpc.on(move |endpoint, _, _| (endpoint == own).then(|| Err(RpcError::http(503, "", None))));
            app.wallet.rpc().get_slot().await.unwrap();
        };
        let stop = Shutdown::new();
        let (Err(error), ()) = tokio::join!(listen(&app, &stop), change);
        assert_eq!(error, "the bot uses another RPC now");
        assert!(app.tasks.wait_idle(Duration::from_secs(60)).await);
    }

    #[tokio::test(start_paused = true)]
    async fn the_bot_connects_again_until_the_shutdown() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let table = table_with(ContractVersion::V0_2_0, |config| {
            config.solana_websocket = Some(format!("ws://{address}"));
        });
        let shutdown = Shutdown::new();
        let node = async {
            drop(listener.accept().await.unwrap());
            let started = tokio::time::Instant::now();
            drop(listener.accept().await.unwrap());
            assert!(started.elapsed() >= RECONNECT, "{:?}", started.elapsed());
        };
        let followed = follow(table.test.app.clone(), shutdown.clone());
        tokio::pin!(followed);
        tokio::select! {
            _ = &mut followed => panic!("nobody stopped it"),
            () = node => {}
        }
        shutdown.trigger();
        followed.await.unwrap();
    }
}
