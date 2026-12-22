//! Finishing game creations that a stop or an unclear answer interrupted. The rules are in
//! `docs/game-creation-recovery.md`.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::{GameAccount, GameType};
use timba_protocol::Address;
use timba_runtime::solana::pool::Commitment;
use timba_runtime::time::now_ms;
use timba_runtime::{error, info, warn};

use super::create::LEASE_MS;
use super::view::{self, open_view, stored_view};
use super::{history, parse_address, progress, GameEvent, GameView, Place, Stage};
use crate::app::App;
use crate::store::games::{Claim, CreationState, CreationUpdate, GameStatus, NewGame, PendingCreation, Replacement};
use crate::store::readable;
use crate::wallet::{Absence, ExpiredCreation, GameTransaction, Outcome, Prepared};

const ROWS_PER_RUN: u32 = 25;
/// How long a chat sees the placeholder of a creation without a result.
const PLACEHOLDER_MS: i64 = 180_000;
/// A chat without the placeholder hears only about failures that are not older than this.
const NEWS_MS: i64 = 2 * 24 * 60 * 60 * 1000;
/// The pause between two tries to tell the chat.
const DELIVERY_PAUSE_MS: i64 = 15_000;
const FIRST_PAUSE_MS: i64 = 3_000;
const LONGEST_PAUSE_MS: i64 = 900_000;
/// Every state from which a transaction can turn out to be on the chain.
const NOT_DELIVERED: [CreationState; 4] =
    [CreationState::Prepared, CreationState::Submitted, CreationState::Unknown, CreationState::Confirmed];

/// The proof that a transaction is absent goes on after this time.
#[derive(Debug, thiserror::Error)]
#[error("the search for the transaction goes on in {}s", .0.as_secs())]
struct Continue(Duration);

/// Lets the automatic recovery look again at the creations that wait, after a start.
pub fn resume_recovery(app: &App) -> anyhow::Result<()> {
    Ok(app.stores.games.resume_recovery(now_ms())?)
}

/// Starts a round over the creations that are due. None waits for another one, because a chat that
/// does not answer can take minutes.
pub async fn recover(app: Arc<App>) -> anyhow::Result<()> {
    recover_at(&app, now_ms())
}

fn recover_at(app: &Arc<App>, now: i64) -> anyhow::Result<()> {
    let games = &app.stores.games;
    let mut rows = games.due_creations(now, ROWS_PER_RUN)?;
    rows.extend(games.untold_failures(now - NEWS_MS, now, ROWS_PER_RUN)?);
    for row in readable(rows) {
        let bot = app.clone();
        app.tasks.spawn("recovery of a game", async move { recover_one(&bot, &row.game_address, now).await });
    }
    Ok(())
}

async fn recover_one(app: &Arc<App>, address: &str, now: i64) {
    let Some(game) = parse_address(address) else { return error!("The creation {address} has no usable address") };
    let turn = app.games.line(&game);
    // Somebody works on the game, for example its creation.
    if !turn.is_first() {
        return;
    }
    let Err(error) = attempt(app, &game, now).await else { return };
    warn!("The creation of game {address} is not finished: {error:#}");
    if let Err(error) = postpone(app, &game, &error, now).await {
        error!("The recovery of game {address} is not planned: {error:#}");
    }
}

/// When recovery looks at a creation again.
fn pause(row: &PendingCreation, now: i64) -> i64 {
    if !row.state.is_open() {
        DELIVERY_PAUSE_MS
    } else if now - row.transaction_prepared_at.unwrap_or(row.created_at) < PLACEHOLDER_MS {
        FIRST_PAUSE_MS
    } else {
        LONGEST_PAUSE_MS.min(30_000 << row.attempts.min(5))
    }
}

/// Plans the next try. A chat does not look at a placeholder for longer than 3 minutes.
async fn postpone(app: &Arc<App>, game: &Address, reason: &anyhow::Error, now: i64) -> anyhow::Result<()> {
    let (address, games) = (game.to_base58(), &app.stores.games);
    let Some(row) = games.creation(&address)? else { return Ok(()) };
    let not_before = reason
        .downcast_ref::<Continue>()
        .map(|Continue(after)| now.saturating_add(i64::try_from(after.as_millis()).unwrap_or(0).max(FIRST_PAUSE_MS)));
    let next = not_before.unwrap_or_else(|| now + pause(&row, now));
    let signature = &row.transaction_signature;
    games.schedule_recovery(&address, signature, &reason.to_string(), next, not_before, now)?;

    let is_old = now - row.transaction_prepared_at.unwrap_or(row.created_at) >= PLACEHOLDER_MS;
    if is_old && row.state != CreationState::Failed && row.creation_message_id.is_some() {
        progress::show(app, GameEvent::CreationDelayed { game: *game, place: place(&row) }).await?;
        games.set_creation_message(&address, None)?;
        error!("⚠️ The creation {signature} of game {address} needs an operator, recovery goes on");
    }
    Ok(())
}

fn place(row: &PendingCreation) -> Place {
    Place { chat_id: row.chat_id, request: row.reply_to_message_id, placeholder: row.creation_message_id }
}

/// The transaction of a creation, when the row has all of it.
fn saved_transaction(row: &PendingCreation) -> Option<Prepared> {
    Some(Prepared {
        signature: row.transaction_signature.clone(),
        wire: row.signed_transaction_base64.clone()?,
        blockhash: row.transaction_blockhash.clone()?,
        last_valid_block_height: row.last_valid_block_height?,
    })
}

/// One try to finish a creation. An error says why it has to wait.
async fn attempt(app: &Arc<App>, game: &Address, now: i64) -> anyhow::Result<()> {
    let (address, games) = (game.to_base58(), &app.stores.games);
    // Earlier work can have changed the row.
    let Some(row) = games.creation(&address)? else { return Ok(()) };
    if row.recovery_paused_at.is_some() || row.recovery_retry_not_before.is_some_and(|time| time > now) {
        return Ok(());
    }
    anyhow::ensure!(!row.is_out_of_time(now), "the time of the recovery is over, an operator has to look");
    match row.state {
        CreationState::Failed => return report_failure(app, game, &row).await,
        CreationState::Delivered => {
            games.clear_creation_in(&address, &[CreationState::Delivered])?;
            return Ok(());
        }
        _ => {}
    }
    if games.game(&address)?.is_some_and(|game| game.status == GameStatus::Completed) {
        games.set_game_origin_chat(&address, row.chat_id)?;
        let view = view::view(app, game).await?.ok_or_else(|| anyhow::anyhow!("the game is gone"))?;
        return hand_over(app, &row, view).await;
    }
    if let Some(account) = app.games.program.game(game).await? {
        deliver(app, game, &row, &account).await?;
        info!("♻️ The creation of game {address} is finished");
        return Ok(());
    }
    match app.wallet.outcome(&row.transaction_signature).await? {
        Outcome::Confirmed => deliver_ended(app, game, &row).await,
        Outcome::Failed { finalized: true, .. } => fail(app, game, &row, "the transaction failed", now).await,
        _ => send_or_replace(app, game, &row, now).await,
    }
}

/// Decides about a transaction that the chain does not have.
async fn send_or_replace(app: &Arc<App>, game: &Address, row: &PendingCreation, now: i64) -> anyhow::Result<()> {
    let (address, games) = (&row.game_address, &app.stores.games);
    let saved = saved_transaction(row).ok_or_else(|| anyhow::anyhow!("the outcome of the transaction is unknown"))?;
    let height = app.wallet.rpc().get_block_height(Commitment::Finalized).await?;
    if height <= saved.last_valid_block_height {
        send_again(app, address, &saved, now).await?;
        anyhow::bail!("the transaction is sent again");
    }
    if row.state == CreationState::Prepared {
        // The state changes before the first broadcast, so nobody ever sent it.
        let failed = games.fail_prepared_creation(address, "the transaction expired before it was sent", now)?;
        anyhow::ensure!(failed, "somebody sends the transaction");
        return report_failure(app, game, row).await;
    }
    let expired = ExpiredCreation {
        signature: saved.signature.clone(),
        blockhash: saved.blockhash.clone(),
        last_valid_block_height: saved.last_valid_block_height,
        game_address: address.clone(),
    };
    match app.wallet.prove_absent(&expired, row.recovery_checkpoint.as_deref()).await {
        Absence::Proven => {}
        Absence::NotProven => anyhow::bail!("nobody can prove that the old transaction is absent"),
        Absence::Unfinished { checkpoint, retry_after } => {
            if let Some(checkpoint) = checkpoint {
                games.save_recovery_checkpoint(address, &saved.signature, &checkpoint)?;
            }
            return Err(Continue(retry_after).into());
        }
    }
    if row.replacement_count > 0 || now >= row.expires_at {
        return fail(app, game, row, "the transaction expired without landing", now).await;
    }
    let fresh = replace(app, row, &saved, now).await?;
    send_again(app, address, &fresh, now).await?;
    anyhow::bail!("the creation has a new transaction, which is not confirmed yet")
}

/// Sends a saved transaction. The same bytes can never pay twice.
async fn send_again(app: &App, address: &str, saved: &Prepared, now: i64) -> anyhow::Result<()> {
    let games = &app.stores.games;
    let height = app.wallet.rpc().get_block_height(Commitment::Confirmed).await?;
    anyhow::ensure!(height <= saved.last_valid_block_height, "the transaction is too old to send");
    let lease = hex::encode(rand::random::<[u8; 16]>());
    let claim = games.claim_submission(address, &lease, now + LEASE_MS, Some(&saved.signature), now)?;
    anyhow::ensure!(claim == Claim::Acquired, "another sender has the transaction: {claim:?}");
    let result = app.wallet.resend(saved).await;
    let (state, reason) = match &result {
        Ok(()) => (CreationState::Submitted, None),
        Err(error) => (CreationState::Unknown, Some(error.to_string())),
    };
    games.finish_submission(address, &lease, state, reason.as_deref(), now)?;
    Ok(result?)
}

/// Gives a creation that provably never landed a new blockhash, and saves it.
async fn replace(app: &App, row: &PendingCreation, old: &Prepared, now: i64) -> anyhow::Result<Prepared> {
    let creator = app.wallet.signer(row.creator_telegram_id.parse()?)?;
    let lifetime = app.wallet.fresh_blockhash().await?;
    let is_newer = lifetime.last_valid_block_height > old.last_valid_block_height;
    anyhow::ensure!(is_newer, "the RPC has no newer blockhash");
    let transaction = GameTransaction::refreshed(&old.wire, &creator, lifetime)?;
    let signed = app.games.oracle.sign_creation(&transaction.wire()).await?;
    let fresh = transaction.finalize(&creator, &signed)?;
    let replacement = Replacement {
        signature: &fresh.signature,
        blockhash: &fresh.blockhash,
        last_valid_block_height: fresh.last_valid_block_height,
        signed_transaction_base64: &fresh.wire,
    };
    let replaced = app.stores.games.replace_creation(&row.game_address, &old.signature, &replacement, now)?;
    anyhow::ensure!(replaced, "the creation changed meanwhile");
    info!("♻️ Game {}: {} replaces the transaction {}", row.game_address, fresh.signature, old.signature);
    Ok(fresh)
}

/// Ends a creation that has no game and never will.
async fn fail(app: &Arc<App>, game: &Address, row: &PendingCreation, reason: &str, now: i64) -> anyhow::Result<()> {
    let update = CreationUpdate {
        from: &[CreationState::Prepared, CreationState::Submitted, CreationState::Unknown],
        to: CreationState::Failed,
        error: Some(reason),
        lease_id: None,
        release_lease: true,
        expected_signature: Some(&row.transaction_signature),
    };
    let failed = app.stores.games.update_creation(&row.game_address, &update, now)?;
    anyhow::ensure!(failed, "the creation changed meanwhile");
    warn!("❌ Game {game} was not created: {reason}");
    report_failure(app, game, row).await
}

/// Tells the chat that there is no game, in the message before the game or in a new one. The row
/// stays until the chat has it.
async fn report_failure(app: &Arc<App>, game: &Address, row: &PendingCreation) -> anyhow::Result<()> {
    let (address, games) = (&row.game_address, &app.stores.games);
    progress::show(app, GameEvent::CreationFailed { game: *game, place: place(row) }).await?;
    // The decision of an operator stays as a record.
    if row.resolved_at.is_some() {
        games.set_creation_message(address, None)?;
    } else {
        games.clear_creation_in(address, &[CreationState::Failed])?;
    }
    Ok(())
}

/// Whether the account is the game that the creator asked for. Rows of old versions have zeros
/// for numbers that nobody saved.
fn check(app: &App, row: &PendingCreation, account: &GameAccount) -> anyhow::Result<()> {
    let is_other = |saved: u64, found: u64| saved != 0 && saved != found;
    let timeout = u64::try_from(row.timeout_seconds)?;
    let differences = [
        ("creator", app.wallet.address(row.creator_telegram_id.parse()?)? != account.creator),
        ("token", row.token_mint != account.token_mint.to_base58()),
        ("type", row.game_type != account.game_type.name()),
        ("amount", is_other(row.amount, view::amount(account))),
        ("most players", is_other(row.max_players.into(), account.max_tickets.into())),
        ("fewest players", is_other(row.min_players.into(), account.min_tickets.into())),
        ("time limit", is_other(timeout, account.timeout)),
        ("privacy", row.is_private.is_some_and(|is_private| is_private != account.is_private)),
    ];
    match differences.iter().find(|(_, differs)| *differs) {
        Some((field, _)) => anyhow::bail!("the {field} of game {} is not what its creator chose", row.game_address),
        None => Ok(()),
    }
}

/// Saves a game whose account is on the chain, shows it in its chat, and ends its creation.
pub(super) async fn deliver(
    app: &Arc<App>,
    game: &Address,
    row: &PendingCreation,
    account: &GameAccount,
) -> anyhow::Result<GameView> {
    let (address, owner, games, now) = (&row.game_address, &row.creator_telegram_id, &app.stores.games, now_ms());
    check(app, row, account)?;
    mark(app, row, &NOT_DELIVERED, CreationState::Confirmed)?;
    games.set_creation_chain_timing(address, view::millis(account.created_at), view::expires_at(account), now)?;
    let creator = account.creator.to_base58();
    games.save_player(&creator, owner, None)?;
    let token = view::token_of(app, &account.token_mint, Some(&row.token_ticker)).await?;
    view::save(app, game, account, &token, owner, Some(row.chat_id))?;
    games.set_game_origin_chat(address, row.chat_id)?;
    if account.game_type == GameType::Coinflip && account.participants.contains(&account.creator) {
        games.save_participant(address, owner, &creator, Some(&row.transaction_signature), true, now)?;
    }
    progress::remember(app, address, account).await?;
    app.wallet.forget(&account.creator);

    let saved = games.game(address)?;
    let view = open_view(app, game, account, saved.as_ref()).await?;
    hand_over(app, row, view.clone()).await?;
    if !account.is_private {
        app.games.public.changed();
        if let Err(error) = progress::show(app, GameEvent::Announced { game: view.clone() }).await {
            warn!("Game {address} is not announced: {error:#}");
        }
    }
    Ok(view)
}

/// Shows a game that ended before its chat saw it, and then its end.
async fn deliver_ended(app: &Arc<App>, game: &Address, row: &PendingCreation) -> anyhow::Result<()> {
    let (address, games) = (&row.game_address, &app.stores.games);
    let ending = history::find_ending(app, game).await?;
    anyhow::ensure!(ending.is_some(), "the creation landed, but no RPC has its game yet");
    let created_at = row.on_chain_created_at.unwrap_or(row.created_at);
    games.save_game(&NewGame {
        game_address: address,
        creator_telegram_id: &row.creator_telegram_id,
        amount: row.amount,
        game_type: &row.game_type,
        token_mint: Some(&row.token_mint),
        token_ticker: Some(&row.token_ticker),
        max_players: Some(row.max_players),
        min_players: Some(row.min_players),
        chat_id: Some(row.chat_id),
        timeout_seconds: Some(row.timeout_seconds),
        expires_at: Some(row.expires_at),
        created_at,
    })?;
    progress::save_players(app, address, &history::players(app, game).await?)?;
    let saved = games.game(address)?.ok_or_else(|| anyhow::anyhow!("the game is not saved"))?;
    hand_over(app, row, stored_view(app, &saved, Stage::Open).await?).await?;
    progress::look(app, game).await.map(drop)
}

/// Shows a new game in its chat, and ends its creation.
async fn hand_over(app: &Arc<App>, row: &PendingCreation, game: GameView) -> anyhow::Result<()> {
    progress::show(app, GameEvent::Created { game, place: place(row) }).await?;
    mark(app, row, &NOT_DELIVERED, CreationState::Delivered)?;
    app.stores.games.clear_creation_in(&row.game_address, &[CreationState::Delivered])?;
    Ok(())
}

fn mark(app: &App, row: &PendingCreation, from: &[CreationState], to: CreationState) -> anyhow::Result<()> {
    let update = CreationUpdate {
        from,
        to,
        error: None,
        lease_id: None,
        release_lease: true,
        expected_signature: Some(&row.transaction_signature),
    };
    let changed = app.stores.games.update_creation(&row.game_address, &update, now_ms())?;
    anyhow::ensure!(changed, "the creation changed meanwhile");
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;
    use timba_protocol::contracts::ContractVersion;
    use timba_runtime::solana::rpc::RpcError;
    use timba_runtime::Shutdown;

    use super::super::create::prepare;
    use super::super::testing::{table_with, Fate, Table, ONE, SOL};
    use super::super::{create, CreateError};
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    fn table_for(version: ContractVersion) -> Table {
        let table = table_with(version, |_| ());
        table.user(7, SOL, 90 * ONE);
        table
    }

    /// A game whose creation has this fate, and whose result the bot does not know.
    async fn unclear(table: &Table, wish: super::super::NewGame, fate: Fate) -> Address {
        table.chain().fates.push_back(fate);
        match create(&table.test.app, wish).await {
            Err(CreateError::Pending { game, .. }) => game,
            result => panic!("{result:?}"),
        }
    }

    fn row(table: &Table, game: &Address) -> Option<PendingCreation> {
        table.test.app.stores.games.creation(&game.to_base58()).unwrap()
    }

    fn known(table: &Table, game: &Address) -> PendingCreation {
        row(table, game).expect("a creation in progress")
    }

    /// One round this many seconds from now.
    async fn round(table: &Table, seconds: i64) -> Vec<String> {
        recover_at(&table.test.app, now_ms() + seconds * 1_000).unwrap();
        table.idle().await;
        table.shown()
    }

    /// Blocks in which the transaction of a creation is not, and `length` blocks before the
    /// newest one the block whose hash it used.
    fn put_blocks(table: &Table, creation: &PendingCreation, length: u64) {
        let newest = table.chain().ledger.slot;
        let (blockhash, last) = (creation.transaction_blockhash.clone(), creation.last_valid_block_height.unwrap());
        table.test.chain.rpc.on(move |_, method, params| {
            let slot = (method == "getBlock").then(|| params[0].as_u64().unwrap())?;
            let hash = |slot: u64| match newest - slot {
                age if age == length => json!(blockhash),
                _ => json!(format!("block {slot}")),
            };
            Some(Ok(json!({
                "blockhash": hash(slot), "previousBlockhash": hash(slot - 1), "parentSlot": slot - 1,
                "blockHeight": last + 1 + slot - newest, "signatures": ["another transaction"],
            })))
        });
    }

    #[tokio::test(start_paused = true)]
    async fn a_creation_that_lands_late_reaches_its_chat() {
        for version in [ContractVersion::V0_2_0, ContractVersion::V0_3_0] {
            for kind in [GameType::Coinflip, GameType::Giveaway] {
                let table = table_for(version);
                let game = unclear(&table, table.wish(kind), Fate::Late(Duration::from_secs(55))).await;
                assert!(table.shown().is_empty());
                let signature = known(&table, &game).transaction_signature;
                table.wait(MINUTE).await;
                let players = if kind == GameType::Coinflip { "7" } else { "" };
                let created = format!("created [{players}]/3 for 5 in -100 Some(10) Some(11)");
                assert_eq!(round(&table, 1).await, [created, format!("announced [{players}]/3 for 5")]);
                assert_eq!((row(&table, &game), round(&table, 9).await.len()), (None, 0));

                let (games, address) = (&table.test.app.stores.games, game.to_base58());
                let saved = games.game(&address).unwrap().unwrap();
                assert_eq!((saved.chat_id, saved.creator_telegram_id.as_str()), (Some(-100), "7"));
                let expected = (kind == GameType::Coinflip).then_some(signature);
                assert_eq!(join_of_the_creator(&table), expected.into_iter().collect::<Vec<_>>());
                assert_eq!(table.payments().len(), 1);
            }
        }
    }

    /// The transaction with which user 7 joined the only game.
    fn join_of_the_creator(table: &Table) -> Vec<String> {
        let games = rusqlite::Connection::open(table.test.dir.path().join("games.sqlite")).unwrap();
        let sql = "SELECT join_signature FROM game_participants WHERE telegram_id = '7' AND status = 'confirmed'";
        let mut joins = games.prepare(sql).unwrap();
        joins.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_creator_who_left_the_game_is_no_player() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Late(Duration::from_secs(55))).await;
        table.wait(MINUTE).await;
        table.test.app.games.program.game(&game).await.unwrap();
        let left = GameAccount { participants: vec![Address([9; 32])], ..table.chain().game(&game).unwrap() };
        table.chain().ledger.accounts.get_mut(&game).unwrap().data = left.encode();
        assert_eq!(round(&table, 1).await.len(), 2);
        assert!(join_of_the_creator(&table).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_saved_creation_is_sent_after_a_restart() {
        let table = table_for(ContractVersion::V0_2_0);
        let (game, prepared) = prepare(&table.test.app, &table.wish(GameType::Coinflip)).await.unwrap();
        assert!(table.payments().is_empty());
        assert!(round(&table, 1).await.is_empty());
        let sent = known(&table, &game);
        assert_eq!((sent.state, sent.attempts, sent.submission_lease_id), (CreationState::Submitted, 1, None));
        assert_eq!(sent.last_error.as_deref(), Some("the transaction is sent again"));
        assert_eq!(table.payments()[0].id(), prepared.signature);
        assert_eq!(round(&table, 2).await.len(), 0, "the next try is not due");
        assert_eq!(round(&table, 5).await.len(), 2);
        assert_eq!((row(&table, &game), table.payments().len()), (None, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_proof_that_could_not_start_goes_on_later() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        let first = known(&table, &game);
        table.wait(MINUTE).await;
        table.test.chain.rpc.on(|_, method, _| (method == "getBlock").then(|| Err(RpcError::http(502, "", None))));
        assert!(round(&table, 1).await.is_empty());
        let waiting = known(&table, &game);
        assert_eq!((waiting.recovery_checkpoint.as_ref(), waiting.replacement_count), (None, 0));
        assert_eq!(waiting.recovery_retry_not_before, Some(waiting.next_attempt_at));
        assert_eq!(waiting.transaction_signature, first.transaction_signature);
        assert_eq!(table.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_creation_that_nobody_sent_expires() {
        for placeholder in [Some(11), None] {
            let table = table_for(ContractVersion::V0_2_0);
            let mut wish = table.wish(GameType::Coinflip);
            wish.place.placeholder = placeholder;
            let (game, _) = prepare(&table.test.app, &wish).await.unwrap();
            table.wait(MINUTE + MINUTE).await;
            assert_eq!(round(&table, 1).await, [format!("failed in -100 Some(10) {placeholder:?}")]);
            assert_eq!((row(&table, &game), table.payments().len()), (None, 0));
            let again = create(&table.test.app, wish).await;
            assert!(matches!(again, Err(CreateError::Refused(_))), "the message has its answer: {again:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_creation_that_failed_on_the_chain_is_over_when_the_failure_is_final() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Fails(1300)).await;
        // The chat does not answer the first time.
        table.answers(|answers| answers.refusals = 1);
        assert!(round(&table, 1).await.is_empty());
        let failed = known(&table, &game);
        assert_eq!((failed.state, failed.creation_message_id), (CreationState::Failed, Some(11)));
        assert!(round(&table, 10).await.is_empty(), "the chat gets some time");
        assert_eq!(round(&table, 17).await, ["failed in -100 Some(10) Some(11)"]);
        assert_eq!(row(&table, &game), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_creation_that_provably_never_landed_gets_one_new_transaction() {
        let table = table_for(ContractVersion::V0_3_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        let first = known(&table, &game);
        table.wait(MINUTE).await;
        put_blocks(&table, &first, 25);
        // The proof takes two runs, and both together are one try for the chain.
        assert!(round(&table, 1).await.is_empty());
        let searching = known(&table, &game);
        assert!(searching.recovery_checkpoint.is_some());
        assert_eq!(searching.recovery_retry_not_before, Some(searching.next_attempt_at));
        assert_eq!(searching.transaction_signature, first.transaction_signature);
        assert!(round(&table, 5).await.is_empty());
        let second = known(&table, &game);
        assert_eq!((second.state, second.replacement_count), (CreationState::Submitted, 1));
        assert_ne!(second.transaction_signature, first.transaction_signature);
        assert_eq!(round(&table, 20).await.len(), 2);
        let ids: Vec<String> = table.payments().iter().map(|payment| payment.id()).collect();
        assert_eq!(ids, [first.transaction_signature, second.transaction_signature]);
        assert_eq!(table.chain().game(&game).unwrap().participants.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_creation_fails_after_its_second_transaction_or_after_its_time() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        table.wait(MINUTE).await;
        put_blocks(&table, &known(&table, &game), 0);
        table.chain().fates.push_back(Fate::Lost);
        assert!(round(&table, 1).await.is_empty());
        let second = known(&table, &game);
        assert_eq!(second.replacement_count, 1);
        table.wait(MINUTE + MINUTE).await;
        put_blocks(&table, &second, 0);
        assert_eq!(round(&table, 20).await, ["failed in -100 Some(10) Some(11)"]);
        assert_eq!((row(&table, &game), table.payments().len()), (None, 2));

        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        table.wait(MINUTE).await;
        put_blocks(&table, &known(&table, &game), 0);
        // The recovery was off until the game would have ended.
        let end = known(&table, &game).expires_at;
        recover_at(&table.test.app, end).unwrap();
        table.idle().await;
        assert_eq!(table.shown(), ["failed in -100 Some(20) Some(21)"]);
        assert_eq!((row(&table, &game), table.payments().len()), (None, 3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_second_broadcast_holds_the_lease_for_its_time() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        let path = table.test.dir.path().join("games.sqlite");
        let (ends, now) = (Arc::new(Mutex::new(Vec::new())), now_ms() + 1_000);
        let seen = ends.clone();
        table.test.chain.rpc.on(move |_, method, _| {
            if method == "sendTransaction" {
                let games = rusqlite::Connection::open(&path).unwrap();
                let lease = "SELECT submission_lease_expires_at FROM pending_game_creations";
                seen.lock().unwrap().push(games.query_row(lease, [], |row| row.get::<_, i64>(0)).unwrap());
            }
            None
        });
        recover_at(&table.test.app, now).unwrap();
        table.idle().await;
        assert_eq!(*ends.lock().unwrap(), [now + 120_000]);
        assert_eq!(known(&table, &game).submission_lease_id, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_service_that_asks_for_a_pause_gets_all_of_it() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        let time = now_ms() + 5_000;
        table.sql(&format!("UPDATE pending_game_creations SET recovery_retry_not_before = {time}"));
        let app = &table.test.app;
        assert!(attempt(app, &game, time - 1).await.is_ok());
        assert_eq!(table.payments().len(), 1);
        assert_eq!(attempt(app, &game, time).await.unwrap_err().to_string(), "the transaction is sent again");
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_transaction_needs_a_newer_blockhash() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        let old = known(&table, &game);
        let saved = saved_transaction(&old).unwrap();
        let lifetime = json!({ "blockhash": saved.blockhash, "lastValidBlockHeight": saved.last_valid_block_height });
        table.test.chain.rpc.on(move |_, method, _| {
            let answer = json!({ "context": { "slot": 1 }, "value": lifetime });
            (method == "getLatestBlockhash").then_some(Ok(answer))
        });
        let error = replace(&table.test.app, &old, &saved, now_ms()).await.unwrap_err();
        assert_eq!(error.to_string(), "the RPC has no newer blockhash");
        assert_eq!(known(&table, &game).transaction_signature, saved.signature);
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_tells_a_refusal_that_nobody_told() {
        for has_restart in [false, true] {
            let table = table_for(ContractVersion::V0_2_0);
            let app = &table.test.app;
            let wish = super::super::NewGame { amount: 1, ..table.wish(GameType::Coinflip) };
            assert!(create(app, wish).await.is_err());
            let day = 24 * 60 * 60;
            assert!(round(&table, day - 1).await.is_empty(), "the menu has time to tell it");
            let wait = if has_restart {
                resume_recovery(app).unwrap();
                0
            } else {
                day
            };
            assert_eq!(round(&table, wait).await, ["failed in -100 Some(10) Some(11)"]);
            assert_eq!(app.stores.games.all_creations().unwrap(), []);
            // The message that asked for the game got its answer.
            assert!(app.stores.games.has_creation_request("7", -100, 10).unwrap());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_refusal_waits_for_its_chat() {
        let table = table_for(ContractVersion::V0_2_0);
        let app = &table.test.app;
        let wish = super::super::NewGame { amount: 1, ..table.wish(GameType::Coinflip) };
        assert!(create(app, wish).await.is_err());
        table.answers(|answers| answers.refusals = 1);
        let day = 24 * 60 * 60;
        assert!(round(&table, day).await.is_empty(), "the message of the creation stays for the next try");
        assert_eq!(round(&table, day + 15).await, ["failed in -100 Some(10) Some(11)"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_chat_hears_about_a_failure_after_any_outage() {
        let table = table_for(ContractVersion::V0_2_0);
        let app = &table.test.app;
        let wish = super::super::NewGame { amount: 1, ..table.wish(GameType::Coinflip) };
        assert!(create(app, wish).await.is_err());
        resume_recovery(app).unwrap();
        for hours in [0, 2, 48] {
            table.answers(|answers| answers.refusals = 1);
            assert!(round(&table, hours * 60 * 60 + 1).await.is_empty());
        }
        assert_eq!(round(&table, 49 * 60 * 60).await, ["failed in -100 Some(10) Some(11)"]);
        assert_eq!(app.stores.games.all_creations().unwrap(), []);
    }

    #[tokio::test(start_paused = true)]
    async fn a_chat_hears_about_a_failure_without_the_message_before_it() {
        // The bot deletes the message after a while, and a supergroup numbers its messages anew.
        for is_moved in [false, true] {
            let table = table_for(ContractVersion::V0_2_0);
            let games = &table.test.app.stores.games;
            let wish = table.wish(GameType::Coinflip);
            let expected = if is_moved {
                let refused = super::super::NewGame { amount: 1, ..wish };
                assert!(create(&table.test.app, refused).await.is_err());
                games.migrate_chat(-100, -200, now_ms()).unwrap();
                "failed in -200 None None"
            } else {
                unclear(&table, wish, Fate::Lost).await;
                assert_eq!(round(&table, 181).await, ["delayed in -100 Some(10) Some(11)"]);
                table.sql("UPDATE pending_game_creations SET state = 'failed', next_attempt_at = 0");
                "failed in -100 Some(10) None"
            };
            let day = 24 * 60 * 60;
            table.answers(|answers| answers.refusals = 1);
            assert!(round(&table, day).await.is_empty(), "the chat does not answer");
            assert_eq!(round(&table, day + 15).await, [expected]);
            assert_eq!(games.all_creations().unwrap(), []);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_failure_is_no_news_after_two_days() {
        for (age, expected) in [(47, 1), (49, 0)] {
            let table = table_for(ContractVersion::V0_2_0);
            let refused = super::super::NewGame { amount: 1, ..table.wish(GameType::Coinflip) };
            assert!(create(&table.test.app, refused).await.is_err());
            table.sql("UPDATE pending_game_creations SET creation_message_id = NULL");
            assert_eq!(round(&table, age * 60 * 60).await.len(), expected);
            assert_eq!(table.test.app.stores.games.all_creations().unwrap().len(), 1 - expected);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_creation_without_a_usable_address_changes_nothing() {
        let table = table_for(ContractVersion::V0_2_0);
        prepare(&table.test.app, &table.wish(GameType::Coinflip)).await.unwrap();
        table.sql("PRAGMA foreign_keys = OFF; UPDATE pending_game_creations SET game_address = 'x'");
        assert!(round(&table, 1).await.is_empty());
        assert!(table.payments().is_empty());
        assert_eq!(table.test.app.stores.games.creation("x").unwrap().unwrap().attempts, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_start_does_not_wait_for_the_pause_of_a_creation() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        assert!(round(&table, 1).await.is_empty());
        let app = &table.test.app;
        let waiting = known(&table, &game);
        assert!(waiting.next_attempt_at > now_ms());
        recover(app.clone()).await.unwrap();
        table.idle().await;
        assert_eq!(known(&table, &game), waiting);
        resume_recovery(app).unwrap();
        assert!(known(&table, &game).next_attempt_at <= now_ms());
        recover(app.clone()).await.unwrap();
        table.idle().await;
        assert_eq!(known(&table, &game).attempts, waiting.attempts + 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unclear_creation_leaves_the_chat_after_3_minutes_and_stops_after_15() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Lost).await;
        table.wait(MINUTE).await;
        // The model chain has no block with the old blockhash, so nothing is proven.
        assert!(round(&table, 1).await.is_empty());
        let reason = known(&table, &game).last_error;
        assert_eq!(reason.as_deref(), Some("nobody can prove that the old transaction is absent"));
        table.answers(|answers| answers.refusals = 1);
        assert!(round(&table, 181).await.is_empty());
        assert_eq!(known(&table, &game).creation_message_id, Some(11), "the chat did not answer");
        assert_eq!(round(&table, 181 + 120).await, ["delayed in -100 Some(10) Some(11)"]);
        let waiting = known(&table, &game);
        assert_eq!((waiting.creation_message_id, waiting.recovery_paused_at), (None, None));
        assert!(round(&table, 1_000).await.is_empty());
        let paused = known(&table, &game);
        assert_eq!(paused.last_error.as_deref(), Some("the time of the recovery is over, an operator has to look"));
        assert!(paused.recovery_paused_at.is_some());
        resume_recovery(&table.test.app).unwrap();
        assert!(attempt(&table.test.app, &game, now_ms() + 2_000_000).await.is_ok());
        assert_eq!(known(&table, &game), paused, "a restart does not renew the time");
        assert_eq!(table.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_ended_before_its_chat_saw_it_shows_both() {
        for has_winner in [true, false] {
            let table = table_for(ContractVersion::V0_2_0);
            let mut wish = table.wish(GameType::Coinflip);
            wish.max_players = 2;
            let game = unclear(&table, wish, Fate::Late(Duration::from_secs(50))).await;
            table.wait(MINUTE).await;
            assert_eq!(known(&table, &game).state, CreationState::Unknown);
            assert!(table.test.app.games.program.game(&game).await.unwrap().is_some());
            let end = if has_winner {
                table.join_outside(&game, &table.stranger("bob"));
                let (winner, _) = table.chain().settle(&game).unwrap();
                let winner = if winner == table.test.app.wallet.address(7).unwrap() { "7" } else { "stranger" };
                format!("{winner} won 9.8 of [7 stranger]/2 for 10")
            } else {
                table.wait(Duration::from_secs(600)).await;
                let account = table.chain().game(&game).unwrap();
                assert!(super::super::settle::give_back(&table.test.app, &game, &account, &Shutdown::new())
                    .await
                    .unwrap());
                "cancelled []/2 for 0".into()
            };
            let created = if has_winner { "[7 stranger]/2 for 10" } else { "[]/2 for 0" };
            let created = format!("created {created} in -100 Some(10) Some(11)");
            assert_eq!(round(&table, 1).await, [created, end]);
            assert_eq!(row(&table, &game), None);
            let saved = table.test.app.stores.games.game(&game.to_base58()).unwrap().unwrap();
            assert_eq!(saved.status, GameStatus::Completed);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_landed_creation_waits_for_an_rpc_with_its_game() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Late(Duration::from_secs(50))).await;
        table.wait(MINUTE).await;
        assert!(table.test.app.games.program.game(&game).await.unwrap().is_some());
        let account = table.chain().ledger.accounts.remove(&game).unwrap();
        assert!(round(&table, 1).await.is_empty());
        let reason = known(&table, &game).last_error;
        assert_eq!(reason.as_deref(), Some("the creation landed, but no RPC has its game yet"));
        table.chain().ledger.accounts.insert(game, account);
        assert_eq!(round(&table, 5).await.len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_the_database_knows_as_finished_is_shown_as_such() {
        let table = table_for(ContractVersion::V0_2_0);
        let (game, _) = prepare(&table.test.app, &table.wish(GameType::Coinflip)).await.unwrap();
        let (games, address) = (&table.test.app.stores.games, game.to_base58());
        games
            .save_game(&NewGame {
                game_address: &address,
                creator_telegram_id: "7",
                amount: 5 * ONE,
                game_type: "coinflip",
                max_players: Some(3),
                ..NewGame::default()
            })
            .unwrap();
        games.complete_game(&address, "cancelled", 1, None).unwrap();
        assert_eq!(round(&table, 1).await, ["created []/3 for 0 in -100 Some(10) Some(11)"]);
        assert_eq!(games.game(&address).unwrap().unwrap().chat_id, Some(-100));
        assert_eq!(row(&table, &game), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_chat_that_does_not_answer_gets_its_game_later() {
        let table = table_for(ContractVersion::V0_2_0);
        table.answers(|answers| answers.refusals = 1);
        let created = create(&table.test.app, table.wish(GameType::Coinflip)).await;
        let Err(CreateError::Pending { game, .. }) = created else { panic!("{created:?}") };
        assert_eq!(known(&table, &game).state, CreationState::Confirmed);
        // The announcement gets no second try.
        table.answers(|answers| assert_eq!(answers.refusals, 0));
        assert_eq!(round(&table, 1).await.len(), 2);
        assert_eq!(row(&table, &game), None);
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_does_not_touch_games_in_progress_or_rows_that_wait() {
        let table = table_for(ContractVersion::V0_2_0);
        let app = &table.test.app;
        let (game, prepared) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        let before = known(&table, &game);
        let turn = progress::turn(app, &game).await;
        assert!(round(&table, 1).await.is_empty());
        assert_eq!(known(&table, &game), before);
        drop(turn);
        let (address, now) = (game.to_base58(), now_ms());
        app.stores
            .games
            .schedule_recovery(&address, &prepared.signature, "wait", now, Some(now + 60_000), now)
            .unwrap();
        let waiting = known(&table, &game);
        assert!(round(&table, 1).await.is_empty());
        assert_eq!(known(&table, &game), waiting);
        assert!(table.payments().is_empty());
        // A game that somebody finished meanwhile is no error.
        app.stores.games.clear_creation(&address).unwrap();
        assert!(attempt(app, &game, now).await.is_ok());
        assert!(postpone(app, &game, &anyhow::anyhow!("late"), now).await.is_ok());
        recover(app.clone()).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn finished_rows_end_as_their_state_says() {
        let table = table_for(ContractVersion::V0_2_0);
        let (app, games) = (&table.test.app, &table.test.app.stores.games);
        let (game, _) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        mark(app, &known(&table, &game), &NOT_DELIVERED, CreationState::Delivered).unwrap();
        let again = mark(app, &known(&table, &game), &NOT_DELIVERED, CreationState::Confirmed);
        assert_eq!(again.unwrap_err().to_string(), "the creation changed meanwhile");
        assert!(round(&table, 1).await.is_empty(), "the chat has the game");
        assert_eq!(row(&table, &game), None);

        let (game, _) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        let address = game.to_base58();
        assert!(games.resolve_creation(&address, CreationState::Prepared, "absent", "admin", now_ms()).unwrap());
        assert_eq!(round(&table, 1).await, ["failed in -100 Some(20) Some(21)"]);
        let decided = known(&table, &game);
        assert_eq!((decided.resolved_by.as_deref(), decided.creation_message_id), (Some("admin"), None));
        assert!(round(&table, 100).await.is_empty());
        assert_eq!(known(&table, &game), decided, "the decision stays as a record");
    }

    #[tokio::test(start_paused = true)]
    async fn a_row_without_its_transaction_waits_for_an_operator() {
        let table = table_for(ContractVersion::V0_2_0);
        let (game, _) = prepare(&table.test.app, &table.wish(GameType::Coinflip)).await.unwrap();
        let old = PendingCreation { signed_transaction_base64: None, ..known(&table, &game) };
        let error = send_or_replace(&table.test.app, &game, &old, now_ms()).await.unwrap_err();
        assert_eq!(error.to_string(), "the outcome of the transaction is unknown");
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_transaction_is_not_sent_again() {
        let table = table_for(ContractVersion::V0_2_0);
        let app = &table.test.app;
        let (game, prepared) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        let address = game.to_base58();
        table.test.chain.rpc.on(|_, method, _| {
            (method == "sendTransaction").then(|| Err(timba_runtime::solana::rpc::RpcError::http(500, "", None)))
        });
        assert!(send_again(app, &address, &prepared, now_ms()).await.is_err());
        assert_eq!(known(&table, &game).state, CreationState::Unknown);
        let now = now_ms();
        app.stores.games.claim_submission(&address, "another", now + LEASE_MS, None, now).unwrap();
        let error = send_again(app, &address, &prepared, now).await.unwrap_err();
        assert!(error.to_string().starts_with("another sender has the transaction"), "{error}");
        table.wait(MINUTE + MINUTE).await;
        let error = send_again(app, &address, &prepared, now).await.unwrap_err();
        assert_eq!(error.to_string(), "the transaction is too old to send");
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_game_that_the_creator_chose_is_delivered() {
        let table = table_for(ContractVersion::V0_2_0);
        let game = unclear(&table, table.wish(GameType::Coinflip), Fate::Late(Duration::from_secs(50))).await;
        table.wait(MINUTE).await;
        let app = &table.test.app;
        let account = app.games.program.game(&game).await.unwrap().unwrap();
        let row = known(&table, &game);
        assert!(check(app, &row, &account).is_ok());
        let old = PendingCreation {
            amount: 0,
            max_players: 0,
            min_players: 0,
            timeout_seconds: 0,
            is_private: None,
            ..row.clone()
        };
        assert!(check(app, &old, &account).is_ok(), "old rows do not have everything");
        let changed = |change: fn(&mut PendingCreation)| {
            let mut other = row.clone();
            change(&mut other);
            other
        };
        for (field, other) in [
            ("creator", changed(|row| row.creator_telegram_id = "8".into())),
            ("token", changed(|row| row.token_mint = "other".into())),
            ("type", changed(|row| row.game_type = "giveaway".into())),
            ("amount", changed(|row| row.amount += 1)),
            ("most players", changed(|row| row.max_players += 1)),
            ("fewest players", changed(|row| row.min_players += 1)),
            ("time limit", changed(|row| row.timeout_seconds += 1)),
            ("privacy", changed(|row| row.is_private = Some(true))),
        ] {
            let error = deliver(app, &game, &other, &account).await.unwrap_err();
            assert_eq!(error.to_string(), format!("the {field} of game {game} is not what its creator chose"));
        }
        assert_eq!(known(&table, &game), row);
        assert!(table.shown().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_pauses_grow() {
        let table = table_for(ContractVersion::V0_2_0);
        let (game, _) = prepare(&table.test.app, &table.wish(GameType::Coinflip)).await.unwrap();
        let row = PendingCreation { created_at: 0, transaction_prepared_at: None, ..known(&table, &game) };
        assert_eq!((pause(&row, 179_999), pause(&row, 180_000)), (3_000, 30_000));
        let replaced = PendingCreation { transaction_prepared_at: Some(100_000), ..row.clone() };
        assert_eq!((pause(&replaced, 279_999), pause(&replaced, 280_000)), (3_000, 30_000));
        let after = |attempts| pause(&PendingCreation { attempts, ..row.clone() }, 200_000) / 1_000;
        assert_eq!([1, 2, 3, 4, 5, 6, 99].map(after), [60, 120, 240, 480, 900, 900, 900]);
        for state in [CreationState::Confirmed, CreationState::Delivered, CreationState::Failed] {
            assert_eq!(pause(&PendingCreation { state, attempts: 9, ..row.clone() }, 0), 15_000);
        }
    }
}
