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
            let Err(error) = listen(&app).await;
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

async fn listen(app: &Arc<App>) -> Result<Infallible, String> {
    let rpc = app.wallet.rpc();
    let mut changes = rpc.subscribe_endpoint_changes();
    let own = app.config.solana_websocket.clone();
    let url = own.clone().map_or_else(|| websocket_url(rpc.active_endpoint()), Ok)?;
    let mut events = subscribe_logs(&url, &PROGRAM_ID).await?;
    info!("Listening to the events of {PROGRAM_ID}");
    let bot = app.clone();
    app.tasks.spawn("catch up with the games", async move {
        if let Err(error) = expiry::expire(bot).await {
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
    app.games.public.remove(&());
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
