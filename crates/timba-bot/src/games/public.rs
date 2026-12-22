//! The list of the public games of all apps.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use timba_runtime::solana::rpc::RpcError;
use timba_runtime::warn;
use tokio::sync::Mutex;
use tokio::time::Instant;

use super::view::{expires_at, open_view};
use super::GameView;
use crate::app::App;

const LIFE: Duration = Duration::from_secs(8);

type Games = Arc<Vec<GameView>>;

struct Scan {
    /// The version from before the scan.
    version: u64,
    done: Instant,
    result: Result<Games, RpcError>,
}

/// The last scan of the program. It reads all games, so everybody who asks at the same time gets
/// the same one.
#[derive(Default)]
pub(super) struct PublicList {
    /// Counts the changes that the bot knows of.
    version: AtomicU64,
    last: Mutex<Option<Scan>>,
}

impl PublicList {
    /// The next reader needs a new scan, also when one is running now.
    pub fn changed(&self) {
        self.version.fetch_add(1, Ordering::Relaxed);
    }
}

/// Every public game that takes players, also those of other apps. The first one ends first. The
/// list is at most 8 seconds old.
pub async fn public_games(app: &Arc<App>) -> anyhow::Result<Vec<GameView>> {
    let (list, asked) = (&app.games.public, Instant::now());
    let mut last = list.last.lock().await;
    let version = list.version.load(Ordering::Relaxed);
    let is_usable = |scan: &&Scan| {
        // The scan can have run while this reader waited. Its error counts too.
        let is_new = scan.done > asked || (scan.result.is_ok() && scan.done.elapsed() < LIFE);
        scan.version == version && is_new
    };
    let result = match last.as_ref().filter(is_usable) {
        Some(scan) => scan.result.clone(),
        None => {
            let result = scan(app).await;
            *last = Some(Scan { version, done: Instant::now(), result: result.clone() });
            result
        }
    };
    drop(last);
    let (games, now) = (result?, app.wallet.chain_time().await * 1000);
    Ok(games.iter().filter(|game| game.expires_at > now).cloned().collect())
}

async fn scan(app: &Arc<App>) -> Result<Games, RpcError> {
    let now = app.wallet.chain_time().await * 1000;
    let mut games = Vec::new();
    for (address, account) in app.games.program.all_games().await? {
        if account.is_private || expires_at(&account) <= now {
            continue;
        }
        let game = async {
            let row = app.stores.games.game(&address.to_base58())?;
            open_view(app, &address, &account, row.as_ref()).await
        };
        match game.await {
            Ok(game) => games.push(game),
            Err(error) => warn!("The public game {address} is left out: {error:#}"),
        }
    }
    games.sort_by_key(|game| (game.expires_at, game.created_at));
    Ok(Arc::new(games))
}

#[cfg(test)]
mod tests {
    use timba_protocol::contracts::{GameAccount, GameType};
    use timba_protocol::Address;

    use super::super::testing::{table, Table, ONE, SOL};
    use super::super::NewGame;
    use super::*;

    async fn listed(table: &Table) -> Vec<Address> {
        public_games(&table.test.app).await.unwrap().iter().map(|game| game.address).collect()
    }

    fn scans(table: &Table) -> usize {
        table.test.chain.rpc.calls_for("getProgramAccounts").len()
    }

    #[tokio::test(start_paused = true)]
    async fn the_list_has_the_open_public_games_of_all_apps() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let coinflip = table.wish(GameType::Coinflip);
        let late = table.play(NewGame { timeout_seconds: 900, ..coinflip.clone() }).await;
        let own = table.play(NewGame { timeout_seconds: 300, ..table.wish(GameType::Giveaway) }).await;
        table.play(NewGame { is_private: true, ..table.wish(GameType::Coinflip) }).await;
        let other = table.create_outside(&table.stranger("bob"), &coinflip);
        assert_eq!(listed(&table).await, [own, other, late], "the first one ends first");
        let games = public_games(&table.test.app).await.unwrap();
        assert_eq!((games[0].creator.as_ref().unwrap().telegram_id, games[0].chat_id), (Some(7), Some(-100)));
        assert_eq!((games[1].creator.as_ref().unwrap().telegram_id, games[1].chat_id), (None, None));
        assert_eq!(table.test.app.stores.games.game(&other.to_base58()).unwrap(), None, "a list saves nothing");

        // A token without a mint account cannot be shown.
        let strange = GameAccount { token_mint: Address([8; 32]), ..table.chain().game(&other).unwrap() };
        table.chain().ledger.accounts.get_mut(&other).unwrap().data = strange.encode();
        table.test.app.games.public.changed();
        assert_eq!(listed(&table).await, [own, late]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_list_is_kept_for_a_moment() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let short = table.play(NewGame { timeout_seconds: 60, ..table.wish(GameType::Coinflip) }).await;
        let long = table.play(table.wish(GameType::Coinflip)).await;
        table.wait(Duration::from_secs(57)).await;
        assert_eq!(listed(&table).await, [short, long]);
        table.wait(Duration::from_millis(7_900)).await;
        assert_eq!((listed(&table).await, scans(&table)), (vec![long], 1), "a game can end in the meantime");
        table.wait(Duration::from_millis(100)).await;
        assert_eq!((listed(&table).await, scans(&table)), (vec![long], 2));
        table.test.app.games.public.changed();
        assert_eq!((listed(&table).await, scans(&table)), (vec![long], 3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_leaves_the_list_in_the_second_of_its_end() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let game = table.play(NewGame { timeout_seconds: 60, ..table.wish(GameType::Coinflip) }).await;
        let wallet = &table.test.app.wallet;
        let end = expires_at(&table.chain().game(&game).unwrap()) / 1000;
        let left = end - wallet.chain_time().await;
        table.wait(Duration::from_secs(u64::try_from(left).unwrap() - 1)).await;
        assert_eq!(listed(&table).await, [game]);
        table.wait(Duration::from_secs(1)).await;
        assert!(listed(&table).await.is_empty());
        assert_eq!(scans(&table), 1);

        // A new scan does not read the token of a game that is over.
        let strange = GameAccount { token_mint: Address([8; 32]), ..table.chain().game(&game).unwrap() };
        table.chain().ledger.accounts.get_mut(&game).unwrap().data = strange.encode();
        table.test.app.games.public.changed();
        let reads = || table.test.chain.rpc.calls.lock().unwrap().len();
        let before = reads();
        assert!(listed(&table).await.is_empty());
        assert_eq!((scans(&table), reads() - before), (2, 1), "only the scan itself");
    }

    #[tokio::test(start_paused = true)]
    async fn readers_share_a_scan_until_something_changes() {
        let table = table();
        let app = &table.test.app;
        let endpoint = app.wallet.rpc().active_endpoint().to_string();
        app.wallet.chain_time().await;
        table.test.chain.rpc.delay(&endpoint, Duration::from_millis(500));
        let (first, second) = tokio::join!(public_games(app), public_games(app));
        assert!(first.is_ok() && second.is_ok());
        assert_eq!(scans(&table), 1);

        table.wait(LIFE).await;
        let change = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            app.games.public.changed();
        };
        let (first, (), second) = tokio::join!(public_games(app), change, public_games(app));
        assert!(first.is_ok() && second.is_ok());
        assert_eq!(scans(&table), 3, "the first scan is from before the change");
    }

    #[tokio::test(start_paused = true)]
    async fn readers_share_an_error_and_the_next_one_tries_again() {
        let table = table();
        let app = &table.test.app;
        let endpoint = app.wallet.rpc().active_endpoint().to_string();
        table.test.chain.rpc.delay(&endpoint, Duration::from_millis(500));
        table.test.chain.rpc.push("getProgramAccounts", Err(RpcError::json_rpc(-32_602, "too many accounts")));
        let (first, second) = tokio::join!(public_games(app), public_games(app));
        assert_eq!(first.unwrap_err().to_string(), second.unwrap_err().to_string());
        assert_eq!(scans(&table), 1);
        assert!(public_games(app).await.unwrap().is_empty());
    }
}
