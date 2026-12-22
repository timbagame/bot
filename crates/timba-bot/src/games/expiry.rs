//! Regular looks at all games: news that the bot missed, games whose time is over, and old rows
//! of the database.

use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use futures::{stream, StreamExt};
use timba_protocol::contracts::GameAccount;
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::{warn, Shutdown};

use super::{parse_address, progress, settle, unclear};
use crate::app::App;
use crate::store::games::GameStatus;
use crate::store::readable;

/// Finished games stay in the database for this many days.
pub const KEPT_DAYS: u32 = 30;

const GAMES_AT_ONCE: usize = 4;
/// The keys of a look at all games, and of the ends that it found.
const SWEEP: &str = "all games";
const ENDS: &str = "ends of games";

/// Looks at every open game: shows what nobody showed yet, and gives the stakes back where the
/// time is over and the oracle picks no winner. No payment starts once the bot stops.
pub async fn expire(app: Arc<App>, stop: Shutdown) -> anyhow::Result<()> {
    let turn = app.games.order.enqueue(SWEEP);
    if !turn.is_first() {
        return Ok(());
    }
    // Unreadable rows are logged: an operator has to look at them.
    let rows = readable(app.stores.games.games_expiring_before(i64::MAX, u32::MAX, &[])?);
    let games: Vec<Address> = rows.iter().filter_map(|row| parse_address(&row.game_address)).collect();
    let accounts = app.games.program.games(&games).await?;
    let (buffer, now) = (buffer_seconds(&app).await, app.wallet.chain_time().await);
    let (mut due, mut ended) = (Vec::new(), Vec::new());
    for (game, account) in games.into_iter().zip(accounts) {
        match account {
            Ok(Some(account))
                if !settle::is_over(&account, buffer, now)
                    && !progress::is_news(&app, &game.to_base58(), &account)? => {}
            Ok(Some(_)) => due.push(game),
            Ok(None) => ended.push(game),
            Err(error) => warn!("Game {game} is not readable now: {error}"),
        }
    }
    // A chat that does not answer can take minutes. No refund waits for it, now or in the next look.
    drop(app.tasks.spawn(ENDS, show_ends(app.clone(), ended, stop.clone())));
    for_each(due, &stop, |game| look_and_settle(&app, game, &stop)).await;
    Ok(())
}

/// Works on some games at the same time. Starts with no more games once the bot stops.
async fn for_each<T, F: Future<Output = ()>>(games: Vec<T>, stop: &Shutdown, work: impl Fn(T) -> F) {
    let work = async |game: T| {
        if !stop.is_triggered() {
            work(game).await;
        }
    };
    stream::iter(games).for_each_concurrent(GAMES_AT_ONCE, work).await;
}

/// Shows the ends that nobody showed yet, unless the last round still does.
async fn show_ends(app: Arc<App>, games: Vec<Address>, stop: Shutdown) {
    let turn = app.games.order.enqueue(ENDS);
    if turn.is_first() {
        for_each(games, &stop, |game| look_and_settle(&app, game, &stop)).await;
    }
}

async fn look_and_settle(app: &Arc<App>, game: Address, stop: &Shutdown) {
    let game = &game;
    let _turn = progress::turn(app, game).await;
    let work = async {
        let Some(account) = progress::look(app, game).await? else { return Ok(()) };
        let is_over = settle::is_over(&account, buffer_seconds(app).await, app.wallet.chain_time().await);
        if is_over && unclear::is_past_start(app).await? {
            settle::give_back(app, game, &account, stop).await?;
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
pub(super) async fn settle_forgotten(app: &Arc<App>, stop: &Shutdown) -> anyhow::Result<(usize, usize)> {
    let (buffer, now) = (buffer_seconds(app).await, app.wallet.chain_time().await);
    let mut forgotten: Vec<(Address, GameAccount)> = Vec::new();
    for (game, account) in app.games.program.all_games().await? {
        let row = app.stores.games.game(&game.to_base58())?;
        let is_open = row.is_some_and(|row| row.status == GameStatus::Active);
        if !is_open && settle::is_over(&account, buffer, now) && settle::is_ours(app, &account) {
            forgotten.push((game, account));
        }
    }
    let (found, closed) = (forgotten.len(), AtomicUsize::new(0));
    let settle = async |(game, account): (Address, GameAccount)| {
        let _turn = progress::turn(app, &game).await;
        match settle::give_back(app, &game, &account, stop).await {
            Ok(is_closed) => drop(closed.fetch_add(is_closed.into(), Ordering::Relaxed)),
            Err(error) => warn!("Game {game} is not settled: {error:#}"),
        }
    };
    for_each(forgotten, stop, settle).await;
    Ok((closed.into_inner(), found))
}

/// Deletes finished games older than [`KEPT_DAYS`], after a last look at the chain.
pub async fn clean_up(app: Arc<App>, stop: Shutdown) -> anyhow::Result<()> {
    if let Err(error) = settle_forgotten(&app, &stop).await {
        warn!("The forgotten games are not settled: {error:#}");
    }
    app.stores.games.clean_up(now_ms())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;
    use timba_protocol::contracts::GameType;
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{table, Table, BUFFER, ONE, SOL};
    use super::*;

    async fn sweep(table: &Table) -> Vec<String> {
        expire(table.test.app.clone(), Shutdown::new()).await.unwrap();
        table.idle().await;
        table.shown()
    }

    fn reads(table: &Table, game: &Address) -> usize {
        let calls = table.test.chain.rpc.calls_for("getAccountInfo");
        calls.iter().filter(|(_, params)| params[0] == json!(game.to_base58())).count()
    }

    #[tokio::test(start_paused = true)]
    async fn a_sweep_works_only_on_games_with_news() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let quiet = table.play(table.wish(GameType::Coinflip)).await;
        let busy = table.play(table.wish(GameType::Coinflip)).await;
        let over = table.play(table.wish(GameType::Coinflip)).await;
        table.join_outside(&busy, &table.stranger("bob"));
        for name in ["bob", "eve"] {
            table.join_outside(&over, &table.stranger(name));
        }
        table.chain().settle(&over).unwrap();
        table.shown();
        let before = reads(&table, &quiet);
        let mut shown = sweep(&table).await;
        shown.sort();
        assert_eq!(shown.len(), 2, "{shown:?}");
        assert!(shown[0].contains(" won 14.7 of ") || shown[1].contains(" won 14.7 of "), "{shown:?}");
        assert!(shown.contains(&"stranger joined [7 stranger]/3 for 10".into()), "{shown:?}");
        assert_eq!(reads(&table, &quiet), before);
        assert!(sweep(&table).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn only_one_sweep_runs_at_a_time() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.join_outside(&game, &table.stranger("bob"));
        table.shown();
        let running = app.games.order.enqueue(SWEEP);
        assert!(sweep(&table).await.is_empty());
        drop(running);
        assert_eq!(sweep(&table).await.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn refunds_wait_for_payments_from_before_the_start() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        table.play(table.wish(GameType::Coinflip)).await;
        table.shown();
        let before = table.payments().len();
        table.wait(Duration::from_secs(600)).await;
        // This is the first look after a start.
        assert!(sweep(&table).await.is_empty());
        table.wait(Duration::from_secs(60)).await;
        assert!(sweep(&table).await.is_empty());
        assert_eq!(table.payments().len(), before);
        table.wait(Duration::from_secs(1)).await;
        assert_eq!(sweep(&table).await, ["7 left []/3 for 0", "cancelled []/3 for 0"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_nobody_can_read_waits() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.shown();
        // An account of another program, and then no answer at all.
        let account = table.chain().ledger.accounts.get(&game).cloned().unwrap();
        table.chain().ledger.accounts.get_mut(&game).unwrap().data = vec![1; 9];
        assert!(sweep(&table).await.is_empty());
        table.chain().ledger.accounts.insert(game, account);
        table.wait(Duration::from_secs(600 + BUFFER)).await;
        let key = game.to_base58();
        table.test.chain.rpc.on(move |_, method, params| {
            let is_game = method == "getAccountInfo" && params[0] == json!(key);
            is_game.then(|| Err(RpcError::http(500, "", None)))
        });
        assert!(sweep(&table).await.is_empty());
        table.test.chain.rpc.on(|_, _, _| Some(Err(RpcError::http(500, "", None))));
        assert!(expire(app.clone(), Shutdown::new()).await.is_err());
        assert_eq!(buffer_seconds(app).await, BUFFER, "the last known rules");
    }

    #[tokio::test(start_paused = true)]
    async fn forgotten_games_are_settled_before_the_clean_up() {
        let table = table();
        let app = &table.test.app;
        let creator = table.user(7, SOL, 90 * ONE);
        let [taken, unknown, open] = {
            let mut games = [Address([0; 32]); 3];
            for game in &mut games {
                *game = table.play(table.wish(GameType::Coinflip)).await;
            }
            games
        };
        let strange = table.create_outside(&table.stranger("bob"), &table.wish(GameType::Coinflip));
        table.shown();
        let games = &app.stores.games;
        games.complete_game(&taken.to_base58(), "x", now_ms(), None).unwrap();
        games.set_game_chain_timing(&unknown.to_base58(), 1, 2).unwrap();
        games.complete_game(&unknown.to_base58(), "x", now_ms(), None).unwrap();
        clean_up(app.clone(), Shutdown::new()).await.unwrap();
        assert_eq!(games.game(&unknown.to_base58()).unwrap(), None, "the row is old");
        assert!(table.chain().game(&unknown).is_some(), "its time is not over");

        unclear::is_past_start(app).await.unwrap();
        table.wait(Duration::from_secs(600 + BUFFER)).await;
        // The third game has an open row, so the sweep settles it. The fourth is not ours.
        assert_eq!(settle_forgotten(app, &Shutdown::new()).await.unwrap(), (2, 2));
        let left = [taken, unknown, open, strange].map(|game| table.chain().game(&game).is_some());
        assert_eq!(left, [false, false, true, true]);
        assert_eq!(table.sol(&creator) / (SOL / 100), 99);
        assert!(table.shown().is_empty(), "nobody waits for news of these games");
        assert_eq!(settle_forgotten(app, &Shutdown::new()).await.unwrap(), (0, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn a_clean_up_works_without_the_chain() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        app.stores.games.set_game_chain_timing(&game.to_base58(), 1, 2).unwrap();
        app.stores.games.complete_game(&game.to_base58(), "x", now_ms(), None).unwrap();
        table.wait(Duration::from_secs(600 + BUFFER)).await;
        // Without SOL and without a swap, the game stays on the chain.
        app.wallet.forget(&app.wallet.address(7).unwrap());
        table.user(7, 0, 85 * ONE);
        table.swaps(Err("no route"));
        assert_eq!(settle_forgotten(app, &Shutdown::new()).await.unwrap(), (0, 1));
        table.test.chain.rpc.on(|_, _, _| Some(Err(RpcError::http(500, "", None))));
        clean_up(app.clone(), Shutdown::new()).await.unwrap();
        assert_eq!(app.stores.games.game(&game.to_base58()).unwrap(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn without_the_rules_the_oracle_gets_the_longest_time() {
        let table = table();
        let app = &table.test.app;
        table.test.chain.rpc.on(|_, _, _| Some(Err(RpcError::http(500, "", None))));
        let longest = app.games.program.buffer_seconds();
        assert!(longest > BUFFER);
        assert_eq!(buffer_seconds(app).await, longest);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_with_an_unknown_token_does_not_stop_the_others() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let strange = table.play(table.wish(GameType::Coinflip)).await;
        let usual = table.play(table.wish(GameType::Coinflip)).await;
        for game in [strange, usual] {
            app.stores.games.complete_game(&game.to_base58(), "x", now_ms(), None).unwrap();
        }
        let account = GameAccount { token_mint: Address([8; 32]), ..table.chain().game(&strange).unwrap() };
        table.chain().ledger.accounts.get_mut(&strange).unwrap().data = account.encode();
        table.wait(Duration::from_secs(600 + BUFFER)).await;
        assert_eq!(settle_forgotten(app, &Shutdown::new()).await.unwrap(), (1, 2));
        assert_eq!([strange, usual].map(|game| table.chain().game(&game).is_some()), [true, false]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_ends_the_look_at_forgotten_games() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        for _ in 0..6 {
            let game = table.play(table.wish(GameType::Coinflip)).await;
            app.stores.games.complete_game(&game.to_base58(), "x", now_ms(), None).unwrap();
        }
        unclear::is_past_start(app).await.unwrap();
        table.wait(Duration::from_secs(600 + BUFFER)).await;
        let (before, stop) = (table.payments().len(), Shutdown::new());
        let trigger = stop.clone();
        table.test.chain.rpc.on(move |_, method, _| {
            if method == "sendTransaction" {
                trigger.trigger();
            }
            None
        });
        assert_eq!(settle_forgotten(app, &stop).await.unwrap(), (0, 6));
        assert!((1..=GAMES_AT_ONCE).contains(&(table.payments().len() - before)));
    }
}
