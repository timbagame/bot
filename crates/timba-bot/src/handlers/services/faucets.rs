//! `/faucet`: tokens for the first people who claim them. The creator keeps the tokens in their
//! wallet, and each claim is a payment from there.

mod text;

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use anyhow::Context;
use futures::{stream, StreamExt};
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::{error, warn};

use crate::app::App;
use crate::args;
use crate::format::escape_html;
use crate::store::faucets::{
    CancelRefusal, Claim, ClaimRefusal, ClaimStatus, Faucet, FaucetStatus, NewFaucet, Progress, NATIVE,
};
use crate::store::readable;
use crate::telegram::display::display_name;
use crate::telegram::{patience, Ctx, EditQueue, MessageRef, Outgoing, TgError};
use crate::tokens::{Purpose, MAX_GAME_AMOUNT};
use crate::wallet::{Outcome, Payment, PaymentProblem, Prepared, WalletError};

const DEFAULT_CLAIMS: u32 = 4;
const MAX_CLAIMS: u32 = 100;
const MINUTE_MS: i64 = 60_000;
const LIFE_MS: i64 = 24 * 60 * MINUTE_MS;
/// Work that a stop interrupted before it sent anything is given up after this time.
const ABANDONED_AFTER_MS: i64 = 5 * MINUTE_MS;
/// By then every transaction has long run out of blocks in which it can land.
const LANDED_WITHIN_MS: i64 = 60 * MINUTE_MS;
/// The minutes before each new try to tell someone about their payment.
const NOTIFICATION_RETRIES: [i64; 4] = [1, 5, 15, 60];
/// How many messages the job sends or edits at the same time.
const MESSAGES_AT_ONCE: usize = 4;

type ClaimKey = (i64, u64);

#[derive(Default)]
pub struct State {
    /// Claims that a task works on.
    running: Mutex<HashSet<ClaimKey>>,
    edits: EditQueue<MessageRef>,
    /// Faucets whose message lacks a change that Telegram could not take.
    outdated: Mutex<HashSet<i64>>,
}

impl State {
    fn running(&self) -> MutexGuard<'_, HashSet<ClaimKey>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn outdated(&self) -> MutexGuard<'_, HashSet<i64>> {
        self.outdated.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The only task that works on a claim.
struct Running {
    app: Arc<App>,
    claim: ClaimKey,
}

impl Running {
    /// `None` while another task works on the claim.
    fn start(app: &Arc<App>, faucet_id: i64, claimant: u64) -> Option<Self> {
        let claim = (faucet_id, claimant);
        let is_new = app.states.services.faucets.running().insert(claim);
        is_new.then(|| Self { app: app.clone(), claim })
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.app.states.services.faucets.running().remove(&self.claim);
    }
}

// -- creating ---------------------------------------------------------------------------------

/// `/faucet`
pub async fn faucet(ctx: &Ctx) -> anyhow::Result<()> {
    let creator = ctx.require_user()?;
    let Some(command) = ctx.message().map(MessageRef::from) else { return Ok(()) };
    let created = match ctx.app.stores.faucets.created_by(command.chat_id, command.message_id)? {
        // The same update came again, after a stop before the message was sent.
        Some(faucet) if faucet.status == FaucetStatus::Active && faucet.message_id.is_none() => Ok(faucet),
        Some(_) => return Ok(()),
        None => create(ctx, creator, command).await?,
    };
    match created {
        Ok(faucet) => post(ctx, faucet).await,
        Err(refusal) => {
            ctx.reply_to_sender(refusal).await?;
            Ok(())
        }
    }
}

/// Reserves the tokens of a new faucet, or says why not.
async fn create(ctx: &Ctx, creator: u64, command: MessageRef) -> anyhow::Result<Result<Faucet, Outgoing>> {
    let app = &ctx.app;
    let typed = ctx.message().and_then(|message| message.text.as_deref()).unwrap_or_default();
    let words: Vec<&str> = typed.split_whitespace().collect();
    let Some(typed_amount) = words.get(1) else { return Ok(Err(Outgoing::html(text::help()))) };

    let chat = app.stores.chats.default_token(command.chat_id)?;
    let amount = match app.tokens.amount(&app.prices, Purpose::Transfer, chat.as_ref(), &words, 1).await {
        Ok(amount) => amount,
        Err(problem) => return Ok(Err(Outgoing::html(problem.html(text::USAGE)))),
    };
    let claims = match args::players(&words, amount.token_named, DEFAULT_CLAIMS, 1..=MAX_CLAIMS) {
        Ok(claims) => claims,
        Err(problem) => return Ok(Err(format!("❌ Faucet {problem}").into())),
    };
    // The TypeScript bot reads these amounts as `Number`, from the same database.
    let total = amount.units.checked_mul(claims.into()).filter(|total| *total <= MAX_GAME_AMOUNT);
    let Some(total) = total else { return Ok(Err("❌ The total faucet amount is too large.".into())) };

    let token = &amount.token;
    let mint = (!token.native).then_some(token.mint);
    let balance = match balance(app, creator, mint).await {
        Ok(balance) => balance,
        Err(error) => {
            warn!("Could not read the balance for a new faucet: {error}");
            return Ok(Err("❌ Could not verify your balance. Please try again.".into()));
        }
    };
    let (now, mint) = (now_ms(), mint.map_or(NATIVE.into(), |mint| mint.to_base58()));
    let reserved = app.stores.faucets.reserved_amount(creator, &mint, token.native, now)?;
    if u128::from(balance) < reserved + u128::from(total) {
        let ticker = escape_html(&token.ticker);
        let text = format!("❌ Not enough {ticker}. The faucet needs the full amount for all {claims} claims.");
        return Ok(Err(Outgoing::html(text)));
    }
    Ok(Ok(app.stores.faucets.create(&NewFaucet {
        creator_id: creator,
        chat_id: command.chat_id,
        command: Some(command.message_id),
        creator_display_name: &display_name(ctx.from(), &format!("User {creator}")),
        token_mint: &mint,
        token_ticker: &token.ticker,
        decimals: token.decimals,
        is_sol: token.native,
        amount_per_claim: amount.units,
        max_claims: claims,
        display_amount: &text::share(typed_amount, &amount),
        created_at: now,
        expires_at: now + LIFE_MS,
    })?))
}

/// Of SOL itself without a mint.
async fn balance(app: &App, owner: u64, mint: Option<Address>) -> Result<u64, WalletError> {
    let owner = app.wallet.address(owner)?;
    match mint {
        None => app.wallet.fresh_sol_balance(&owner).await,
        Some(mint) => app.wallet.token_balance(&owner, &mint).await,
    }
}

/// Sends the message of a new faucet. Without a message nobody can use it, so it ends.
async fn post(ctx: &Ctx, faucet: Faucet) -> anyhow::Result<()> {
    let store = &ctx.app.stores.faucets;
    let (id, creator) = (faucet.id, faucet.creator_id);
    let progress = Progress { faucet, paid_claims: 0, collectors: Vec::new() };
    match ctx.reply(text::message(&progress)).await {
        Ok(message) => Ok(store.set_message(id, message.message_id)?),
        Err(error) => {
            // The creator is the owner and nobody could claim, so this is never refused.
            let _ = store.cancel(id, creator)?;
            Err(error.into())
        }
    }
}

// -- claiming ---------------------------------------------------------------------------------

/// The ID in a button as the database has it.
fn stored_id(id: u64) -> i64 {
    // No faucet has an ID out of range.
    i64::try_from(id).unwrap_or(i64::MAX)
}

pub async fn claim_faucet(ctx: &Ctx, id: u64) -> anyhow::Result<()> {
    let (app, id, claimant) = (&ctx.app, stored_id(id), ctx.require_user()?);
    let store = &app.stores.faucets;
    if store.faucet(id)?.is_some_and(|faucet| place(&faucet) != ctx.at()) {
        ctx.alert("This faucet button is no longer valid.").await;
        return Ok(());
    }
    // Another task still works on the claim of this person.
    let Some(running) = Running::start(app, id, claimant) else {
        ctx.answer("").await;
        return Ok(());
    };
    let name = display_name(ctx.from(), &format!("User {claimant}"));
    match store.reserve_claim(id, claimant, Some(&name), now_ms())? {
        Ok(faucet) => {
            let payment = collect(ctx.clone(), faucet, running);
            app.tasks.run(format!("faucet claim {id}:{claimant}"), payment).await.unwrap_or(Ok(()))
        }
        Err(refusal) => {
            drop(running);
            refuse_claim(ctx, id, refusal).await;
            Ok(())
        }
    }
}

async fn refuse_claim(ctx: &Ctx, id: i64, refusal: ClaimRefusal) {
    let text = match refusal {
        // The claim stays locked until the chain says what happened to its payment.
        ClaimRefusal::Processing => return ctx.answer("").await,
        ClaimRefusal::NotFound => "This faucet no longer exists.",
        ClaimRefusal::Inactive => "This faucet is no longer active.",
        ClaimRefusal::Expired => "This faucet has expired.",
        ClaimRefusal::Full => "This faucet has already been fully collected.",
        ClaimRefusal::Creator => "You cannot collect your own faucet.",
        ClaimRefusal::AlreadyPaid => "You already collected from this faucet.",
    };
    ctx.alert(text).await;
    if refusal == ClaimRefusal::Expired {
        render(&ctx.app, id).await;
    }
}

/// How a claim ended.
enum Ending {
    Paid,
    /// The payment may still land, so the claim stays locked.
    Unknown,
    /// The creator cannot pay any more.
    Empty,
    /// The slot is free again, for a reason that the claimant reads.
    Failed(String),
}

/// Pays a reserved claim and shows what happened.
async fn collect(ctx: Ctx, faucet: Faucet, running: Running) -> anyhow::Result<()> {
    ctx.answer("").await;
    let (app, claim) = (&ctx.app, running.claim);
    match pay(app, &faucet, claim).await? {
        Ending::Paid | Ending::Unknown => {}
        Ending::Empty => {
            if let Err(error) = ctx.reply(text::empty(&faucet)).await {
                warn!("Could not say that faucet {} is empty: {error}", faucet.id);
            }
        }
        Ending::Failed(reason) => ctx.refuse(&reason).await,
    }
    render(app, faucet.id).await;
    notify(app, claim).await
}

async fn pay(app: &App, faucet: &Faucet, claim: ClaimKey) -> anyhow::Result<Ending> {
    let store = &app.stores.faucets;
    let (id, claimant) = claim;
    let mint = if faucet.is_sol { None } else { Some(Address::parse(&faucet.token_mint)?) };
    match balance(app, faucet.creator_id, mint).await {
        Ok(balance) if balance >= faucet.amount_per_claim => {}
        Ok(_) => {
            store.fail_claim(id, claimant, "the balance of the creator is too low", now_ms())?;
            store.mark_empty(id)?;
            return Ok(Ending::Empty);
        }
        Err(error) => {
            warn!("Could not read the balance of the creator of faucet {id}: {error}");
            store.fail_claim(id, claimant, &error.to_string(), now_ms())?;
            return Ok(Ending::Failed("❌ Could not verify the faucet balance. Please try again.".into()));
        }
    }
    let missing = match missing_rent(app, faucet, claimant).await {
        Ok(missing) => missing,
        Err(error) => {
            warn!("Could not read the balance of {claimant} for a claim of faucet {id}: {error}");
            store.fail_claim(id, claimant, &error.to_string(), now_ms())?;
            return Ok(Ending::Failed("❌ Could not verify your balance. Please try again.".into()));
        }
    };
    if missing > 0 {
        store.fail_claim(id, claimant, "the wallet of the claimant needs more SOL first", now_ms())?;
        return Ok(Ending::Failed(text::wallet_needs_sol(missing)));
    }
    let result = match transfer(app, faucet, mint, claimant).await {
        Ok(payment) => {
            let mut last: Option<String> = None;
            let save = |prepared: &Prepared| {
                store.record_transaction(id, claimant, last.as_deref(), prepared, now_ms())?;
                last = Some(prepared.signature.clone());
                Ok(())
            };
            app.wallet.pay_with(&payment, save, None).await
        }
        Err(error) => Err(error),
    };
    settle(app, claim, result)
}

/// The lamports that a claimant needs before their wallet can take this share of SOL. The network
/// refuses a payment that leaves a wallet with less than the rent of an empty account.
async fn missing_rent(app: &App, faucet: &Faucet, claimant: u64) -> Result<u64, WalletError> {
    if !faucet.is_sol {
        return Ok(0);
    }
    let least = app.wallet.rpc().get_minimum_balance_for_rent_exemption(0).await?;
    let missing = least.saturating_sub(faucet.amount_per_claim);
    if missing == 0 {
        return Ok(0);
    }
    Ok(missing.saturating_sub(balance(app, claimant, None).await?))
}

async fn transfer(app: &App, faucet: &Faucet, mint: Option<Address>, claimant: u64) -> Result<Payment, WalletError> {
    let (from, to) = (app.wallet.signer(faucet.creator_id)?, app.wallet.address(claimant)?);
    match mint {
        None => app.wallet.sol_transfer(&from, &to, faucet.amount_per_claim),
        Some(mint) => app.wallet.token_transfer(&from, &to, &mint, faucet.amount_per_claim, faucet.decimals).await,
    }
}

/// Whether the network refused a payment because of an account that is not the first one, which
/// is the wallet of the creator. The claimant can empty their wallet after [`missing_rent`].
fn lacks_rent_of_claimant(error: &WalletError) -> bool {
    let WalletError::Refused { reason, .. } = error else { return false };
    let account = reason
        .transaction_failure()
        .and_then(|failure| failure.0.get("InsufficientFundsForRent")?.get("account_index")?.as_u64());
    account.is_some_and(|account| account > 0)
}

/// Stores what happened to the payment of a claim, whose signature is in `result`.
fn settle(app: &App, (id, claimant): ClaimKey, result: Result<String, WalletError>) -> anyhow::Result<Ending> {
    let store = &app.stores.faucets;
    let error = match result {
        Ok(signature) => {
            store.complete_claim(id, claimant, &signature, now_ms())?;
            return Ok(Ending::Paid);
        }
        Err(error) => error,
    };
    warn!("Claim {id}:{claimant} of a faucet is not paid: {error}");
    if error.is_outcome_unknown() {
        return Ok(Ending::Unknown);
    }
    store.fail_claim(id, claimant, &error.to_string(), now_ms())?;
    match error.problem() {
        PaymentProblem::NotEnoughTokens
        | PaymentProblem::NotEnoughSolForFees
        | PaymentProblem::NotEnoughSolForRent
        | PaymentProblem::MissingSol { .. }
            if !lacks_rent_of_claimant(&error) =>
        {
            store.mark_empty(id)?;
            Ok(Ending::Empty)
        }
        _ => Ok(Ending::Failed("❌ Payment failed. Your faucet slot was released; please try again.".into())),
    }
}

/// Tells someone that they were paid. A failed message is sent again later.
async fn notify(app: &App, (id, claimant): ClaimKey) -> anyhow::Result<()> {
    let store = &app.stores.faucets;
    let claim = store.claim(id, claimant)?.filter(|claim| claim.needs_notification);
    let (Some(claim), Some(faucet)) = (claim, store.faucet(id)?) else { return Ok(()) };
    // A private chat has the ID of its user.
    let Err(error) = app.tg.send(claimant.try_into()?, text::collected(&faucet)).await else {
        return Ok(store.mark_notified(id, claimant)?);
    };
    warn!("Could not tell {claimant} about a claim: {error}");
    let wait = NOTIFICATION_RETRIES.get(claim.notification_attempts as usize);
    // Someone who never wrote to the bot, or who blocked it, gets no message.
    let wait = wait.filter(|_| !matches!(error.code(), Some(400 | 403)));
    let next = wait.map(|minutes| now_ms() + minutes * MINUTE_MS);
    Ok(store.record_notification_failure(id, claimant, &error.to_string(), next)?)
}

// -- cancelling and ending --------------------------------------------------------------------

pub async fn cancel_faucet(ctx: &Ctx, id: u64) -> anyhow::Result<()> {
    let id = stored_id(id);
    let text = match ctx.app.stores.faucets.cancel(id, ctx.require_user()?)? {
        Ok(()) => {
            ctx.answer("Faucet cancelled.").await;
            render(&ctx.app, id).await;
            return Ok(());
        }
        Err(CancelRefusal::NotFound) => "This faucet no longer exists.",
        Err(CancelRefusal::NotCreator) => "Only the faucet creator can cancel it.",
        Err(CancelRefusal::Inactive) => "This faucet is no longer active.",
        Err(CancelRefusal::Processing) => "A claim is processing. Try cancelling again in a moment.",
    };
    ctx.alert(text).await;
    Ok(())
}

fn place(faucet: &Faucet) -> Option<MessageRef> {
    let message_id = faucet.message_id.filter(|id| *id != 0)?;
    Some(MessageRef { chat_id: faucet.chat_id, message_id })
}

/// Shows the current state of a faucet in its message.
async fn show(app: &App, id: i64) -> anyhow::Result<()> {
    let store = &app.stores.faucets;
    let Some(at) = store.faucet(id)?.as_ref().and_then(place) else { return Ok(()) };
    // An edit can wait for the one before, so it reads the state when it runs. The next one can be
    // for a person who pressed a button.
    let edit = patience::limited(async {
        let progress = store.progress(id)?.context("The faucet is gone")?;
        match app.tg.edit_text(at, &text::message(&progress)).await {
            Err(error) if !error.is_not_modified() => Err(error.into()),
            _ => Ok(()),
        }
    });
    app.states.services.faucets.edits.run(at, edit).await.unwrap_or(Ok(()))
}

/// The same, where nothing else depends on it. After a problem of Telegram, the job tries again.
async fn render(app: &App, id: i64) {
    let Err(error) = show(app, id).await else { return };
    warn!("Could not show faucet {id}: {error:#}");
    if error.downcast_ref().is_some_and(|error: &TgError| !error.is_refused()) {
        app.states.services.faucets.outdated().insert(id);
    }
}

/// Ends the faucets whose time is over, and finishes what a stop or a lost answer interrupted.
/// Runs every minute.
pub async fn expire_faucets(app: Arc<App>) -> anyhow::Result<()> {
    let (store, now) = (&app.stores.faucets, now_ms());
    let abandoned = now - ABANDONED_AFTER_MS;
    let running = app.states.services.faucets.running().clone();
    store.release_interrupted(abandoned, &running, now)?;
    store.cancel_unposted(abandoned)?;
    let ended = store.expire_due(now)?;
    for claim in readable(store.submitted_claims()?).into_iter().chain(store.pending_notifications(now)?) {
        let Some(running) = Running::start(&app, claim.faucet_id, claim.telegram_id) else { continue };
        let app = app.clone();
        drop(app.clone().tasks.spawn("unfinished faucet claim", async move {
            if let Err(error) = finish(&app, &claim, &running).await {
                error!("Could not finish claim {}:{} of a faucet: {error:#}", claim.faucet_id, claim.telegram_id);
            }
        }));
    }
    let outdated = std::mem::take(&mut *app.states.services.faucets.outdated());
    let changed = ended.into_iter().map(|faucet| faucet.id).chain(outdated);
    stream::iter(changed).for_each_concurrent(MESSAGES_AT_ONCE, |id| render(&app, id)).await;
    let move_to_new_chat = async |faucet: Faucet| {
        if let Err(error) = post_again(&app, &faucet).await {
            warn!("Could not send faucet {} to its new chat: {error:#}", faucet.id);
        }
    };
    stream::iter(store.to_post_again()?).for_each_concurrent(MESSAGES_AT_ONCE, move_to_new_chat).await;
    Ok(())
}

/// Sends the message of a faucet to the supergroup that its group became.
async fn post_again(app: &App, faucet: &Faucet) -> anyhow::Result<()> {
    let store = &app.stores.faucets;
    let progress = store.progress(faucet.id)?.context("The faucet is gone")?;
    match app.tg.send(faucet.chat_id, text::message(&progress)).await {
        Ok(message) => Ok(store.set_message(faucet.id, message.message_id)?),
        Err(error) => {
            // Nobody can use a faucet in a chat where the bot may not write.
            if matches!(error.code(), Some(400 | 403)) {
                let _ = store.cancel(faucet.id, faucet.creator_id)?;
            }
            Err(error.into())
        }
    }
}

/// Finds out what happened to the payment of a claim, and tells the claimant.
async fn finish(app: &App, claim: &Claim, running: &Running) -> anyhow::Result<()> {
    if let (ClaimStatus::Submitted, Some(signature)) = (claim.status, &claim.transaction_signature) {
        let result = match app.stores.faucets.transaction(claim)? {
            // This also sends it again while it can still land.
            Some(transaction) => app.wallet.confirm(&transaction).await.map(|()| signature.clone()),
            None => look_up(app, claim, signature, now_ms()).await?,
        };
        if matches!(settle(app, running.claim, result)?, Ending::Unknown) {
            return Ok(());
        }
        render(app, claim.faucet_id).await;
    }
    notify(app, running.claim).await
}

/// What the chain says about a payment of which only the signature is known.
async fn look_up(app: &App, claim: &Claim, signature: &str, now: i64) -> anyhow::Result<Result<String, WalletError>> {
    let signature = signature.to_string();
    let ended = app.stores.faucets.faucet(claim.faucet_id)?.is_none_or(|faucet| faucet.status != FaucetStatus::Active);
    Ok(match app.wallet.outcome(&signature).await? {
        Outcome::Confirmed => Ok(signature),
        Outcome::Failed { failure, finalized: true } => Err(WalletError::Failed { signature, failure }),
        // A node can lack an old payment. Nobody can claim from this faucet again, so a wrong
        // answer pays nothing twice.
        Outcome::Unknown if ended && now - claim.updated_at > LANDED_WITHIN_MS => {
            Err(WalletError::Expired { signature })
        }
        Outcome::Failed { .. } | Outcome::Unknown => {
            Err(WalletError::OutcomeUnknown { signature, detail: "the node has no final status".into() })
        }
    })
}

#[cfg(test)]
mod tests;
