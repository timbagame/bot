//! Giving the stakes back when a game ends without a winner.
//!
//! The contract lets the player or the creator of a game approve a refund, and only the creator
//! close the game. So the bot can settle a game when it has the wallet of the creator, and else it
//! can refund its own users.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::Keypair;
use timba_runtime::{info, warn, Shutdown};

use super::progress;
use super::unclear::{pay_once, Action};
use super::{funds, view};
use crate::app::App;
use crate::tokens::Token;
use crate::wallet::{Payment, WalletError};

/// The pause after a round that left something open. Each one doubles it, up to an hour.
const FIRST_PAUSE: Duration = Duration::from_secs(60);
const LONGEST_PAUSE: Duration = Duration::from_secs(60 * 60);

/// Whether the time of a game is over and the oracle picks no winner any more, with the rules of
/// the contract. The oracle has some time after the end when the game has enough players.
pub(super) fn is_over(account: &GameAccount, buffer_seconds: u64, now: i64) -> bool {
    let end = account.created_at.saturating_add(account.timeout);
    let has_winner = account.total_amount > 0 && account.tickets_count >= account.min_tickets;
    let end = if has_winner { end.saturating_add(buffer_seconds) } else { end };
    u64::try_from(now).is_ok_and(|now| now >= end)
}

/// Whether the bot has the wallet of somebody who can get a stake back.
pub(super) fn is_ours(app: &App, account: &GameAccount) -> bool {
    let mut approvers = std::iter::once(&account.creator);
    if account.game_type == GameType::Coinflip {
        return approvers.chain(&account.participants).any(|address| key_of(app, address).is_some());
    }
    approvers.any(|address| key_of(app, address).is_some())
}

/// The key of a wallet that belongs to a user of the bot.
fn key_of(app: &App, address: &Address) -> Option<Arc<Keypair>> {
    let owner = app.stores.games.player_telegram_id(&address.to_base58()).unwrap_or_else(|error| {
        warn!("The owner of {address} is not readable: {error}");
        None
    });
    let key = app.wallet.signer(owner?.parse().ok()?).ok()?;
    // The database also has wallets that users of other apps told about.
    (key.address() == *address).then_some(key)
}

struct Round<'a> {
    app: &'a Arc<App>,
    game: &'a Address,
    account: &'a GameAccount,
    token: Token,
    stop: &'a Shutdown,
}

/// Refunds the players of a game that is over and closes it, and starts no payment once the bot
/// stops. Returns whether the game is closed. The caller holds the turn of the game.
pub(super) async fn give_back(
    app: &Arc<App>,
    game: &Address,
    account: &GameAccount,
    stop: &Shutdown,
) -> anyhow::Result<bool> {
    if app.games.pauses.get(game).is_some() || !is_ours(app, account) {
        return Ok(false);
    }
    let token = view::token_of(app, &account.token_mint, None).await?;
    let is_closed = Round { app, game, account, token, stop }.run().await;
    if is_closed {
        app.games.forget(game);
    } else {
        let rounds = app.games.pauses.stale(game).map_or(0, |rounds| rounds + 1);
        let pause = FIRST_PAUSE.saturating_mul(2u32.saturating_pow(rounds)).min(LONGEST_PAUSE);
        app.games.pauses.put(*game, rounds, pause);
        warn!("Game {game} is not settled yet, next try in {}s", pause.as_secs());
    }
    Ok(is_closed)
}

/// Shows and saves what a refund or a close did.
async fn note(app: &Arc<App>, game: &Address, signature: &str) {
    if let Err(error) = progress::note_transaction(app, game, signature).await {
        warn!("Game {game} is not up to date: {error:#}");
    }
}

impl Round<'_> {
    async fn run(&self) -> bool {
        let (app, account, mint) = (self.app, self.account, &self.token.mint);
        let program = &app.games.program;
        let mut has_players = false;
        // A giveaway has only the prize of the creator, which comes back with the end.
        let players = if account.game_type == GameType::Coinflip { &account.participants[..] } else { &[] };
        for player in players {
            let refund = |authority: &Address| program.refund(self.game, player, mint, authority);
            let action = Action::Refund(*self.game, *player);
            if !self.pay("Refund a player", action, player, &[player, &account.creator], refund).await {
                has_players = true;
            }
        }
        let close = |creator: &Address| program.close(self.game, creator, mint);
        let action = Action::Close(*self.game);
        !has_players && self.pay("Close a game", action, &account.creator, &[&account.creator], close).await
    }

    /// Pays a refund or a close with the first approver who can. `receiver` gets the tokens.
    /// Returns whether it worked.
    async fn pay(
        &self,
        label: &'static str,
        action: Action,
        receiver: &Address,
        approvers: &[&Address],
        instruction: impl Fn(&Address) -> Instruction,
    ) -> bool {
        let app = self.app;
        let budget = app.wallet.fee_budget().await.game;
        let mut keys: Vec<Arc<Keypair>> = approvers.iter().filter_map(|address| key_of(app, address)).collect();
        // The creator can be the player.
        keys.dedup_by_key(|key| key.address());
        let mut poor = Vec::new();
        for key in keys {
            match app.wallet.sol_balance(&key.address()).await {
                Ok(lamports) if lamports >= budget => {}
                _ => {
                    poor.push(key);
                    continue;
                }
            }
            if let Some(is_done) = self.try_with(label, action, receiver, &key, &instruction).await {
                return is_done;
            }
        }
        // A swap costs the user tokens, so it comes last.
        for key in poor {
            if self.stop.is_triggered() {
                return false;
            }
            if let Err(shortage) = funds::secure_fee(app, &key, &self.token).await {
                warn!("{} cannot pay for the end of game {}: {shortage}", key.address(), self.game);
            } else if let Some(is_done) = self.try_with(label, action, receiver, &key, &instruction).await {
                return is_done;
            }
        }
        false
    }

    /// `None` when somebody else can try.
    async fn try_with(
        &self,
        label: &'static str,
        action: Action,
        receiver: &Address,
        key: &Arc<Keypair>,
        instruction: impl Fn(&Address) -> Instruction,
    ) -> Option<bool> {
        if self.stop.is_triggered() {
            return Some(false);
        }
        let (app, game) = (self.app, self.game);
        match self.send(label, action, receiver, key, instruction).await {
            Ok(signature) => {
                info!("✅ {label}: game {game}, transaction {signature}");
                if matches!(action, Action::Close(_)) {
                    // Its chats can take minutes, and other games wait for their refunds.
                    let (bot, game) = (app.clone(), *game);
                    app.tasks.spawn("end of a game", async move {
                        let _turn = progress::turn(&bot, &game).await;
                        note(&bot, &game, &signature).await;
                    });
                } else {
                    note(app, game, &signature).await;
                }
                Some(true)
            }
            Err(error) => {
                warn!("❌ {label}: game {game}: {error}");
                // It may still land.
                error.is_outcome_unknown().then_some(false)
            }
        }
    }

    async fn send(
        &self,
        label: &'static str,
        action: Action,
        receiver: &Address,
        key: &Arc<Keypair>,
        instruction: impl Fn(&Address) -> Instruction,
    ) -> Result<String, WalletError> {
        let payer = key.address();
        let seat = self.app.wallet.token_seat(receiver, &self.token.mint, &payer).await?;
        let instructions = seat.create.into_iter().chain([instruction(&payer)]).collect();
        let payment = Payment::new(label, key, instructions).with_priority_fee();
        pay_once(self.app, action, &payment, |_| Ok(())).await
    }
}

#[cfg(test)]
mod tests {
    use timba_protocol::contracts::ContractVersion;

    use super::super::testing::{table, table_with, Fate, Table, BUFFER, ONE, SOL, TIMBA};
    use super::super::{expire, NewGame};
    use super::*;
    use parity::cast::address_of;

    const VERSIONS: [ContractVersion; 2] = [ContractVersion::V0_2_0, ContractVersion::V0_3_0];

    /// Lets the time pass in which only the oracle can finish a game.
    async fn time_is_over(table: &Table) {
        super::super::unclear::is_past_start(&table.test.app).await.unwrap();
        table.wait(Duration::from_secs(600 + BUFFER)).await;
    }

    async fn sweep(table: &Table) -> Vec<String> {
        expire(table.test.app.clone(), Shutdown::new()).await.unwrap();
        table.idle().await;
        table.shown()
    }

    /// Who paid for the transactions of the bot after the first `skip` ones.
    fn payers(table: &Table, skip: usize) -> Vec<Address> {
        table.payments()[skip..].iter().map(|payment| payment.fee_payer()).collect()
    }

    /// Users 7 and 8 in a coinflip for up to 3 players.
    async fn two_players(version: ContractVersion) -> (Table, Address, [Address; 2]) {
        let table = table_with(version, |_| ());
        let wallets = [7, 8].map(|id| table.user(id, SOL, 90 * ONE));
        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.join(game, 8).await.unwrap();
        table.shown();
        (table, game, wallets)
    }

    #[tokio::test(start_paused = true)]
    async fn everybody_gets_the_stake_back() {
        for version in VERSIONS {
            let (table, game, wallets) = two_players(version).await;
            let before = table.payments().len();
            time_is_over(&table).await;
            assert_eq!(sweep(&table).await, ["7 left [8]/3 for 5", "8 left []/3 for 0", "cancelled []/3 for 0"]);
            assert_eq!(wallets.map(|wallet| table.tokens(&wallet, &TIMBA)), [90 * ONE; 2]);
            assert_eq!(table.chain().game(&game), None);
            // Each player pays for the own refund.
            assert_eq!(payers(&table, before), [wallets[0], wallets[1], wallets[0]]);
            assert!(sweep(&table).await.is_empty());
            assert_eq!(table.payments().len(), before + 3);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_giveaway_only_closes() {
        for version in VERSIONS {
            let table = table_with(version, |_| ());
            let creator = table.user(7, SOL, 90 * ONE);
            table.user(8, SOL, 0);
            let game = table.play(table.wish(GameType::Giveaway)).await;
            table.join(game, 8).await.unwrap();
            table.shown();
            let before = table.payments().len();
            time_is_over(&table).await;
            assert_eq!(sweep(&table).await, ["cancelled [8]/3 for 5"]);
            assert_eq!(table.tokens(&creator, &TIMBA), 90 * ONE);
            assert_eq!((payers(&table, before), table.chain().game(&game)), (vec![creator], None));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_oracle_has_its_time_first() {
        let (table, game, _) = two_players(ContractVersion::V0_2_0).await;
        let account = table.chain().game(&game).unwrap();
        let (end, tickets) = (i64::try_from(account.created_at + 600).unwrap(), account.min_tickets);
        let with = |tickets_count, total_amount| GameAccount { tickets_count, total_amount, ..account.clone() };
        let late = end + i64::try_from(BUFFER).unwrap();
        for (account, over_at) in [
            (with(tickets, 10), late),
            (with(tickets + 1, 10), late),
            (with(tickets - 1, 5), end),
            (with(tickets, 0), end),
        ] {
            let over = [-1, 0, 1].map(|second| is_over(&account, BUFFER, over_at + second));
            assert_eq!(over, [false, true, true], "{} {}", account.tickets_count, account.total_amount);
        }
        assert!(!is_over(&account, 0, -1));
    }

    #[tokio::test(start_paused = true)]
    async fn the_creator_gives_strangers_their_stake_back() {
        let (table, game, wallets) = two_players(ContractVersion::V0_2_0).await;
        let bob = table.stranger("bob");
        table.join_outside(&game, &bob);
        let before = table.payments().len();
        time_is_over(&table).await;
        assert_eq!(sweep(&table).await.last().unwrap(), "cancelled []/3 for 0");
        assert_eq!(table.tokens(&address_of(&bob), &TIMBA), 90 * ONE);
        assert_eq!(payers(&table, before).iter().filter(|payer| **payer == wallets[0]).count(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_stays_open_waits_longer_each_time() {
        let table = table();
        let player = table.user(8, SOL, 90 * ONE);
        let bob = table.stranger("bob");
        let game = table.create_outside(&bob, &table.wish(GameType::Coinflip));
        table.join_outside(&game, &bob);
        table.join(game, 8).await.unwrap();
        let before = table.payments().len();
        time_is_over(&table).await;
        // Only the wallet of user 8 is here: the other stake and the game belong to bob.
        sweep(&table).await;
        assert_eq!(table.tokens(&player, &TIMBA), 90 * ONE);
        assert_eq!(table.chain().game(&game).unwrap().participants, [address_of(&bob)]);
        assert_eq!(payers(&table, before), [player]);
        assert!(!is_ours(&table.test.app, &table.chain().game(&game).unwrap()));
        table.wait(Duration::from_secs(3_600)).await;
        sweep(&table).await;
        assert_eq!(table.payments().len(), before + 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_pauses_grow_up_to_an_hour() {
        let (table, game, _) = two_players(ContractVersion::V0_2_0).await;
        time_is_over(&table).await;
        let app = &table.test.app;
        for id in [7, 8] {
            app.wallet.forget(&app.wallet.address(id).unwrap());
            table.user(id, 0, 85 * ONE);
        }
        table.swaps(Err("no route"));
        let account = table.chain().game(&game).unwrap();
        for minutes in [1, 2, 4, 8, 16, 32, 60, 60] {
            let asked = table.answers(|answers| answers.top_ups.len());
            assert!(!give_back(app, &game, &account, &Shutdown::new()).await.unwrap());
            assert!(table.answers(|answers| answers.top_ups.len()) > asked, "{minutes}");
            table.wait(Duration::from_secs(minutes * 60 - 1)).await;
            let asked = table.answers(|answers| answers.top_ups.len());
            assert!(!give_back(app, &game, &account, &Shutdown::new()).await.unwrap());
            assert_eq!(table.answers(|answers| answers.top_ups.len()), asked, "{minutes}");
            table.wait(Duration::from_secs(1)).await;
        }
        // A round that works ends the pauses.
        table.swaps(Ok((SOL, 85 * ONE)));
        assert!(give_back(app, &game, &account, &Shutdown::new()).await.unwrap());
        assert_eq!(app.games.pauses.stale(&game), None);
    }

    #[tokio::test(start_paused = true)]
    async fn the_creator_pays_for_a_player_without_sol() {
        let (table, _, wallets) = two_players(ContractVersion::V0_2_0).await;
        let before = table.payments().len();
        time_is_over(&table).await;
        table.test.app.wallet.forget(&wallets[1]);
        table.user(8, 0, 85 * ONE);
        assert_eq!(sweep(&table).await.last().unwrap(), "cancelled []/3 for 0");
        assert_eq!(payers(&table, before), [wallets[0]; 3]);
        assert_eq!(table.tokens(&wallets[1], &TIMBA), 90 * ONE);
    }

    #[tokio::test(start_paused = true)]
    async fn the_creator_tries_after_a_refund_that_failed() {
        let (table, _, wallets) = two_players(ContractVersion::V0_2_0).await;
        let before = table.payments().len();
        time_is_over(&table).await;
        // The refund of user 7 lands, and the one that user 8 pays fails.
        table.chain().fates.extend([Fate::Late(Duration::ZERO), Fate::Fails(1)]);
        assert_eq!(sweep(&table).await.last().unwrap(), "cancelled []/3 for 0");
        assert_eq!(payers(&table, before), [wallets[0], wallets[1], wallets[0], wallets[0]]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refund_without_a_result_is_not_signed_again() {
        for (fate, refunds) in [(Fate::Late(Duration::from_secs(50)), 1), (Fate::Lost, 2)] {
            let table = table();
            let creator = table.user(7, SOL, 90 * ONE);
            let game = table.play(NewGame { min_players: 2, ..table.wish(GameType::Coinflip) }).await;
            table.shown();
            let before = table.payments().len();
            time_is_over(&table).await;
            table.chain().fates.push_back(fate);
            // The round gives up after 45 seconds. Nobody pays again in the pause.
            assert!(sweep(&table).await.is_empty(), "{fate:?}");
            assert!(sweep(&table).await.is_empty(), "{fate:?}");
            assert_eq!(table.payments().len(), before + 1, "{fate:?}");
            table.wait(Duration::from_secs(61)).await;
            assert_eq!(sweep(&table).await, ["7 left []/3 for 0", "cancelled []/3 for 0"], "{fate:?}");
            assert_eq!(table.payments().len(), before + refunds + 1, "{fate:?}");
            assert_eq!(table.tokens(&creator, &TIMBA), 90 * ONE);
            assert_eq!(table.chain().game(&game), None);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn only_wallets_of_the_bot_count_as_its_own() {
        let (table, game, _) = two_players(ContractVersion::V0_2_0).await;
        let (app, bob) = (&table.test.app, address_of(&table.stranger("bob")));
        let account = table.chain().game(&game).unwrap();
        let with =
            |creator, participants, game_type| GameAccount { creator, participants, game_type, ..account.clone() };
        assert!(is_ours(app, &with(bob, account.participants.clone(), GameType::Coinflip)));
        assert!(is_ours(app, &with(account.creator, vec![bob], GameType::Giveaway)));
        assert!(!is_ours(app, &with(bob, account.participants.clone(), GameType::Giveaway)), "they paid nothing");
        assert!(!is_ours(app, &with(bob, vec![bob], GameType::Coinflip)));
        // The database can say that a wallet of another app belongs to a user.
        app.stores.games.save_player(&bob.to_base58(), "7", None).unwrap();
        assert!(!is_ours(app, &with(bob, vec![bob], GameType::Coinflip)));
        assert!(!give_back(app, &game, &with(bob, vec![bob], GameType::Coinflip), &Shutdown::new()).await.unwrap());
        assert_eq!(app.games.pauses.stale(&game), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_payment_after_a_swap_leaves_the_game_open() {
        let table = table();
        let creator = table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        time_is_over(&table).await;
        table.test.app.wallet.forget(&creator);
        table.user(7, 0, 85 * ONE);
        table.swaps(Ok((SOL, 80 * ONE)));
        table.chain().fates.push_back(Fate::Fails(1));
        let account = table.chain().game(&game).unwrap();
        assert!(!give_back(&table.test.app, &game, &account, &Shutdown::new()).await.unwrap());
        assert_eq!(table.answers(|answers| answers.top_ups.len()), 1);
        assert!(table.chain().game(&game).is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn a_refund_counts_when_its_news_come_later() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        time_is_over(&table).await;
        table.shown();
        table.answers(|answers| answers.refusals = 2);
        assert!(sweep(&table).await.is_empty());
        assert_eq!(table.chain().game(&game), None);
        // The next look finds what the chat missed.
        assert_eq!(sweep(&table).await, ["cancelled [7]/3 for 5"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_with_an_unreadable_owner_is_nobodys() {
        let (table, game, _) = two_players(ContractVersion::V0_2_0).await;
        let account = table.chain().game(&game).unwrap();
        assert!(is_ours(&table.test.app, &account));
        table.sql("DROP TABLE player_mappings");
        assert!(!is_ours(&table.test.app, &account));
    }

    #[tokio::test(start_paused = true)]
    async fn no_refund_starts_after_a_stop() {
        let (table, game, _) = two_players(ContractVersion::V0_2_0).await;
        let (app, before, stop) = (&table.test.app, table.payments().len(), Shutdown::new());
        time_is_over(&table).await;
        // The stop comes with the first refund, which still ends.
        let trigger = stop.clone();
        table.test.chain.rpc.on(move |_, method, _| {
            if method == "sendTransaction" {
                trigger.trigger();
            }
            None
        });
        expire(app.clone(), stop.clone()).await.unwrap();
        table.idle().await;
        assert_eq!(table.shown(), ["7 left [8]/3 for 5"]);
        assert_eq!(table.payments().len(), before + 1);
        // After a stop, no look at a game starts either.
        app.games.pauses.remove(&game);
        expire(app.clone(), stop).await.unwrap();
        table.idle().await;
        assert_eq!(table.payments().len(), before + 1);
        assert_eq!(sweep(&table).await, ["8 left []/3 for 0", "cancelled []/3 for 0"]);
    }

    #[tokio::test(start_paused = true)]
    async fn no_swap_for_a_refund_starts_after_a_stop() {
        let (table, game, _) = two_players(ContractVersion::V0_2_0).await;
        let app = &table.test.app;
        time_is_over(&table).await;
        for id in [7, 8] {
            app.wallet.forget(&app.wallet.address(id).unwrap());
            table.user(id, 0, 85 * ONE);
        }
        table.swaps(Ok((SOL, 85 * ONE)));
        let (account, stop) = (table.chain().game(&game).unwrap(), Shutdown::new());
        stop.trigger();
        assert!(!give_back(app, &game, &account, &stop).await.unwrap());
        assert_eq!(table.answers(|answers| answers.top_ups.len()), 0);
    }
}
