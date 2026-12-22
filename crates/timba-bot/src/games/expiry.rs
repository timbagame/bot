//! Regular looks at all games: news that the bot missed, games whose time is over, and old rows
//! of the database.

use std::sync::Arc;

use futures::future::join_all;
use timba_protocol::contracts::GameAccount;
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use super::{parse_address, progress, settle, unclear};
use crate::app::App;
use crate::store::games::GameStatus;
use crate::store::readable;

/// Finished games stay in the database for this many days.
pub const KEPT_DAYS: u32 = 30;

const GAMES_AT_ONCE: usize = 4;
/// The key of a look at all games.
const SWEEP: &str = "all games";

/// Looks at every open game: shows what nobody showed yet, and gives the stakes back where the
/// time is over and the oracle picks no winner.
pub async fn expire(app: Arc<App>) -> anyhow::Result<()> {
    let turn = app.games.order.enqueue(vec![SWEEP.into()]);
    if !turn.is_first() {
        return Ok(());
    }
    // Unreadable rows are logged: an operator has to look at them.
    let rows = readable(app.stores.games.games_expiring_before(i64::MAX, u32::MAX, &[])?);
    let games: Vec<Address> = rows.iter().filter_map(|row| parse_address(&row.game_address)).collect();
    let accounts = app.games.program.games(&games).await?;
    let (buffer, now) = (buffer_seconds(&app).await, app.wallet.chain_time().await);
    let mut due = Vec::new();
    for (game, account) in games.into_iter().zip(accounts) {
        match account {
            Ok(Some(account))
                if !settle::is_over(&account, buffer, now)
                    && !progress::is_news(&app, &game.to_base58(), &account)? => {}
            Ok(_) => due.push(game),
            Err(error) => warn!("Game {game} is not readable now: {error}"),
        }
    }
    for games in due.chunks(GAMES_AT_ONCE) {
        join_all(games.iter().map(|game| look_and_settle(&app, game))).await;
    }
    Ok(())
}

async fn look_and_settle(app: &Arc<App>, game: &Address) {
    let _turn = progress::turn(app, game).await;
    let work = async {
        let Some(account) = progress::look(app, game).await? else { return Ok(()) };
        let is_over = settle::is_over(&account, buffer_seconds(app).await, app.wallet.chain_time().await);
        if is_over && unclear::is_past_start(app).await? {
            settle::give_back(app, game, &account).await?;
        }
        anyhow::Ok(())
    };
    if let Err(error) = work.await {
        warn!("Game {game} waits for the next look: {error:#}");
    }
}

/// How long only the oracle can finish a game after its end. Without an answer, the bot takes
/// the longest time.
async fn buffer_seconds(app: &App) -> u64 {
    if let Err(error) = app.games.program.rules().await {
        warn!("The rules of the oracle are not readable: {error}");
    }
    app.games.program.buffer_seconds()
}

/// Settles games that are still on the chain, although the database does not have them any more
/// or takes them for finished. Returns how many it closed, and how many there were.
pub(super) async fn settle_forgotten(app: &Arc<App>) -> anyhow::Result<(usize, usize)> {
    let (buffer, now) = (buffer_seconds(app).await, app.wallet.chain_time().await);
    let mut forgotten: Vec<(Address, GameAccount)> = Vec::new();
    for (game, account) in app.games.program.all_games().await? {
        let row = app.stores.games.game(&game.to_base58())?;
        let is_open = row.is_some_and(|row| row.status == GameStatus::Active);
        if !is_open && settle::is_over(&account, buffer, now) && settle::is_ours(app, &account) {
            forgotten.push((game, account));
        }
    }
    let settle = |(game, account): &(Address, GameAccount)| {
        let (game, account) = (*game, account.clone());
        async move {
            let _turn = progress::turn(app, &game).await;
            settle::give_back(app, &game, &account).await.unwrap_or_else(|error| {
                warn!("Game {game} is not settled: {error:#}");
                false
            })
        }
    };
    let mut closed = 0;
    for games in forgotten.chunks(GAMES_AT_ONCE) {
        closed += join_all(games.iter().map(settle)).await.into_iter().filter(|is_closed| *is_closed).count();
    }
    Ok((closed, forgotten.len()))
}

/// Deletes finished games older than [`KEPT_DAYS`], after a last look at the chain.
pub async fn clean_up(app: Arc<App>) -> anyhow::Result<()> {
    if let Err(error) = settle_forgotten(&app).await {
        warn!("The forgotten games are not settled: {error:#}");
    }
    app.stores.games.clean_up(now_ms())?;
    Ok(())
}
