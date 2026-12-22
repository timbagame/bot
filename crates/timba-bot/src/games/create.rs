//! New games.
//!
//! The oracle signs each creation, so its transaction is made once and saved before it is sent.
//! After that only the chain can say that there is no game: see `recovery.rs`.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::contracts::GameType;
use timba_protocol::{Address, Instruction};
use timba_runtime::error;
use timba_runtime::solana::Keypair;
use timba_runtime::time::now_ms;

use super::funds::{self, Needs, Shortage};
use super::program::Refusal;
use super::{progress, recovery, Commitment, CreateError, GameTerms, GameView, NewGame, OracleError, PolicyProblem};
use crate::app::App;
use crate::error::GENERIC_ERROR;
use crate::format::duration;
use crate::store::games::{Claim, CreationState, CreationUpdate, NewCreation};
use crate::store::StoreError;
use crate::wallet::{GameTransaction, PaymentProblem, Prepared, WalletError};

/// How long one sender owns the transaction. A sender that crashed loses it after this time.
pub(super) const LEASE_MS: i64 = 120_000;
/// Recovery leaves a refused creation for so long to the menu that tells the reason, because the
/// menu can wait for Telegram. After a start, recovery tells it at once.
const TELLING_MS: i64 = 24 * 60 * 60 * 1000;
const ACCOUNT_WAITS: [Duration; 5] = [
    Duration::ZERO,
    Duration::from_millis(400),
    Duration::from_millis(800),
    Duration::from_millis(1_600),
    Duration::from_millis(3_200),
];

/// The smallest amount for a game with this token, in base units: from the contract for version
/// 0.2.0, and from the oracle for newer ones.
pub async fn minimum(app: &Arc<App>, mint: &Address) -> Result<u64, PolicyProblem> {
    if app.games.program.version().capabilities().oracle_token_policy {
        return Ok(app.games.oracle.token_policy(mint, None).await?.minimum);
    }
    match app.games.program.game_token(mint).await {
        Ok(Some(token)) if token.enabled => Ok(token.min_amount),
        Ok(Some(_)) => Err(PolicyProblem::Disabled),
        Ok(None) => Err(PolicyProblem::Unsupported),
        Err(error) => {
            error!("The rules for {mint} are not readable: {error}");
            Err(PolicyProblem::Unavailable)
        }
    }
}

/// Creates a game and shows it in its chat with [`GameEvent::Created`](super::GameEvent::Created).
///
/// The amount and the numbers of players must fit the rules of the menu. This function checks the
/// limits of the user, the rules of the oracle and the balances.
pub async fn create(app: &Arc<App>, game: NewGame) -> Result<GameView, CreateError> {
    // The limits and the balances of a user count for one new game after another.
    let turn = app.games.order.enqueue(format!("creator {}", game.creator.telegram_id));
    let bot = app.clone();
    let work = async move {
        turn.ready().await;
        create_now(&bot, &game).await
    };
    let result = app.tasks.run("create a game", work).await;
    result.unwrap_or_else(|| Err(CreateError::Refused(GENERIC_ERROR.into())))
}

/// The creator read why [`create`] made no game. Now the same message can ask for a game again,
/// for example with the button of its menu.
pub fn refusal_told(app: &App, creator: u64, chat_id: i64, request: i32) -> anyhow::Result<()> {
    app.stores.games.forget_refused_request(&creator.to_string(), chat_id, request)?;
    Ok(())
}

/// The creator could not read why [`create`] made no game: recovery tells it now, and tries again
/// until the chat has it. Returns `false` when the creation ended before anything was saved.
pub fn refusal_untold(app: &App, creator: u64, chat_id: i64, request: i32) -> anyhow::Result<bool> {
    Ok(app.stores.games.report_refused_request(&creator.to_string(), chat_id, request, now_ms())?)
}

async fn create_now(app: &Arc<App>, game: &NewGame) -> Result<GameView, CreateError> {
    let (address, prepared) = prepare(app, game).await.map_err(|error| {
        error!("❌ User {} gets no {}: {error:#}", game.creator.telegram_id, game.kind.name());
        error.downcast().unwrap_or_else(|_| CreateError::Refused(GENERIC_ERROR.into()))
    })?;
    // Events of the program about this game wait until the chat has it.
    let _turn = progress::turn(app, &address).await;
    submit(app, &address, &prepared).await.map_err(|failure| match failure {
        Failure::NotSent(error) => {
            error!("❌ No RPC took the creation of game {address}: {error}");
            not_sent(app, &error)
        }
        Failure::Unclear(error) => {
            let signature = prepared.signature;
            error!("The creation {signature} of game {address} goes to recovery: {error:#}");
            CreateError::Pending { game: address, signature }
        }
    })
}

fn not_sent(app: &App, error: &WalletError) -> CreateError {
    let is_poor = Refusal::of(error) == Some(Refusal::NotEnoughTokens);
    let problem = if is_poor { PaymentProblem::NotEnoughTokens } else { error.problem() };
    let text = problem.text(&app.wallet.last_fee_budget());
    match problem {
        PaymentProblem::MissingSol { .. }
        | PaymentProblem::NotEnoughSolForFees
        | PaymentProblem::NotEnoughSolForRent
        | PaymentProblem::NotEnoughTokens => CreateError::NotEnough(text),
        _ => CreateError::Refused(text),
    }
}

fn refused(text: &str) -> CreateError {
    CreateError::Refused(text.into())
}

fn already_submitted() -> CreateError {
    refused("This game request has already been submitted.")
}

fn check_limits(app: &App, game: &NewGame, now: i64) -> anyhow::Result<()> {
    let (games, limits) = (&app.stores.games, &app.config.limits);
    let creator = game.creator.telegram_id.to_string();
    if let Some(request) = game.place.request {
        if games.has_creation_request(&creator, game.place.chat_id, request)? {
            return Err(already_submitted().into());
        }
    }
    let (active, most) = (games.count_active_games_by_creator(&creator)? as usize, limits.active_games);
    if active >= most {
        return Err(CreateError::TooMany(format!("Active game limit reached. You currently have {active} active games (maximum {most}). Finish or cancel an existing game before creating a new one.")).into());
    }
    let window = limits.new_games_window;
    let since = now.saturating_sub(i64::try_from(window.as_millis())?);
    let (recent, most) = (games.count_recent_games_by_creator(&creator, since)? as usize, limits.new_games);
    if recent >= most {
        let (s, window) = (if recent == 1 { "" } else { "s" }, duration(i64::try_from(window.as_secs())?));
        return Err(CreateError::TooFast(format!("Game creation rate limit reached. You have {recent} game creation{s} in the last {window} (maximum {most}). Please wait before creating a new game.")).into());
    }
    Ok(())
}

fn oracle_refusal(error: OracleError) -> anyhow::Error {
    match error {
        OracleError::Policy(problem) => refused(problem.text()).into(),
        error => error.into(),
    }
}

/// Everything before the first broadcast. After an error there is no game, and there never will
/// be one. Returns the address of the game and its saved transaction.
pub(super) async fn prepare(app: &Arc<App>, game: &NewGame) -> anyhow::Result<(Address, Prepared)> {
    let (games, wallet, program, oracle) = (&app.stores.games, &app.wallet, &app.games.program, &app.games.oracle);
    check_limits(app, game, now_ms())?;
    if program.version().capabilities().oracle_token_policy {
        let policy = oracle.token_policy(&game.token.mint, Some(game.amount)).await;
        policy.map_err(|problem| refused(problem.text()))?;
    }
    let key = wallet.signer(game.creator.telegram_id)?;
    let (creator, owner) = (key.address(), game.creator.telegram_id.to_string());
    let (deposit, reserve, fees) =
        tokio::join!(program.game_deposit(game.max_players), program.wallet_reserve(), wallet.fee_budget());
    let lamports = deposit?.saturating_add(reserve?).saturating_add(fees.game);
    let needs = Needs { key: &key, token: &game.token, stake: game.amount, lamports };
    funds::secure(app, &needs).await.map_err(|shortage| not_enough(shortage, game))?;
    games.save_player(&creator.to_base58(), &owner, game.creator.name.as_deref())?;

    if !oracle.is_healthy().await {
        return Err(refused("❌ Oracle service is unavailable. Please try again later.").into());
    }
    let commitment = oracle.commit().await.map_err(oracle_refusal)?;
    let address = commitment.game.to_base58();
    // Before the transaction exists, so that the game is never on the chain without it.
    if !game.challenge.is_empty() {
        games.save_challenge(&address, &game.challenge, now_ms())?;
    }
    let terms = game.terms();
    let instructions = instructions(app, &key, &terms, &commitment).await?;
    let transaction = GameTransaction::new(&key, &instructions, wallet.blockhash().await?)?;
    let signed = oracle.sign_creation(&transaction.wire()).await.map_err(oracle_refusal)?;
    let prepared = transaction.finalize(&key, &signed)?;
    save(app, game, &terms, &address, &prepared)?;
    Ok((commitment.game, prepared))
}

fn not_enough(shortage: Shortage, game: &NewGame) -> anyhow::Error {
    match shortage.creation_text(&game.token, game.amount) {
        Some(text) => CreateError::NotEnough(text).into(),
        None => shortage.into(),
    }
}

/// The creator of a coinflip also joins it, in the same transaction.
async fn instructions(
    app: &App,
    key: &Arc<Keypair>,
    terms: &GameTerms,
    commitment: &Commitment,
) -> Result<Vec<Instruction>, WalletError> {
    let (program, creator, mint) = (&app.games.program, key.address(), &terms.mint);
    let mut instructions: Vec<Instruction> = program.open_vault(&creator, mint).into_iter().collect();
    instructions.push(program.create(&creator, terms, commitment));
    if terms.kind == GameType::Coinflip {
        // The oracle signs the creation, which also approves the player of a private game.
        let operator = terms.is_private.then_some(commitment.operator);
        instructions.extend(app.wallet.token_seat(&creator, mint, &creator).await?.create);
        instructions.push(program.join(&commitment.game, &creator, mint, operator));
    }
    Ok(instructions)
}

/// Saves the signed transaction before anybody sends it.
fn save(app: &App, game: &NewGame, terms: &GameTerms, address: &str, prepared: &Prepared) -> anyhow::Result<()> {
    let now = now_ms();
    let timeout_seconds = i64::try_from(terms.timeout_seconds)?;
    let creation = NewCreation {
        game_address: address,
        creator_telegram_id: &game.creator.telegram_id.to_string(),
        creator_display_name: None,
        amount: terms.amount,
        game_type: terms.kind.name(),
        token_mint: &terms.mint.to_base58(),
        token_ticker: &game.token.ticker,
        max_players: terms.max_players,
        min_players: terms.min_players,
        chat_id: game.place.chat_id,
        timeout_seconds,
        expires_at: game.asked_at.clamp(0, now).saturating_add(timeout_seconds.saturating_mul(1000)),
        is_private: terms.is_private,
        transaction_signature: &prepared.signature,
        transaction_blockhash: &prepared.blockhash,
        last_valid_block_height: prepared.last_valid_block_height,
        signed_transaction_base64: &prepared.wire,
        reply_to_message_id: game.place.request,
        creation_message_id: game.place.placeholder,
    };
    match app.stores.games.prepare_creation(&creation, now) {
        // Only the request can be there already: the oracle gives each game its own address.
        Err(StoreError::Refused(_)) => Err(already_submitted().into()),
        saved => Ok(saved?),
    }
}

enum Failure {
    /// No RPC took the transaction, so there is no game.
    NotSent(WalletError),
    /// Recovery finds out what happened.
    Unclear(anyhow::Error),
}

impl<E: Into<anyhow::Error>> From<E> for Failure {
    fn from(error: E) -> Self {
        Self::Unclear(error.into())
    }
}

/// Sends a saved creation for the first time, and shows the game.
async fn submit(app: &Arc<App>, game: &Address, prepared: &Prepared) -> Result<GameView, Failure> {
    let (address, games) = (game.to_base58(), &app.stores.games);
    let (lease, now) = (hex::encode(rand::random::<[u8; 16]>()), now_ms());
    let claim = games.claim_submission(&address, &lease, now + LEASE_MS, Some(&prepared.signature), now)?;
    if claim != Claim::Acquired {
        return Err(anyhow::anyhow!("another sender has the transaction: {claim:?}").into());
    }
    match app.wallet.send(prepared).await {
        Ok(()) => drop(games.finish_submission(&address, &lease, CreationState::Submitted, None, now_ms())?),
        Err(refusal @ WalletError::Refused { .. }) => {
            // The row stays until the creator knows, see `refusal_told`.
            let (reason, now) = (refusal.to_string(), now_ms());
            let is_over = games.refuse_submission(&address, &lease, &reason, now + TELLING_MS, now)?;
            return Err(if is_over { Failure::NotSent(refusal) } else { refusal.into() });
        }
        Err(unclear) => {
            let reason = unclear.to_string();
            games.finish_submission(&address, &lease, CreationState::Unknown, Some(&reason), now_ms())?;
        }
    }
    if let Err(error) = app.wallet.confirm(prepared).await {
        // Also after a failure on the chain: a fork can still undo it until it is finalized.
        let update = CreationUpdate {
            from: &[CreationState::Submitted, CreationState::Unknown],
            to: CreationState::Unknown,
            error: Some(&error.to_string()),
            lease_id: None,
            release_lease: false,
            expected_signature: Some(&prepared.signature),
        };
        games.update_creation(&address, &update, now_ms())?;
        return Err(error.into());
    }
    for wait in ACCOUNT_WAITS {
        tokio::time::sleep(wait).await;
        if let Some(account) = app.games.program.game(game).await? {
            let creation = games.creation(&address)?.ok_or_else(|| anyhow::anyhow!("the creation is gone"))?;
            return Ok(recovery::deliver(app, game, &creation, &account).await?);
        }
    }
    Err(anyhow::anyhow!("the RPC does not have the new game yet").into())
}

#[cfg(test)]
mod tests {
    use timba_protocol::contracts::ContractVersion;
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{table, table_with, Fate, Table, ONE, SOL, TIMBA};
    use super::super::{ChallengedPlayer, Stage};
    use super::*;
    use crate::store::games::GameStatus;

    const BOTH: [ContractVersion; 2] = [ContractVersion::V0_2_0, ContractVersion::V0_3_0];

    fn text(result: Result<GameView, CreateError>) -> String {
        result.unwrap_err().to_string()
    }

    /// The state of the only creation in the database.
    fn state(table: &Table) -> Option<CreationState> {
        let rows = table.test.app.stores.games.all_creations().unwrap();
        assert!(rows.len() < 2);
        rows.first().map(|row| row.state)
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_game_is_on_the_chain_in_its_chat_and_in_the_database() {
        for (version, kind) in BOTH.into_iter().flat_map(|v| [(v, GameType::Coinflip), (v, GameType::Giveaway)]) {
            let table = table_with(version, |_| ());
            let (app, creator) = (&table.test.app, table.user(7, SOL, 9 * ONE));
            let wish = table.wish(kind);
            let game = create(app, wish.clone()).await.unwrap();
            let (players, listed) = match kind {
                GameType::Coinflip => (vec![creator], "[7]"),
                GameType::Giveaway => (Vec::new(), "[]"),
            };
            assert_eq!(table.tokens(&creator, &TIMBA), 4 * ONE);
            let account = table.chain().game(&game.address).unwrap();
            assert_eq!((account.creator, account.participants.clone()), (creator, players.clone()));
            assert_eq!((game.kind, game.amount, game.pot), (kind, 5 * ONE, 5 * ONE));
            assert_eq!((game.min_players, game.max_players, game.is_private), (2, 3, false));
            assert_eq!((game.expires_at - game.created_at, game.chat_id), (600_000, Some(-100)));
            assert_eq!((&game.stage, &game.token), (&Stage::Open, &wish.token));
            assert_eq!(game.creator.as_ref().unwrap().telegram_id, Some(7));
            let created = format!("created {listed}/3 for 5 in -100 Some(10) Some(11)");
            assert_eq!(table.shown(), [created, format!("announced {listed}/3 for 5")]);

            let (games, address) = (&app.stores.games, game.address.to_base58());
            let row = games.game(&address).unwrap().unwrap();
            assert_eq!(
                (row.status, row.creator_telegram_id.as_str(), row.chat_id),
                (GameStatus::Active, "7", Some(-100))
            );
            assert_eq!((row.expires_at, row.created_at), (Some(game.expires_at), game.created_at));
            assert_eq!(progress::known_players(app, &address).unwrap(), players);
            assert_eq!(games.is_participant(&address, "7").unwrap(), kind == GameType::Coinflip);
            assert_eq!(games.last_slot(&address).unwrap().0, Some(account.last_slot.to_string()));
            assert_eq!(games.player_display_name("7").unwrap().as_deref(), Some("@alice"));
            assert_eq!(state(&table), None, "nothing is left for the recovery");
            assert_eq!(app.games.busy(), 0);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn private_games_and_challenges_have_no_announcement() {
        for version in BOTH {
            let table = table_with(version, |_| ());
            table.user(7, SOL, 90 * ONE);
            let rival = ChallengedPlayer { telegram_id: "8".into(), display_name: "@bob".into() };
            let private = NewGame { is_private: true, ..table.wish(GameType::Coinflip) };
            let challenge = NewGame { challenge: vec![rival.clone()], ..table.wish(GameType::Coinflip) };
            for wish in [private, challenge.clone()] {
                let game = create(&table.test.app, wish.clone()).await.unwrap();
                assert!(game.is_private && table.chain().game(&game.address).unwrap().is_private);
                assert_eq!((game.players.len(), &game.challenge), (1, &wish.challenge));
            }
            let shown = table.shown();
            assert!(shown.len() == 2 && shown.iter().all(|event| event.starts_with("created [7]/3")), "{shown:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn one_message_creates_one_game() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let wish = table.wish(GameType::Coinflip);
        table.play(wish.clone()).await;
        assert_eq!(text(create(&table.test.app, wish.clone()).await), "This game request has already been submitted.");
        // The database has the last word, for example when two bots run.
        let terms = wish.terms();
        let prepared = Prepared {
            signature: "signature".into(),
            wire: "wire".into(),
            blockhash: "hash".into(),
            last_valid_block_height: 1,
        };
        let error = save(&table.test.app, &wish, &terms, "another game", &prepared).unwrap_err();
        assert_eq!(error.to_string(), "This game request has already been submitted.");
        assert_eq!(table.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_user_cannot_have_too_many_games_or_make_them_too_fast() {
        let table = table_with(ContractVersion::V0_2_0, |config| config.limits.active_games = 1);
        table.user(7, SOL, 90 * ONE);
        let app = &table.test.app;
        // The second one waits for the first one, and then sees it.
        let (first, second) =
            tokio::join!(create(app, table.wish(GameType::Coinflip)), create(app, table.wish(GameType::Coinflip)));
        assert!(first.is_ok());
        let limit = "Active game limit reached. You currently have 1 active games (maximum 1). Finish or cancel an existing game before creating a new one.";
        assert_eq!(second, Err(CreateError::TooMany(limit.into())));

        for (most, count) in [(1, "1 game creation"), (2, "2 game creations")] {
            let table = table_with(ContractVersion::V0_2_0, |config| config.limits.new_games = most);
            table.user(7, SOL, 90 * ONE);
            for _ in 0..most {
                table.play(table.wish(GameType::Coinflip)).await;
            }
            let limit = format!("Game creation rate limit reached. You have {count} in the last 1m (maximum {most}). Please wait before creating a new game.");
            let refused = create(&table.test.app, table.wish(GameType::Coinflip)).await;
            assert_eq!(refused, Err(CreateError::TooFast(limit)));
            let old = now_ms() + 61_000;
            let mut wish = table.wish(GameType::Coinflip);
            assert!(check_limits(&table.test.app, &wish, old).is_ok());
            wish.place.request = None;
            assert!(check_limits(&table.test.app, &wish, old).is_ok());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_rules_for_a_token_come_from_the_contract_or_from_the_oracle() {
        const OTHER: Address = Address([9; 32]);
        for version in BOTH {
            let table = table_with(version, |_| ());
            let app = &table.test.app;
            assert_eq!(minimum(app, &TIMBA).await, Ok(ONE));
            assert_eq!(minimum(app, &OTHER).await, Err(PolicyProblem::Unsupported));
            table.chain().policies = vec![(TIMBA, false, ONE)];
            table.chain().ledger.put_game_token(&TIMBA, ONE, false).unwrap();
            table.wait(Duration::from_secs(600)).await;
            assert_eq!(minimum(app, &TIMBA).await, Err(PolicyProblem::Disabled));
        }
        let table = table();
        table
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "getAccountInfo").then(|| Err(RpcError::http(500, "", None))));
        assert_eq!(minimum(&table.test.app, &TIMBA).await, Err(PolicyProblem::Unavailable));
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_sent_when_something_is_missing() {
        let table = table_with(ContractVersion::V0_3_0, |_| ());
        let app = &table.test.app;
        table.user(7, SOL, 9 * ONE);
        let small = NewGame { amount: ONE - 1, ..table.wish(GameType::Coinflip) };
        let problem = "❌ The game amount is below the current minimum for this token.";
        assert_eq!(create(app, small).await, Err(CreateError::Refused(problem.into())));

        let large = NewGame { amount: 10 * ONE, ..table.wish(GameType::Coinflip) };
        let problem = "❌ Not enough TIMBA. You have 9 but need 10. Add more TIMBA or lower the amount and try again.";
        assert_eq!(create(app, large).await, Err(CreateError::NotEnough(problem.into())));

        table.test.http.json("https://oracle.example/health", 200, serde_json::json!({ "status": "down" }));
        let problem = "❌ Oracle service is unavailable. Please try again later.";
        assert_eq!(create(app, table.wish(GameType::Coinflip)).await, Err(CreateError::Refused(problem.into())));
        assert!(table.payments().is_empty() && table.shown().is_empty() && state(&table).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_request_can_ask_again_once_its_creator_knows() {
        let table = table();
        table.user(7, SOL, 9 * ONE);
        let (app, wish) = (&table.test.app, table.wish(GameType::Coinflip));
        let small = NewGame { amount: ONE - 1, ..wish.clone() };
        let refused = create(app, small).await;
        assert!(matches!(refused, Err(CreateError::Refused(_))), "{refused:?}");
        assert_eq!((state(&table), table.shown().len()), (Some(CreationState::Failed), 0));
        assert_eq!(text(create(app, wish.clone()).await), "This game request has already been submitted.");
        let request = wish.place.request.unwrap();
        refusal_told(app, 7, wish.place.chat_id, request).unwrap();
        assert_eq!(state(&table), None);
        table.play(wish.clone()).await;
        // A game that exists keeps its request.
        refusal_told(app, 7, wish.place.chat_id, request).unwrap();
        assert_eq!(text(create(app, wish).await), "This game request has already been submitted.");
        assert_eq!(table.payments().len(), 2, "the refused one and the game");
    }

    #[tokio::test(start_paused = true)]
    async fn a_refusal_says_what_is_missing() {
        let table = table();
        table.user(7, SOL, 9 * ONE);

        // The wallet had enough before, and spent it meanwhile.
        let wish = table.wish(GameType::Coinflip);
        let (address, prepared) = prepare(&table.test.app, &wish).await.unwrap();
        table.user(7, SOL, ONE);
        let Err(Failure::NotSent(error)) = submit(&table.test.app, &address, &prepared).await else { panic!("sent") };
        let problem = "💰 Not enough tokens\nCheck your balance with /balance and top up before trying again.";
        assert_eq!(not_sent(&table.test.app, &error), CreateError::NotEnough(problem.into()));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unclear_result_goes_to_the_recovery() {
        for fate in [Fate::Lost, Fate::Late(Duration::from_secs(50)), Fate::Fails(1300)] {
            let table = table();
            table.user(7, SOL, 9 * ONE);
            table.chain().fates.push_back(fate);
            let result = create(&table.test.app, table.wish(GameType::Coinflip)).await;
            let Err(CreateError::Pending { game, signature }) = result else { panic!("{fate:?}: {result:?}") };
            let row = table.test.app.stores.games.creation(&game.to_base58()).unwrap().unwrap();
            assert_eq!((row.state, row.transaction_signature), (CreationState::Unknown, signature), "{fate:?}");
            assert_eq!((row.submission_lease_id, row.creation_message_id), (None, Some(11)));
            assert!(row.last_error.is_some());
            assert_eq!((table.payments().len(), table.shown().len()), (1, 0));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_answer_of_the_rpc_changes_nothing() {
        let table = table();
        table.user(7, SOL, 9 * ONE);
        table.chain().fates.push_back(Fate::Silent);
        // An announcement is no reason to say that something failed.
        table.answers(|answers| answers.no_announcements = true);
        table.play(table.wish(GameType::Coinflip)).await;
        assert_eq!((table.payments().len(), table.shown().len(), state(&table)), (1, 1, None));
    }

    #[tokio::test(start_paused = true)]
    async fn only_one_sender_sends_a_creation() {
        let table = table();
        table.user(7, SOL, 9 * ONE);
        let app = &table.test.app;
        let (game, prepared) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        let (address, games, now) = (game.to_base58(), &app.stores.games, now_ms());
        games.claim_submission(&address, "another sender", now + LEASE_MS, None, now).unwrap();
        let Err(Failure::Unclear(error)) = submit(app, &game, &prepared).await else { panic!("sent") };
        assert!(error.to_string().starts_with("another sender has the transaction: InFlight"), "{error}");
        assert!(table.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_that_no_rpc_shows_yet_goes_to_the_recovery() {
        let table = table();
        table.user(7, SOL, 9 * ONE);
        let app = &table.test.app;
        let (game, prepared) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        table.test.chain.rpc.on(move |_, method, params| {
            let is_game = method == "getAccountInfo" && params[0] == game.to_base58();
            is_game.then(|| Ok(serde_json::json!({ "context": { "slot": 1 }, "value": null })))
        });
        let Err(Failure::Unclear(error)) = submit(app, &game, &prepared).await else { panic!("shown") };
        assert_eq!(error.to_string(), "the RPC does not have the new game yet");
        assert_eq!(state(&table), Some(CreationState::Submitted));
    }

    #[tokio::test(start_paused = true)]
    async fn the_oracle_can_refuse_a_creation() {
        let table = table_with(ContractVersion::V0_3_0, |_| ());
        table.user(7, SOL, 90 * ONE);
        let app = &table.test.app;
        let refused = OracleError::Policy(PolicyProblem::Disabled);
        assert_eq!(oracle_refusal(refused).to_string(), PolicyProblem::Disabled.text());
        table.test.http.json("https://oracle.example/generate-hash", 500, serde_json::json!({ "error": "secret" }));
        let error = create(app, table.wish(GameType::Coinflip)).await.unwrap_err();
        assert!(matches!(error, CreateError::Refused(_)) && !error.to_string().contains("secret"), "{error:?}");
        assert!(table.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_balance_that_nobody_can_read_stops_a_creation() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        table.test.chain.rpc.on(|_, method, _| {
            let is_balance = matches!(method, "getTokenAccountBalance" | "getTokenAccountsByOwner" | "getAccountInfo");
            is_balance.then(|| Err(RpcError::http(500, "secret", None)))
        });
        let error = create(&table.test.app, table.wish(GameType::Coinflip)).await.unwrap_err();
        assert!(matches!(error, CreateError::Refused(_)) && !error.to_string().contains("secret"), "{error:?}");
        assert!(table.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_sender_without_its_lease_leaves_the_creation_to_the_recovery() {
        let table = table();
        table.user(7, SOL, 9 * ONE);
        let app = &table.test.app;
        let (game, prepared) = prepare(app, &table.wish(GameType::Coinflip)).await.unwrap();
        // The wallet spent the stake, and somebody else took the lease during the broadcast.
        table.user(7, SOL, ONE);
        let path = table.test.dir.path().join("games.sqlite");
        table.test.chain.rpc.on(move |_, method, _| {
            if method == "sendTransaction" {
                let games = rusqlite::Connection::open(&path).unwrap();
                let lease = "SELECT submission_lease_expires_at FROM pending_game_creations";
                let end: i64 = games.query_row(lease, [], |row| row.get(0)).unwrap();
                assert!((1..=LEASE_MS).contains(&(end - now_ms())), "the lease covers the broadcast");
                games.execute("UPDATE pending_game_creations SET submission_lease_id = 'other'", []).unwrap();
            }
            None
        });
        let Err(Failure::Unclear(error)) = submit(app, &game, &prepared).await else { panic!("a clear answer") };
        assert!(error.to_string().contains("was refused before it was sent"), "{error}");
        assert_eq!(state(&table), Some(CreationState::Submitted));
    }

    #[tokio::test(start_paused = true)]
    async fn a_broadcast_without_an_answer_is_unclear() {
        let table = table();
        table.user(7, SOL, 9 * ONE);
        table
            .test
            .chain
            .rpc
            .on(|_, method, _| (method == "sendTransaction").then(|| Err(RpcError::http(500, "", None))));
        let result = create(&table.test.app, table.wish(GameType::Coinflip)).await;
        assert!(matches!(result, Err(CreateError::Pending { .. })), "{result:?}");
        assert_eq!(state(&table), Some(CreationState::Unknown));
    }
}
