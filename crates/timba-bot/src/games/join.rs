//! Players who join a game.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::Address;
use timba_runtime::solana::Keypair;
use timba_runtime::time::now_ms;
use timba_runtime::{error, info, warn};
use tokio::sync::oneshot;

use super::funds::{self, Needs, Shortage};
use super::program::Refusal;
use super::unclear::{self, Action};
use super::view::{self, open_view};
use super::{progress, JoinError, JoinRequest, Joined};
use crate::app::App;
use crate::game_text::name_list;
use crate::store::games::{Game, GameStatus};
use crate::telegram::harmless;
use crate::tokens::Token;
use crate::wallet::{Payment, PaymentProblem, Prepared, WalletError};

/// An RPC can need a moment before it knows the new player.
const ACCOUNT_WAITS: [Duration; 4] =
    [Duration::ZERO, Duration::from_millis(400), Duration::from_millis(800), Duration::from_millis(1_600)];
/// A toast takes this many characters.
const LONGEST_TOAST: usize = 200;

/// The row and the account of a game, when an RPC showed the new player.
type Seen = Option<(Game, GameAccount)>;

/// Pays the stake and adds the player to the game. The chats of the game see the player with a
/// [`GameEvent::Joined`](super::GameEvent::Joined) after this function returned.
pub async fn join(app: &Arc<App>, request: JoinRequest) -> Result<Joined, JoinError> {
    check_challenge(app, &request)?;
    let (turn, bot) = (app.games.line(&request.game), app.clone());
    let (answer, answered) = oneshot::channel();
    let work = async move {
        turn.ready().await;
        let (result, seen) = match join_now(&bot, &request).await {
            Ok((joined, seen)) => (Ok(joined), seen),
            Err(error) => (Err(error), None),
        };
        let is_news = matches!(result, Ok(_) | Err(JoinError::Completed | JoinError::AlreadyJoined | JoinError::Full));
        // Nobody waits for the answer during a shutdown.
        let _ = answer.send(result);
        if is_news {
            follow_up(&bot, &request.game, seen).await;
        }
    };
    app.tasks.spawn("join a game", work);
    answered.await.unwrap_or(Err(JoinError::Failed))
}

/// Shows the news of a game in its chats, and asks the oracle to finish it when it is full.
async fn follow_up(app: &Arc<App>, game: &Address, seen: Seen) {
    let result = match &seen {
        Some((row, account)) => {
            if account.participants.len() >= account.max_tickets as usize {
                let (bot, game) = (app.clone(), *game);
                app.tasks.spawn("ask the oracle to finish a game", async move { bot.games.oracle.wake(&game).await });
            }
            progress::members(app, game, row, account).await
        }
        None => progress::look(app, game).await.map(drop),
    };
    if let Err(error) = result {
        warn!("Game {game} is not up to date: {error:#}");
    }
}

/// Logs a reason that the player gets no text for.
fn failed(error: impl std::fmt::Display) -> JoinError {
    error!("❌ A join failed: {error:#}");
    JoinError::Failed
}

async fn join_now(app: &Arc<App>, request: &JoinRequest) -> Result<(Joined, Seen), JoinError> {
    let game = &request.game;
    let row = app.stores.games.game(&game.to_base58()).map_err(failed)?;
    if row.as_ref().is_some_and(|row| row.status == GameStatus::Completed) {
        return Err(JoinError::Completed);
    }
    let Some(account) = app.games.program.game(game).await.map_err(failed)? else {
        return Err(if row.is_some() { JoinError::Completed } else { JoinError::NotFound });
    };
    let row = match row {
        Some(row) => row,
        None => view::adopt(app, game, &account).await.map_err(failed)?.ok_or(JoinError::Ended)?,
    };
    let key = app.wallet.signer(request.player.telegram_id).map_err(failed)?;
    let player = key.address();
    if account.participants.contains(&player) {
        return Err(JoinError::AlreadyJoined);
    }
    if account.is_private && row.chat_id != Some(request.chat_id) {
        return Err(failed(format!("game {game} belongs to another chat")));
    }
    if account.participants.len() >= account.max_tickets as usize {
        return Err(JoinError::Full);
    }
    if view::expires_at(&account) <= app.wallet.chain_time().await * 1000 {
        return Err(JoinError::Ended);
    }
    let signature = match earlier_join(app, request, &player).await? {
        Some(signature) => signature,
        None => pay(app, request, &key, &row, &account).await?,
    };
    info!("✅ User {} joined game {game}, transaction {signature}", request.player.telegram_id);
    Ok(see(app, game, &player, row).await)
}

/// Challenges take only the people that they name. The answer needs only the database, so the
/// player reads it at once, also while the game has other work.
fn check_challenge(app: &App, request: &JoinRequest) -> Result<(), JoinError> {
    let (address, id) = (request.game.to_base58(), request.player.telegram_id.to_string());
    let players = app.stores.games.challenge(&address).map_err(failed)?;
    if players.is_empty() || players.iter().any(|player| player.telegram_id == id) {
        return Ok(());
    }
    // The creator plays already, and a game that is over says so to everyone.
    let row = app.stores.games.game(&address).map_err(failed)?;
    if row.is_some_and(|row| row.creator_telegram_id == id || row.status == GameStatus::Completed) {
        return Ok(());
    }
    let names: Vec<String> = players.iter().map(|player| harmless(&player.display_name)).collect();
    let text = format!("This challenge is for {}.", name_list(&names));
    let fits = text.encode_utf16().count() <= LONGEST_TOAST;
    Err(JoinError::NotForYou(if fits { text } else { "This challenge isn't for you.".into() }))
}

/// An earlier join of the player that worked, for example one from before a restart. While
/// nobody knows its result, the player cannot pay again.
async fn earlier_join(app: &App, request: &JoinRequest, player: &Address) -> Result<Option<String>, JoinError> {
    let (address, id) = (request.game.to_base58(), request.player.telegram_id.to_string());
    let action = Action::Join(request.game, *player);
    let mut joins = app.stores.games.pending_participants(&address).map_err(failed)?.into_iter();
    if let Some(signature) = joins.find(|join| join.telegram_id == id).and_then(|join| join.join_signature) {
        if let Err(error) = unclear::recall(app, action, &signature).await {
            warn!("The join {signature} is not readable: {error}");
            return Err(JoinError::Pending { signature });
        }
    }
    unclear::landed(app, action).await.map_err(|error| refusal(error, ""))
}

async fn pay(
    app: &App,
    request: &JoinRequest,
    key: &Arc<Keypair>,
    row: &Game,
    account: &GameAccount,
) -> Result<String, JoinError> {
    let (games, address, player) = (&app.stores.games, &row.game_address, key.address());
    let (id, public_key) = (request.player.telegram_id.to_string(), player.to_base58());
    let token = view::token_of(app, &account.token_mint, row.token_ticker.as_deref()).await.map_err(failed)?;
    let stake = match account.game_type {
        GameType::Coinflip => account.ticket_amount,
        GameType::Giveaway => 0,
    };
    let lamports = app.wallet.fee_budget().await.game;
    let needs = Needs { key, token: &token, stake, lamports };
    funds::secure(app, &needs).await.map_err(|shortage| shortage_error(shortage, &token))?;
    games.save_player(&public_key, &id, request.player.name.as_deref()).map_err(failed)?;

    let payment = payment(app, request, key, account).await.map_err(|error| refusal(error, &token.ticker))?;
    let save = |prepared: &Prepared| {
        games.remove_participant(address, &id)?;
        games.save_participant(address, &id, &public_key, Some(&prepared.signature), false, now_ms())?;
        Ok(())
    };
    let result = unclear::pay_once(app, Action::Join(request.game, player), &payment, save).await;
    result.map_err(|error| {
        let error = refusal(error, &token.ticker);
        // While the result is unknown, the row keeps the signature for later looks.
        if !matches!(error, JoinError::Pending { .. }) {
            if let Err(error) = games.remove_participant(address, &id) {
                error!("The join of {player} in game {address} stays in the database: {error}");
            }
        }
        error
    })
}

async fn payment(
    app: &App,
    request: &JoinRequest,
    key: &Arc<Keypair>,
    account: &GameAccount,
) -> Result<Payment, WalletError> {
    let (player, mint) = (key.address(), &account.token_mint);
    let seat = app.wallet.token_seat(&player, mint, &player).await?;
    // Only the operator can let a player into a private game. In other games, the player takes
    // the place of the operator.
    let operator = if account.is_private { Some(app.wallet.oracle_operator()?) } else { None };
    let approver = operator.as_ref().map_or(player, |operator| operator.address());
    let join = app.games.program.join(&request.game, &player, mint, Some(approver));
    let payment = Payment::new("Join a game", key, seat.create.into_iter().chain([join]).collect());
    let payment = payment.with_priority_fee();
    Ok(match &operator {
        Some(operator) => payment.cosigned_by(operator),
        None => payment,
    })
}

fn shortage_error(shortage: Shortage, token: &Token) -> JoinError {
    match shortage {
        Shortage::Tokens { .. } => JoinError::NotEnoughTokens(token.ticker.clone()),
        Shortage::Sol { .. } | Shortage::Swap(_) => JoinError::NotEnoughSol,
        Shortage::Wrapping(_) => JoinError::Wrapping,
        Shortage::Wrap(_) => failed(shortage),
        Shortage::Wallet(error) => refusal(error, &token.ticker),
    }
}

/// Why a payment did not work, for the player.
fn refusal(error: WalletError, ticker: &str) -> JoinError {
    if let Some(reason) = Refusal::of(&error) {
        return match reason {
            Refusal::Full => JoinError::Full,
            Refusal::Expired => JoinError::Ended,
            Refusal::AlreadyJoined => JoinError::AlreadyJoined,
            Refusal::NotEnoughTokens => JoinError::NotEnoughTokens(ticker.into()),
        };
    }
    match error.problem() {
        PaymentProblem::StillConfirming { signature } => {
            warn!("The result of the join {signature} is not known yet: {error}");
            JoinError::Pending { signature }
        }
        PaymentProblem::NotEnoughTokens => JoinError::NotEnoughTokens(ticker.into()),
        PaymentProblem::MissingSol { .. }
        | PaymentProblem::NotEnoughSolForFees
        | PaymentProblem::NotEnoughSolForRent => JoinError::NotEnoughSol,
        _ => failed(error),
    }
}

/// Reads the game until it shows the new player.
async fn see(app: &App, game: &Address, player: &Address, row: Game) -> (Joined, Seen) {
    for wait in ACCOUNT_WAITS {
        tokio::time::sleep(wait).await;
        match app.games.program.game(game).await {
            Ok(Some(account)) if account.participants.contains(player) => {
                let view = open_view(app, game, &account, Some(&row)).await;
                let view = view.map_err(|error| warn!("Game {game} is not readable: {error:#}"));
                return (Joined { game: view.ok() }, Some((row, account)));
            }
            // It was the last player, and the oracle was fast.
            Ok(None) => break,
            _ => {}
        }
    }
    (Joined { game: None }, None)
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::WRAPPED_SOL_MINT;
    use timba_protocol::contracts::ContractVersion;
    use timba_runtime::solana::rpc::{RpcError, TransactionFailure};

    use super::super::testing::{table_with, Fate, Table, ONE, SOL, TIMBA};
    use super::super::{ChallengedPlayer, NewGame, Person, Stage};
    use super::*;
    use crate::testing::ERROR_SHOWN;
    use crate::wallet::testing::refusal as refused;

    const BOTH: [ContractVersion; 2] = [ContractVersion::V0_2_0, ContractVersion::V0_3_0];

    /// A table where user 7 opened a game, and users 8 and 9 have a wallet.
    async fn open(version: ContractVersion, change: impl FnOnce(&mut NewGame)) -> (Table, Address) {
        let table = table_with(version, |_| ());
        for id in [7, 8, 9] {
            table.user(id, SOL, 9 * ONE);
        }
        let mut wish = table.wish(GameType::Coinflip);
        change(&mut wish);
        let game = table.play(wish).await;
        table.shown();
        (table, game)
    }

    fn pending(table: &Table, game: &Address) -> Vec<String> {
        let joins = table.test.app.stores.games.pending_participants(&game.to_base58()).unwrap();
        joins.into_iter().filter_map(|join| join.join_signature).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn players_join_until_the_oracle_picks_the_winner() {
        for version in BOTH {
            let (table, game) = open(version, |_| ()).await;
            let app = &table.test.app;
            let player = app.wallet.address(8).unwrap();
            let joined = table.join(game, 8).await.unwrap();
            assert_eq!(joined.text(), "✅ Joined! (2/3)");
            let view = joined.game.unwrap();
            assert_eq!(
                (view.pot, view.stage, view.players[1].name.as_deref()),
                (10 * ONE, Stage::Open, Some("@user8"))
            );
            assert_eq!(table.tokens(&player, &TIMBA), 4 * ONE);
            assert_eq!(table.shown(), ["8 joined [7 8]/3 for 10"]);
            let games = &app.stores.games;
            assert!(games.is_participant(&game.to_base58(), "8").unwrap());
            assert!(pending(&table, &game).is_empty());
            assert!(table.oracle_requests("/games/complete-now").is_empty());

            table.chain().oracle_plays = true;
            assert_eq!(table.join(game, 9).await.unwrap().text(), "✅ Joined! (3/3)");
            assert_eq!(table.oracle_requests("/games/complete-now").len(), 1);
            assert!(table.chain().game(&game).is_none(), "the oracle finished the game");
            assert_eq!(table.shown(), ["9 joined [7 8 9]/3 for 15"], "the end has an event of its own");
            assert_eq!(table.payments().len(), 3);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_giveaway_costs_nothing_but_fees() {
        for version in BOTH {
            let (table, game) = open(version, |wish| wish.kind = GameType::Giveaway).await;
            let player = table.user(8, SOL, 0);
            table.join(game, 8).await.unwrap();
            assert_eq!(table.tokens(&player, &TIMBA), 0);
            assert_eq!(table.shown(), ["8 joined [8]/3 for 5"]);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_private_game_takes_people_of_its_chat() {
        for version in BOTH {
            let (table, game) = open(version, |wish| wish.is_private = true).await;
            let player = Person { telegram_id: 8, name: None };
            let elsewhere = JoinRequest { game, player, chat_id: 8 };
            assert_eq!(join(&table.test.app, elsewhere).await, Err(JoinError::Failed));
            assert_eq!(table.payments().len(), 1);
            assert_eq!(table.join(game, 8).await.unwrap().text(), "✅ Joined! (2/3)");
            assert_eq!(table.payments().last().unwrap().signatures.len(), 2, "the operator signs too");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_challenge_takes_only_the_players_that_it_names() {
        let rival = |id: &str, name: &str| ChallengedPlayer { telegram_id: id.into(), display_name: name.into() };
        let players = vec![rival("8", "@bob"), rival("10", "Cid")];
        let (table, game) = open(ContractVersion::V0_2_0, |wish| wish.challenge = players).await;
        // The answer waits neither for the chain nor for other work on the game.
        let turn = table.test.app.games.line(&game);
        assert_eq!(table.test.app.games.busy(), 1);
        let reads = table.test.chain.rpc.calls.lock().unwrap().len();
        let refused = tokio::time::timeout(Duration::from_secs(1), table.join(game, 9)).await.expect("no wait");
        assert_eq!(refused.unwrap_err().text(), "This challenge is for @bob and Cid.");
        assert_eq!(table.test.chain.rpc.calls.lock().unwrap().len(), reads);
        drop(turn);
        assert_eq!(table.join(game, 7).await, Err(JoinError::AlreadyJoined));
        assert!(table.join(game, 8).await.is_ok());
        table.test.app.stores.games.complete_game(&game.to_base58(), "x", 1, None).unwrap();
        assert_eq!(table.join(game, 9).await, Err(JoinError::Completed));

        // The joiners between the letters of an unsafe name count too.
        let unsafe_name = |length: usize| format!("{} ERROR", "0".repeat(length));
        for (name, text) in [
            ("x".repeat(177), format!("This challenge is for {}.", "x".repeat(177))),
            ("x".repeat(178), "This challenge isn't for you.".into()),
            (unsafe_name(167), format!("This challenge is for {} {ERROR_SHOWN}.", "0".repeat(167))),
            (unsafe_name(168), "This challenge isn't for you.".into()),
        ] {
            let players = vec![rival("8", &name)];
            let (table, game) = open(ContractVersion::V0_2_0, |wish| wish.challenge = players).await;
            assert_eq!(table.join(game, 9).await.unwrap_err().text(), text, "{name}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_takes_nobody_says_why() {
        let (table, game) = open(ContractVersion::V0_2_0, |wish| wish.max_players = 2).await;
        assert_eq!(table.join(Address([9; 32]), 8).await, Err(JoinError::NotFound));
        assert_eq!(table.join(game, 7).await, Err(JoinError::AlreadyJoined));
        // Somebody joins with another app, and the chats learn it with the next press.
        table.join_outside(&game, &table.stranger("bob"));
        assert_eq!(table.join(game, 8).await, Err(JoinError::Full));
        assert_eq!(table.shown(), ["stranger joined [7 stranger]/2 for 10"]);
        table.chain().settle(&game).unwrap();
        assert_eq!(table.join(game, 8).await, Err(JoinError::Completed));
        assert_eq!(table.shown().len(), 1, "the end of the game");
        assert_eq!(table.join(game, 8).await, Err(JoinError::Completed));

        let game = table.play(table.wish(GameType::Coinflip)).await;
        table.wait(Duration::from_secs(600)).await;
        assert_eq!(table.join(game, 8).await, Err(JoinError::Ended));
        assert_eq!(table.payments().len(), 2, "only the creations");
    }

    #[tokio::test(start_paused = true)]
    async fn the_games_of_other_apps_are_open_too() {
        let (table, _) = open(ContractVersion::V0_2_0, |_| ()).await;
        let game = table.create_outside(&table.stranger("eve"), &table.wish(GameType::Coinflip));
        assert_eq!(table.join(game, 8).await.unwrap().text(), "✅ Joined! (1/3)");
        assert_eq!(table.shown(), ["8 joined [8]/3 for 5"]);
        let row = table.test.app.stores.games.game(&game.to_base58()).unwrap().unwrap();
        assert_eq!(row.chat_id, None);

        let late = table.create_outside(&table.stranger("eve"), &table.wish(GameType::Coinflip));
        table.wait(Duration::from_secs(600)).await;
        assert_eq!(table.join(late, 8).await, Err(JoinError::Ended));
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_without_enough_tokens_or_sol_pays_nothing() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        table.user(8, SOL, 5 * ONE - 1);
        assert_eq!(table.join(game, 8).await, Err(JoinError::NotEnoughTokens("TIMBA".into())));
        table.user(8, 0, 5 * ONE);
        assert_eq!(table.join(game, 8).await, Err(JoinError::NotEnoughSol));
        assert!(pending(&table, &game).is_empty());
        assert_eq!(table.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_join_without_an_answer_is_never_paid_twice() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        let unclear = &table.test.app.games.unclear;
        table.chain().fates.push_back(Fate::Lost);
        let Err(JoinError::Pending { signature }) = table.join(game, 8).await else { panic!("a clear answer") };
        assert_eq!(pending(&table, &game), std::slice::from_ref(&signature));
        // The bot started again and only has the database.
        for forget in [false, true] {
            if forget {
                unclear.forget(&game);
            }
            assert_eq!(table.join(game, 8).await, Err(JoinError::Pending { signature: signature.clone() }));
        }
        assert_eq!(table.payments().len(), 2);
        // Now it can never land any more.
        table.wait(Duration::from_secs(90)).await;
        assert_eq!(table.join(game, 8).await.unwrap().text(), "✅ Joined! (2/3)");
        assert_eq!(table.payments().len(), 3);
        assert!(pending(&table, &game).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_join_that_lands_late_counts() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        table.chain().fates.push_back(Fate::Late(Duration::from_secs(50)));
        assert!(matches!(table.join(game, 8).await, Err(JoinError::Pending { .. })));
        table.wait(Duration::from_secs(10)).await;
        // The first node that answers does not have the new state yet.
        let old = table.chain().ledger.accounts[&game].clone();
        assert_eq!(table.join(game, 8).await, Err(JoinError::AlreadyJoined));
        assert_eq!(table.shown(), ["8 joined [7 8]/3 for 10"]);
        let new = table.chain().ledger.accounts.insert(game, old).unwrap();
        let games = &table.test.app.stores.games;
        let (address, player) = (game.to_base58(), table.test.app.wallet.address(8).unwrap());
        let signature = table.payments().last().unwrap().id();
        games.remove_participant(&address, "8").unwrap();
        games.save_participant(&address, "8", &player.to_base58(), Some(&signature), false, 1).unwrap();
        let joined = table.join(game, 8).await.unwrap();
        assert_eq!((joined.text(), joined.game), ("✅ Joined!".into(), None), "no node shows the player");
        assert_eq!(pending(&table, &game), [signature]);
        table.chain().ledger.accounts.insert(game, new);
        assert_eq!(table.payments().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_join_that_fails_leaves_nothing_behind() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        for (code, expected) in [(1100, JoinError::Full), (7104, JoinError::Ended), (1300, JoinError::Failed)] {
            table.chain().fates.push_back(Fate::Fails(code));
            assert_eq!(table.join(game, 8).await, Err(expected), "{code}");
            assert!(pending(&table, &game).is_empty());
        }
        assert!(table.join(game, 8).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn joins_wait_for_each_other() {
        let (table, game) = open(ContractVersion::V0_2_0, |wish| wish.max_players = 2).await;
        let (first, second, third) = tokio::join!(table.join(game, 8), table.join(game, 9), table.join(game, 8));
        assert_eq!(first.unwrap().text(), "✅ Joined! (2/2)");
        assert_eq!((second, third), (Err(JoinError::Full), Err(JoinError::AlreadyJoined)));
        assert_eq!((table.payments().len(), table.test.app.games.busy()), (2, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_sent_while_the_network_does_not_answer() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        let app = &table.test.app;
        table.chain().fates.push_back(Fate::Lost);
        let Err(JoinError::Pending { signature }) = table.join(game, 8).await else { panic!("a clear answer") };
        app.games.unclear.forget(&game);
        table.test.chain.rpc.on(|_, method, _| (method == "getEpochInfo").then(|| Err(RpcError::http(500, "", None))));
        assert_eq!(table.join(game, 8).await, Err(JoinError::Pending { signature }));
        table
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "getAccountInfo").then(|| Err(RpcError::http(500, "", None))));
        assert_eq!(table.join(game, 8).await, Err(JoinError::Failed));
        assert_eq!(table.payments().len(), 2);
    }

    #[test]
    fn every_reason_has_a_text() {
        let failed = |code: u32| WalletError::Failed {
            signature: "s".into(),
            failure: TransactionFailure(serde_json::json!({ "InstructionError": [0, { "Custom": code }] })),
        };
        assert_eq!(refusal(failed(7200), "TIMBA"), JoinError::AlreadyJoined);
        assert_eq!(refusal(failed(1201), "TIMBA"), JoinError::NotEnoughTokens("TIMBA".into()));
        let logs = ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1"];
        let poor = serde_json::json!({ "InstructionError": [0, { "Custom": 1 }] });
        let poor = WalletError::Refused { signature: "s".into(), reason: Box::new(refused(poor, &logs)) };
        assert_eq!(refusal(poor, "TIMBA"), JoinError::NotEnoughTokens("TIMBA".into()));
        for failure in ["InsufficientFundsForFee", "InsufficientFundsForRent"] {
            let failure = TransactionFailure(serde_json::json!(failure));
            let error = WalletError::Failed { signature: "s".into(), failure };
            assert_eq!(refusal(error, "TIMBA"), JoinError::NotEnoughSol);
        }

        let token = Token { mint: WRAPPED_SOL_MINT, ticker: "SOL".into(), decimals: 9, native: true };
        for (shortage, expected) in [
            (Shortage::Swap("no route".into()), JoinError::NotEnoughSol),
            (Shortage::Wrap("no".into()), JoinError::Failed),
            (Shortage::Wrapping("wait".into()), JoinError::Wrapping),
            (Shortage::Wallet(failed(1100)), JoinError::Full),
        ] {
            assert_eq!(shortage_error(shortage, &token), expected);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_join_that_failed_can_stay_in_the_database() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        table.sql("CREATE TRIGGER t BEFORE DELETE ON game_participants BEGIN SELECT RAISE(ABORT, 'no'); END");
        table.chain().fates.push_back(Fate::Fails(1));
        assert_eq!(table.join(game, 8).await, Err(JoinError::Failed));
        assert_eq!(pending(&table, &game).len(), 1);
        table.sql("DROP TRIGGER t");
        assert!(table.join(game, 8).await.is_ok(), "the chain says that the old one failed");
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_can_end_before_anybody_sees_the_last_player() {
        let (table, game) = open(ContractVersion::V0_2_0, |_| ()).await;
        let reads = std::sync::atomic::AtomicUsize::new(0);
        table.test.chain.rpc.on(move |_, method, params| {
            let is_game = method == "getAccountInfo" && params[0] == game.to_base58();
            let is_gone = is_game && reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed) > 0;
            is_gone.then(|| Ok(serde_json::json!({ "context": { "slot": 1 }, "value": null })))
        });
        let started = tokio::time::Instant::now();
        let player = Person { telegram_id: 8, name: None };
        let joined = join(&table.test.app, JoinRequest { game, player, chat_id: -100 }).await.unwrap();
        assert_eq!((joined.text(), joined.game), ("✅ Joined!".into(), None));
        // The confirmation takes 1.5 seconds, and more looks at the game would take 2.8.
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    }
}
