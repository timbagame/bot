//! Payments that a user asked for. Each one is made once, and its message ends with the result.
//!
//! The database knows a payment from before it is made. When Telegram sends the update again,
//! nothing is paid again. When the bot stops in between, or when nobody knows the result yet,
//! [`follow_payments`] finds out what happened, never signs again, and tells the user.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures::StreamExt;
use timba_protocol::Address;
use timba_runtime::solana::Keypair;
use timba_runtime::{error, info, time, warn};

use super::receipt::{never_known, transaction_link};
use crate::app::App;
use crate::format::escape_html;
use crate::handlers::services;
use crate::keyboards;
use crate::store::payments::{Ending, Progress, Sent, Tip};
use crate::telegram::{Ctx, MessageRef, Outgoing, TgError};
use crate::wallet::{Outcome, Payment, Prepared, Unwrap, UnwrapPayment, Wallet, WalletError};

const MINUTE: i64 = 60 * 1_000;
/// The network forgets a transaction after about a minute. After this time it cannot land.
const TRANSACTION_LIFE: i64 = 2 * MINUTE;
/// An unknown result stays unknown after this time. Nodes delete old transactions, so a missing one
/// proves nothing then.
pub const FOLLOWED: i64 = 24 * 60 * MINUTE;
/// Telegram repeats an update for up to a day.
const REMEMBERED: i64 = 7 * 24 * 60 * MINUTE;
/// Payments whose result is searched at the same time.
const SEARCHES: usize = 4;

const NOT_SENT: &str = "⛔ Not sent\nThis payment did not start, so nothing was paid. Try again.";

const NOTHING_WRAPPED: &str = "❌ <b>Unwrap Failed</b>\n\nYour WSOL account is already empty.";

/// The payments that this process works on now.
#[derive(Clone, Default)]
pub(super) struct Running(Arc<Mutex<HashSet<String>>>);

/// The right to work on one payment.
struct Turn {
    running: Running,
    action: String,
}

impl Running {
    /// `None` while someone else works on it.
    fn start(&self, action: &str) -> Option<Turn> {
        let is_free = self.0.lock().unwrap_or_else(PoisonError::into_inner).insert(action.into());
        is_free.then(|| Turn { running: self.clone(), action: action.into() })
    }

    fn has(&self, action: &str) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).contains(action)
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.running.0.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.action);
    }
}

/// What leaves a wallet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Transfer {
    Sol {
        to: Address,
        lamports: u64,
    },
    AllSol {
        to: Address,
    },
    Token {
        to: Address,
        mint: Address,
        amount: u64,
        decimals: u8,
    },
    /// SOL that becomes wrapped SOL.
    Wrap {
        lamports: u64,
    },
    Unwrap(Unwrap),
}

impl Transfer {
    /// The payment, and what it moves in base units.
    async fn payment(&self, wallet: &Wallet, from: &Arc<Keypair>) -> Result<(Payment, u64), WalletError> {
        match self {
            Self::Sol { to, lamports } => Ok((wallet.sol_transfer(from, to, *lamports)?, *lamports)),
            Self::AllSol { to } => wallet.all_sol_transfer(from, to).await,
            Self::Token { to, mint, amount, decimals } => {
                Ok((wallet.token_transfer(from, to, mint, *amount, *decimals).await?, *amount))
            }
            Self::Wrap { lamports } => Ok((wallet.wrap_payment(from, *lamports).await?, *lamports)),
            Self::Unwrap(unwrap) => {
                let UnwrapPayment { payment, lamports, .. } = wallet.user_unwrap_payment(from, *unwrap).await?;
                Ok((payment, lamports))
            }
        }
    }
}

/// HTML for a confirmed payment, from what it moved in base units and the link to it.
pub(super) type Receipt = Box<dyn Fn(u64, &str) -> String + Send + Sync>;

/// A payment that a user asked for.
pub(super) struct Order {
    /// Names what the user did. It is the same when Telegram sends the update again.
    pub action: String,
    pub owner: u64,
    pub transfer: Transfer,
    /// Shown until the result is there.
    pub waiting: Outgoing,
    /// Shows it in place of the pressed menu, and not as an answer.
    pub in_menu: bool,
    pub receipt: Receipt,
    pub tip: Option<Tip>,
}

#[derive(Debug)]
pub(super) enum Answer {
    Paid,
    Failed(WalletError),
    /// Nothing to add: the update came before, or [`follow_payments`] will find out the result.
    Elsewhere,
}

/// The name of the payment that a command asks for. `None` when the payment of this command was made
/// before. Its money is gone from the balance, so the command must not check the balance again.
pub(super) fn command_action(ctx: &Ctx) -> anyhow::Result<Option<String>> {
    let at = ctx.at().ok_or_else(|| anyhow::anyhow!("the command has no message"))?;
    let action = format!("command:{}:{}", at.chat_id, at.message_id);
    let (app, wallet) = (&ctx.app, &ctx.app.states.wallet);
    let is_made = wallet.running.has(&action)
        || wallet.told.get(&action).is_some()
        || app.stores.payments.get(&action)?.is_some_and(|earlier| earlier.is_made());
    if is_made {
        info!("Payment {action} was already made");
    }
    Ok((!is_made).then_some(action))
}

/// Makes a payment and shows its result. An error means that nothing was paid, and that the user
/// does not know it yet.
pub(super) async fn run(ctx: &Ctx, order: Order) -> anyhow::Result<Answer> {
    let app = &ctx.app;
    let payments = &app.stores.payments;
    let Some(turn) = app.states.wallet.running.start(&order.action) else { return Ok(Answer::Elsewhere) };
    if app.states.wallet.told.get(&order.action).is_some() {
        info!("The user knows the end of payment {}", order.action);
        return Ok(Answer::Elsewhere);
    }
    let mut progress = Progress {
        message: ctx.at().filter(|_| order.in_menu),
        menu: order.in_menu,
        tip: order.tip.clone(),
        ..Progress::default()
    };
    if let Some(earlier) = payments.claim(&order.action, &progress, time::now_ms())? {
        if earlier.is_made() {
            info!("Payment {} was already made", order.action);
            return Ok(Answer::Elsewhere);
        }
        progress.message = earlier.progress.message;
    }
    if order.in_menu || progress.message.is_none() {
        let waiting = order.waiting.clone();
        let shown = if order.in_menu {
            ctx.show(waiting).await.map(|shown| shown.at)
        } else {
            ctx.reply(waiting).await.map(|message| MessageRef::from(&message))
        };
        match shown {
            Ok(at) => progress.message = Some(at),
            // Nobody would see what happens to the money.
            Err(error) => {
                if let Some(at) = progress.message {
                    // The menu can show the text although no answer came, so it also gets the end.
                    app.states.wallet.watch_menu(&at);
                    progress.unclear = true;
                    progress.ending = Some(Ending { paid: false, text: NOT_SENT.into() });
                    payments.save(&order.action, &progress)?;
                } else {
                    // The answer to the error is the end, also when this command comes again.
                    payments.finish(&order.action)?;
                }
                return Err(error.into());
            }
        }
        save(app, &order.action, &progress);
    }
    let work = carry_out(app.clone(), turn, order, progress);
    Ok(app.tasks.run("payment", work).await.unwrap_or(Answer::Elsewhere))
}

async fn carry_out(app: Arc<App>, turn: Turn, order: Order, mut progress: Progress) -> Answer {
    let result = pay(&app, &order, &mut progress).await;
    let is_told = close(&app, &turn.action, progress, &result).await;
    match result {
        _ if !is_told => Answer::Elsewhere,
        Ok(()) => Answer::Paid,
        Err(error) => Answer::Failed(error),
    }
}

async fn pay(app: &App, order: &Order, progress: &mut Progress) -> Result<(), WalletError> {
    let signer = app.wallet.signer(order.owner)?;
    let (payment, moved) = order.transfer.payment(&app.wallet, &signer).await?;
    let save = |prepared: &Prepared| {
        let receipt = (order.receipt)(moved, &transaction_link(app, &prepared.signature));
        let sent = Some(Sent { transaction: prepared.clone(), at: time::now_ms(), receipt });
        let next = Progress { sent, ..progress.clone() };
        app.stores.payments.save(&order.action, &next)?;
        *progress = next;
        Ok(())
    };
    app.wallet.pay_with(&payment, save, None).await.map(drop)
}

/// Whether the progress of a payment is stored.
fn save(app: &App, action: &str, progress: &Progress) -> bool {
    let saved = app.stores.payments.save(action, progress);
    if let Err(error) = &saved {
        error!("Could not store the progress of payment {action}: {error}");
    }
    saved.is_ok()
}

/// Stores what became of a payment and shows it. Returns false when it cannot be stored: then the
/// user reads nothing, because [`follow_payments`] looks again and can find another result.
async fn close(app: &App, action: &str, mut progress: Progress, result: &Result<(), WalletError>) -> bool {
    let text = match result {
        Ok(()) => progress.sent.as_ref().map(|sent| sent.receipt.clone()).unwrap_or_default(),
        Err(error) => explain(app, error).await,
    };
    if let Err(error) = result {
        warn!("Payment {action}: {error}");
        if error.is_outcome_unknown() {
            let is_new = !progress.unclear;
            if is_new || progress.untold {
                (progress.unclear, progress.untold) = (true, true);
                if !save(app, action, &progress) {
                    return false;
                }
                if let Some(at) = progress.message.filter(|_| is_new) {
                    // From now on, a press on the menu replaces this text.
                    app.states.wallet.watch_menu(&at);
                }
                if show_unclear(app, &progress, &text).await {
                    progress.untold = false;
                    save(app, action, &progress);
                }
            }
            return true;
        }
    }
    end(app, action, progress, Ending { paid: result.is_ok(), text }).await
}

/// HTML about a payment that did not work, or whose result is not known yet.
pub(super) async fn explain(app: &App, error: &WalletError) -> String {
    let text = escape_html(&error.problem().text(&app.wallet.fee_budget().await));
    match error {
        WalletError::OutcomeUnknown { signature, .. } => format!("{text}\n\n{}", transaction_link(app, signature)),
        WalletError::WrappedSolEmpty | WalletError::NoWrappedSolAccount => NOTHING_WRAPPED.into(),
        _ => text,
    }
}

/// Says that nobody knows the result yet. Returns false when the next search must say it again.
async fn show_unclear(app: &App, progress: &Progress, text: &str) -> bool {
    let Some(at) = progress.message else { return true };
    let Err(error) = show(app, at, progress, text).await else { return true };
    warn!("Could not show a payment without a result: {error}");
    error.is_refused()
}

/// Stores the end of a payment and shows it, like [`close`].
async fn end(app: &App, action: &str, progress: Progress, ending: Ending) -> bool {
    let progress = Progress { ending: Some(ending.clone()), ..progress };
    // Without a transaction, nothing was paid, and a later look cannot find anything else.
    let is_final = save(app, action, &progress) || progress.sent.is_none();
    if is_final {
        tell(app, action, &progress, &ending).await;
    }
    is_final
}

/// Shows the stored result of a payment, and finishes it once its user could see it.
async fn tell(app: &App, action: &str, progress: &Progress, ending: &Ending) {
    let (action, told) = (&action.to_string(), &app.states.wallet.told);
    if let Some(at) = progress.message.filter(|_| told.get(action).is_none()) {
        if let Err(error) = show(app, at, progress, &ending.text).await {
            warn!("Could not show the result of payment {action}: {error}");
            // The next search tries again, unless Telegram will never take it.
            if !error.is_refused() {
                return;
            }
        }
        told.put(action.clone(), (), Duration::MAX);
    }
    let tip = progress.tip.as_ref().zip(progress.sent.as_ref()).filter(|_| ending.paid);
    if let Some((tip, sent)) = tip {
        // From now on, only the record and the notice are missing, and the next search tries them again.
        // Without this row, a search after a restart would show the result again.
        let progress = Progress { message: None, ..progress.clone() };
        if !save(app, action, &progress) || !remember_tip(app, tip, sent) || !notify(app, tip).await {
            return;
        }
    }
    match app.stores.payments.finish(action) {
        Ok(()) => told.remove(action),
        Err(error) => error!("Could not finish payment {action}: {error}"),
    }
}

/// Shows the state of a payment in its message, or in a new one when that is gone, shows another
/// menu now or stayed behind in a group that became a supergroup.
async fn show(app: &App, at: MessageRef, progress: &Progress, text: &str) -> Result<(), TgError> {
    let message = Outgoing::html(text).no_preview();
    let message = if progress.menu { message.keyboard(keyboards::back_to_wallet()) } else { message };
    let chat_id = app.stores.games.current_chat(at.chat_id).unwrap_or_else(|error| {
        warn!("Could not read whether chat {} moved: {error}", at.chat_id);
        at.chat_id
    });
    let shown = if chat_id == at.chat_id {
        update(app, at, progress, &message).await
    } else {
        app.tg.send(chat_id, message.clone()).await.map(drop)
    };
    let Err(error) = shown else { return Ok(()) };
    // A supergroup numbers its messages anew, so the old number means another message there.
    let Some(new_id) = services::learn_move(app, chat_id, &error) else { return Err(error) };
    app.tg.send(new_id, message).await.map(drop)
}

async fn update(app: &App, at: MessageRef, progress: &Progress, message: &Outgoing) -> Result<(), TgError> {
    let is_replaced = progress.menu && progress.unclear && app.states.wallet.is_menu_used(&at);
    if !is_replaced {
        match app.tg.edit_menu(at, progress.menu, message).await {
            Err(error) if error.is_refused() => warn!("Could not edit the message of a payment: {error}"),
            result => return result,
        }
    }
    app.tg.send(at.chat_id, message.clone().reply_to(at.message_id)).await.map(drop)
}

/// Stores a tip for the lists of tips and Timba Wrapped. Returns false when a later search must try
/// it again.
fn remember_tip(app: &App, tip: &Tip, sent: &Sent) -> bool {
    for address in [tip.from, tip.to].iter().filter_map(|user| app.wallet.address(*user).ok()) {
        app.wallet.forget(&address);
    }
    let recorded = app.stores.games.record_tip(&sent.transaction.signature, tip, sent.at);
    if let Err(error) = &recorded {
        error!("Could not record a tip: {error}");
    }
    recorded.is_ok()
}

/// Tells the recipient about a tip. Returns false when a later search must try it again.
async fn notify(app: &App, tip: &Tip) -> bool {
    let Ok(chat) = i64::try_from(tip.to) else { return true };
    let Err(error) = app.tg.send(chat, Outgoing::html(&tip.notice)).await else { return true };
    info!("Could not tell user {} about a tip: {error}", tip.to);
    !error.is_outage() && !error.is_rate_limited()
}

/// Finds out what became of the payments that this process does not work on.
pub async fn follow_payments(app: Arc<App>) -> anyhow::Result<()> {
    let payments = &app.stores.payments;
    payments.forget_finished(time::now_ms() - REMEMBERED)?;
    let actions = app.while_running(payments.open_actions()?);
    futures::stream::iter(actions)
        .for_each_concurrent(SEARCHES, |action| async {
            if let Err(error) = follow(&app, action, time::now_ms()).await {
                error!("Could not follow a payment: {error:#}");
            }
        })
        .await;
    Ok(())
}

/// Looks once at a payment, at this time in milliseconds.
async fn follow(app: &Arc<App>, action: String, now: i64) -> anyhow::Result<()> {
    let Some(turn) = app.states.wallet.running.start(&action) else { return Ok(()) };
    // The list can be older than the end of the payment.
    let Some(claim) = app.stores.payments.get(&turn.action)?.filter(|claim| !claim.finished) else { return Ok(()) };
    let progress = claim.progress;
    if let Some(ending) = &progress.ending {
        tell(app, &action, &progress, ending).await;
        return Ok(());
    }
    let Some(sent) = &progress.sent else {
        if now - claim.claimed_at > app.command_life()? {
            end(app, &action, progress, Ending { paid: false, text: NOT_SENT.into() }).await;
        }
        return Ok(());
    };
    match search(&app.wallet, sent, progress.unclear, now).await {
        Found::Now(result) => {
            close(app, &action, progress, &result).await;
        }
        Found::Never => {
            let text = never_known(app, &sent.transaction.signature);
            end(app, &action, progress, Ending { paid: false, text }).await;
        }
    }
    Ok(())
}

/// What a search found out about a transaction.
enum Found {
    Now(Result<(), WalletError>),
    /// The nodes answered, and will not know more later.
    Never,
}

/// What became of a transaction. Never signs a new one.
async fn search(wallet: &Wallet, sent: &Sent, unclear: bool, now: i64) -> Found {
    let (prepared, age) = (&sent.transaction, now - sent.at);
    let is_old = age > FOLLOWED;
    if is_old || (unclear && age < TRANSACTION_LIFE) {
        // The user may have paid in another way since, so the bot only looks.
        let unknown = |detail: String| WalletError::OutcomeUnknown { signature: prepared.signature.clone(), detail };
        return Found::Now(match wallet.outcome(&prepared.signature).await {
            Ok(Outcome::Confirmed) => Ok(()),
            Ok(Outcome::Failed { failure, .. }) => {
                Err(WalletError::Failed { signature: prepared.signature.clone(), failure })
            }
            Ok(Outcome::Unknown) if is_old => return Found::Never,
            Ok(Outcome::Unknown) => Err(unknown("no node has it yet".into())),
            Err(error) => Err(unknown(error.to_string())),
        });
    }
    if !unclear {
        // The bot stopped, perhaps before the network got it. The user still waits for it.
        if let Err(error) = wallet.resend(prepared).await {
            warn!("Could not send a payment again: {error}");
        }
    }
    Found::Now(wallet.confirm(prepared).await)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use serde_json::{json, Value};
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{fund, SOL};
    use super::*;
    use crate::store::payments::{Claim, TipDetails};
    use crate::store::Keep;
    use crate::telegram::{patience, LINE_LIMIT};
    use crate::testing::{message, test_app, TestApp};
    use crate::wallet::testing::{refusal, status};

    const WAITING: &str = "⏳ Paying…";
    const ACTION: &str = "command:7:5";
    const FILE: &str = "transaction-history.sqlite";

    fn order(test: &TestApp) -> Order {
        Order {
            action: ACTION.into(),
            owner: 7,
            transfer: Transfer::Sol { to: test.app.wallet.address(8).unwrap(), lamports: SOL },
            waiting: Outgoing::text(WAITING),
            in_menu: false,
            receipt: Box::new(|moved, link| format!("✅ {moved}\n{link}")),
            tip: None,
        }
    }

    fn claim(test: &TestApp) -> Claim {
        test.app.stores.payments.get(ACTION).unwrap().unwrap()
    }

    /// The new texts and the edits of messages, in order.
    fn texts(test: &TestApp, method: &str) -> Vec<String> {
        test.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap().into()).collect()
    }

    async fn follow_all(test: &TestApp) {
        follow_payments(test.app.clone()).await.unwrap();
    }

    /// Stores what is known of a payment, as a bot that stopped `minutes` ago.
    fn stopped(test: &TestApp, minutes: i64, progress: &Progress) {
        let at = time::now_ms() - minutes * MINUTE;
        test.app.stores.payments.claim(ACTION, progress, at).unwrap();
    }

    /// A signed payment of `minutes` ago.
    async fn sent(test: &TestApp, minutes: i64) -> Sent {
        let wallet = &test.app.wallet;
        let to = wallet.address(8).unwrap();
        let payment = wallet.sol_transfer(&wallet.signer(7).unwrap(), &to, SOL).unwrap();
        let transaction = wallet.prepare(&payment).await.unwrap();
        Sent { transaction, at: time::now_ms() - minutes * MINUTE, receipt: "✅ Paid".into() }
    }

    /// No node tells what became of a transaction while this is true.
    fn no_statuses(test: &TestApp) -> Arc<AtomicBool> {
        let is_down = Arc::new(AtomicBool::new(true));
        let down = is_down.clone();
        test.chain.rpc.on(move |_, method, _| {
            let is_refused = method == "getSignatureStatuses" && down.load(Ordering::Relaxed);
            is_refused.then(|| Err(RpcError::json_rpc(-32000, "down")))
        });
        is_down
    }

    fn shown() -> Progress {
        Progress { message: Some(MessageRef { chat_id: 7, message_id: 50 }), ..Progress::default() }
    }

    #[tokio::test(start_paused = true)]
    async fn the_result_replaces_the_message() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        assert!(matches!(run(&test.message("/pay", false), order(&test)).await.unwrap(), Answer::Paid));
        let waiting = &test.tg.calls("sendMessage")[0];
        assert_eq!((&waiting["text"], &waiting["reply_parameters"]["message_id"]), (&json!(WAITING), &json!(5)));
        let done = &test.tg.calls("editMessageText")[0];
        let signature = claim(&test).progress.sent.unwrap().transaction.signature;
        let text = format!("✅ 1000000000\n{}", transaction_link(&test.app, &signature));
        assert_eq!((&done["text"], &done["message_id"]), (&json!(text), &json!(1001)));
        assert_eq!(done["reply_markup"], Value::Null);
        assert!(claim(&test).finished);
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_same_update_pays_once_and_another_one_again() {
        let test = test_app();
        fund(&test, 4 * SOL, &[]);
        let ctx = test.message("/pay", false);
        let (first, second) = tokio::join!(run(&ctx, order(&test)), run(&ctx, order(&test)));
        assert!(matches!((first.unwrap(), second.unwrap()), (Answer::Paid, Answer::Elsewhere)));
        assert!(matches!(run(&ctx, order(&test)).await.unwrap(), Answer::Elsewhere));
        assert_eq!((test.chain.payments().len(), test.tg.calls("sendMessage").len()), (1, 1));
        let next = Order { action: "command:7:6".into(), ..order(&test) };
        assert!(matches!(run(&ctx, next).await.unwrap(), Answer::Paid));
        assert_eq!(test.chain.payments().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_cannot_be_made_says_why() {
        let test = test_app();
        test.chain.rpc.on(|_, method, _| {
            let failure = json!({ "InstructionError": [0, { "Custom": 1 }] });
            (method == "sendTransaction").then(|| Err(refusal(failure, &[])))
        });
        let answer = run(&test.message("/pay", false), order(&test)).await.unwrap();
        assert!(matches!(answer, Answer::Failed(WalletError::Refused { .. })), "{answer:?}");
        assert_eq!(texts(&test, "editMessageText"), ["❌ Transaction failed\nThe network rejected it. Try again shortly, or ask an admin if it keeps happening."]);
        let claim = claim(&test);
        assert!(claim.finished && !claim.progress.ending.unwrap().paid);
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_paid_when_nobody_would_see_the_result() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
        let ctx = test.message("/pay", false);
        assert!(run(&ctx, order(&test)).await.is_err());
        assert!(claim(&test).finished);
        // The user reads that nothing was paid, so the same command never pays.
        assert!(matches!(run(&ctx, order(&test)).await.unwrap(), Answer::Elsewhere));
        assert!(test.chain.sent().is_empty());
    }

    /// A payment in a menu whose first edit gets these answers. Returns the press on the menu.
    async fn not_started(test: &TestApp, answers: Vec<Result<Value, TgError>>) -> crate::telegram::Ctx {
        fund(test, 2 * SOL, &[]);
        answers.into_iter().for_each(|answer| test.tg.answer("editMessageText", answer));
        let ctx = test.press("confirm", false);
        super::super::menu_used(&ctx, ctx.at().unwrap());
        assert!(run(&ctx, Order { in_menu: true, ..order(test) }).await.is_err());
        assert!(!claim(test).finished);
        ctx
    }

    fn lost() -> Result<Value, TgError> {
        Err(TgError::NoAnswer { method: "editMessageText".into(), reason: "connection reset".into() })
    }

    #[tokio::test(start_paused = true)]
    async fn a_menu_says_that_its_payment_did_not_start() {
        let refused = || Ok(json!({ "ok": false, "error_code": 400, "description": "Bad Request" }));
        for (answers, is_refused) in [(vec![lost(), lost(), lost(), lost()], false), (vec![refused()], true)] {
            let test = test_app();
            if is_refused {
                test.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
            }
            let ctx = not_started(&test, answers).await;
            // The same press can come again.
            let again = run(&ctx, Order { in_menu: true, ..order(&test) }).await.unwrap();
            assert!(matches!(again, Answer::Elsewhere));
            let sent = test.tg.calls("sendMessage").len();
            follow_all(&test).await;
            let end = &test.tg.calls("editMessageCaption")[0];
            assert_eq!((&end["caption"], &end["message_id"]), (&json!(NOT_SENT), &json!(5)));
            assert_eq!(end["reply_markup"], json!(keyboards::back_to_wallet()));
            assert_eq!(test.tg.calls("sendMessage").len(), sent);
            assert!(claim(&test).finished && test.chain.sent().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_did_not_start_leaves_a_newer_menu_alone() {
        let test = test_app();
        let ctx = not_started(&test, vec![lost(), lost(), lost(), lost()]).await;
        super::super::menu_used(&ctx, ctx.at().unwrap());
        follow_all(&test).await;
        assert!(test.tg.calls("editMessageCaption").is_empty());
        let end = &test.tg.calls("sendMessage")[0];
        assert_eq!((&end["text"], &end["reply_parameters"]["message_id"]), (&json!(NOT_SENT), &json!(5)));
        assert!(claim(&test).finished);
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_paid_without_a_record() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        let app = test.app.clone();
        test.chain.rpc.on(move |_, method, _| {
            if method == "getLatestBlockhash" {
                app.stores.payments.release(ACTION).unwrap();
            }
            None
        });
        let answer = run(&test.message("/pay", false), order(&test)).await.unwrap();
        assert!(matches!(answer, Answer::Failed(WalletError::NotSaved { .. })), "{answer:?}");
        assert!(test.chain.sent().is_empty());
        assert!(texts(&test, "editMessageText")[0].starts_with("❌ Something went wrong\n"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_stops_halfway_is_followed() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        let broken = Order { receipt: Box::new(|_, _| panic!("a bug")), ..order(&test) };
        assert!(matches!(run(&test.message("/pay", false), broken).await.unwrap(), Answer::Elsewhere));
        assert!(!claim(&test).finished);
        assert!(test.app.states.wallet.running.start(ACTION).is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_that_nobody_knows_yet_is_shown_later() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.chain.lose();
        let answer = run(&test.message("/pay", false), order(&test)).await.unwrap();
        assert!(matches!(answer, Answer::Failed(WalletError::OutcomeUnknown { .. })), "{answer:?}");
        let signature = claim(&test).progress.sent.unwrap().transaction.signature;
        let link = transaction_link(&test.app, &signature);
        let unclear = &texts(&test, "editMessageText")[0];
        assert!(unclear.starts_with("⏳") && unclear.ends_with(&link), "{unclear}");
        assert!(claim(&test).progress.unclear && !claim(&test).finished);

        // Nothing is sent or said until the network knows more.
        let sent = test.chain.sent().len();
        follow_all(&test).await;
        test.chain.rpc.push("getSignatureStatuses", Err(RpcError::json_rpc(-32000, "down")));
        follow_all(&test).await;
        test.chain.set_status(&signature, status("processed", Value::Null));
        follow_all(&test).await;
        assert_eq!((test.chain.sent().len(), texts(&test, "editMessageText").len()), (sent, 1));

        test.chain.set_status(&signature, status("confirmed", Value::Null));
        follow_all(&test).await;
        assert_eq!(texts(&test, "editMessageText")[1], format!("✅ 1000000000\n{link}"));
        assert!(claim(&test).finished);
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_later_failure_is_shown_too() {
        let test = test_app();
        let progress = Progress { sent: Some(sent(&test, 0).await), unclear: true, ..shown() };
        stopped(&test, 1, &progress);
        let failure = json!({ "InstructionError": [2, { "Custom": 1 }] });
        test.chain.set_status(&progress.sent.unwrap().transaction.signature, status("confirmed", failure));
        follow_all(&test).await;
        assert!(texts(&test, "editMessageText")[0].starts_with("❌ Transaction failed\n"));
        assert!(claim(&test).finished && !claim(&test).progress.ending.unwrap().paid);
    }

    #[tokio::test(start_paused = true)]
    async fn an_update_that_comes_again_after_a_stop_pays_in_the_same_message() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        stopped(&test, 1, &shown());
        // The update can still come again.
        follow_all(&test).await;
        assert!(test.tg.methods().is_empty());
        assert!(matches!(run(&test.message("/pay", false), order(&test)).await.unwrap(), Answer::Paid));
        assert!(test.tg.calls("sendMessage").is_empty());
        assert_eq!(test.tg.calls("editMessageText")[0]["message_id"], 50);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_was_never_sent_ends_as_not_sent() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        stopped(&test, 7, &shown());
        follow_all(&test).await;
        assert_eq!(texts(&test, "editMessageText"), [NOT_SENT]);
        assert!(matches!(run(&test.message("/pay", false), order(&test)).await.unwrap(), Answer::Elsewhere));
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_after_signing_sends_the_same_transaction() {
        let test = test_app();
        let progress = Progress { sent: Some(sent(&test, 0).await), ..shown() };
        stopped(&test, 0, &progress);
        assert!(matches!(run(&test.message("/pay", false), order(&test)).await.unwrap(), Answer::Elsewhere));
        assert!(test.chain.sent().is_empty(), "only the search works on it now");
        test.chain.rpc.calls.lock().unwrap().clear();
        follow_all(&test).await;
        let calls = test.chain.rpc.calls.lock().unwrap().clone();
        let first = calls.iter().find(|(_, method, _)| method != "getGenesisHash").unwrap();
        assert_eq!(first.1, "sendTransaction", "the user still waits for it");
        assert_eq!(test.chain.payments(), [progress.sent.unwrap().transaction.wire]);
        assert_eq!(texts(&test, "editMessageText"), ["✅ Paid"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_the_network_forgot_is_not_signed_again() {
        let test = test_app();
        test.chain.lose();
        let sent = sent(&test, 0).await;
        tokio::time::advance(Duration::from_secs(120)).await;
        for (seconds, finished) in [(110, false), (121, true)] {
            let sent = Sent { at: time::now_ms() - seconds * 1_000, ..sent.clone() };
            test.app.stores.payments.release(ACTION).unwrap();
            stopped(&test, 3, &Progress { sent: Some(sent), unclear: true, ..shown() });
            follow_all(&test).await;
            assert_eq!(claim(&test).finished, finished, "{seconds}");
        }
        let texts = texts(&test, "editMessageText");
        assert!(texts.len() == 1 && texts[0].starts_with("⛔ Transaction dropped\n"), "{texts:?}");
        assert!(test.chain.payments().len() <= 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_stays_unknown_after_a_day() {
        let test = test_app();
        let sent = sent(&test, 0).await;
        test.chain.lose();
        let is_down = no_statuses(&test);
        for (minutes, finished) in [(24 * 60 - 5, false), (24 * 60 + 1, true)] {
            is_down.store(!finished, Ordering::Relaxed);
            let sent = Sent { at: time::now_ms() - minutes * MINUTE, ..sent.clone() };
            test.app.stores.payments.release(ACTION).unwrap();
            stopped(&test, minutes, &Progress { sent: Some(sent), unclear: true, ..shown() });
            follow_all(&test).await;
            assert_eq!(claim(&test).finished, finished, "{minutes}");
        }
        let link = transaction_link(&test.app, &sent.transaction.signature);
        let texts = texts(&test, "editMessageText");
        assert!(texts.len() == 1 && texts[0].starts_with("❓") && texts[0].ends_with(&link), "{texts:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn the_search_goes_on_until_a_node_answers() {
        let test = test_app();
        test.chain.lose();
        let old = sent(&test, 24 * 60 + 1).await;
        stopped(&test, 24 * 60 + 1, &Progress { sent: Some(old.clone()), ..shown() });
        let is_down = no_statuses(&test);
        for _ in 0..2 {
            follow_all(&test).await;
            assert!(!claim(&test).finished);
            let texts = texts(&test, "editMessageText");
            assert!(texts.len() == 1 && texts[0].starts_with("⏳"), "{texts:?}");
        }
        is_down.store(false, Ordering::Relaxed);
        test.chain.set_status(&old.transaction.signature, status("finalized", Value::Null));
        follow_all(&test).await;
        assert!(claim(&test).finished);
        assert_eq!(texts(&test, "editMessageText").pop().unwrap(), "✅ Paid");
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_time_limits_of_a_payment_are_exact() {
        const AT: i64 = 1_000_000;
        for (unclear, age, sends, finished) in [
            (false, FOLLOWED, true, false),
            (false, FOLLOWED + 1, false, true),
            (true, TRANSACTION_LIFE - 1, false, false),
            (true, TRANSACTION_LIFE, true, false),
        ] {
            let test = test_app();
            test.chain.lose();
            let sent = Sent { at: AT, ..sent(&test, 0).await };
            stopped(&test, 0, &Progress { sent: Some(sent), unclear, ..shown() });
            follow(&test.app, ACTION.into(), AT + age).await.unwrap();
            assert_eq!((!test.chain.sent().is_empty(), claim(&test).finished), (sends, finished), "{unclear} {age}");
        }

        // A claim without a transaction waits as long as its update can come again and wait in line.
        let test = test_app();
        test.app.stores.payments.claim(ACTION, &shown(), AT).unwrap();
        let patience = i64::try_from((test.app.config.max_message_age + LINE_LIMIT).as_millis()).unwrap();
        for (age, finished) in [(patience, false), (patience + 1, true)] {
            follow(&test.app, ACTION.into(), AT + age).await.unwrap();
            assert_eq!(claim(&test).finished, finished, "{age}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_missing_transaction_proves_nothing_after_a_day() {
        let test = test_app();
        test.chain.lose();
        let old = sent(&test, 24 * 60 + 1).await;
        tokio::time::advance(Duration::from_secs(120)).await;
        let link = transaction_link(&test.app, &old.transaction.signature);
        let nobody_knows = format!("❓ <b>Result unknown</b>\n\nThe bot found no result for this transaction in a day, so it stopped looking. Check the transaction and your balance before you try again.\n\n{link}");
        for unclear in [false, true] {
            test.app.stores.payments.release(ACTION).unwrap();
            stopped(&test, 24 * 60 + 1, &Progress { sent: Some(old.clone()), unclear, ..shown() });
            follow_all(&test).await;
            assert_eq!(texts(&test, "editMessageText").pop().unwrap(), nobody_knows, "{unclear}");
            assert!(claim(&test).finished);
        }
        assert!(test.chain.sent().is_empty(), "nothing is sent after such a time");

        test.app.stores.payments.release(ACTION).unwrap();
        stopped(&test, 24 * 60 + 1, &Progress { sent: Some(old.clone()), ..shown() });
        test.chain.set_status(&old.transaction.signature, status("finalized", Value::Null));
        follow_all(&test).await;
        assert_eq!(texts(&test, "editMessageText").pop().unwrap(), "✅ Paid");
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_is_shown_only_after_it_is_stored() {
        // What the network does first, the field that cannot be stored, and the later result.
        for (first, field) in [("pays", "ending"), ("refuses", "ending"), ("loses", "unclear")] {
            let test = test_app();
            fund(&test, 2 * SOL, &[]);
            let value = if field == "unclear" { "true" } else { "{" };
            let trigger = format!(
                "CREATE TRIGGER stuck BEFORE UPDATE ON wallet_payments
                 WHEN NEW.progress LIKE '%\"{field}\":{value}%' BEGIN SELECT RAISE(FAIL, 'stuck'); END"
            );
            test.sql(FILE, &trigger);
            let refused = Arc::new(AtomicBool::new(first == "refuses"));
            let refuses = refused.clone();
            test.chain.rpc.on(move |_, method, _| {
                let is_refused = method == "sendTransaction" && refuses.load(Ordering::Relaxed);
                is_refused.then(|| Err(refusal(json!("AccountNotFound"), &[])))
            });
            if first == "loses" {
                test.chain.lose();
            }
            let answer = run(&test.message("/pay", false), order(&test)).await.unwrap();
            assert!(matches!(answer, Answer::Elsewhere), "{first}: {answer:?}");
            assert_eq!(texts(&test, "editMessageText"), Vec::<String>::new(), "{first}");
            assert!(!claim(&test).finished);

            test.sql(FILE, "DROP TRIGGER stuck");
            refused.store(false, Ordering::Relaxed);
            let signature = claim(&test).progress.sent.unwrap().transaction.signature;
            test.chain.set_status(&signature, status("confirmed", Value::Null));
            follow_all(&test).await;
            let shown = texts(&test, "editMessageText");
            assert!(shown.len() == 1 && shown[0].starts_with("✅ 1000000000"), "{first}: {shown:?}");
            assert!(claim(&test).finished);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn too_little_sol_for_a_new_wallet_names_the_least_amount() {
        // Account 0 is the sender, account 1 the recipient.
        for (account, start) in [
            (0, "💰 Not enough SOL\n"),
            (1, "⚠️ Amount too small\nThe wallet that gets it has no SOL yet. Send at least 0.000891 SOL."),
        ] {
            let test = test_app();
            fund(&test, 2 * SOL, &[]);
            test.chain.rpc.on(move |_, method, _| {
                let failure = json!({ "InsufficientFundsForRent": { "account_index": account } });
                (method == "sendTransaction").then(|| Err(refusal(failure, &[])))
            });
            run(&test.message("/pay", false), order(&test)).await.unwrap();
            let text = &texts(&test, "editMessageText")[0];
            assert!(text.starts_with(start), "{account}: {text}");
            assert!(claim(&test).finished);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_was_never_stored_is_not_sent_and_the_user_knows() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.sql(
            FILE,
            "CREATE TRIGGER stuck BEFORE UPDATE OF progress ON wallet_payments BEGIN SELECT RAISE(FAIL, 'stuck'); END",
        );
        let answer = run(&test.message("/pay", false), order(&test)).await.unwrap();
        assert!(matches!(answer, Answer::Failed(WalletError::NotSaved { .. })), "{answer:?}");
        assert!(test.chain.sent().is_empty());
        let shown = texts(&test, "editMessageText");
        assert!(shown.len() == 1 && !shown[0].starts_with("⏳"), "{shown:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_that_telegram_did_not_take_is_shown_again() {
        let test = test_app();
        let ending = Some(Ending { paid: true, text: "✅ Paid".into() });
        stopped(&test, 0, &Progress { ending, ..shown() });
        test.tg.limit("editMessageText", 120);
        follow_all(&test).await;
        assert!(!claim(&test).finished);
        follow_all(&test).await;
        assert!(claim(&test).finished);
        assert_eq!(texts(&test, "editMessageText"), ["✅ Paid", "✅ Paid"]);
        follow_all(&test).await;
        assert_eq!(texts(&test, "editMessageText").len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_holds_the_line_for_one_minute_of_waits() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.tg.limit("sendMessage", 30);
        test.tg.limit("editMessageText", 31);
        let answer = patience::limited(run(&test.message("/pay", false), order(&test))).await.unwrap();
        assert!(matches!(answer, Answer::Paid) && !claim(&test).finished, "{answer:?}");
        assert_eq!(texts(&test, "editMessageText").len(), 1, "a longer wait is for the search");
        follow_all(&test).await;
        assert!(claim(&test).finished && texts(&test, "editMessageText")[1].starts_with("✅"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_without_its_message_is_a_new_answer() {
        let test = test_app();
        for is_chat_gone in [false, true] {
            let ending = Some(Ending { paid: true, text: "✅ Paid".into() });
            test.app.stores.payments.release(ACTION).unwrap();
            stopped(&test, 0, &Progress { ending, ..shown() });
            test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
            if is_chat_gone {
                test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked");
            }
            follow_all(&test).await;
            assert!(claim(&test).finished);
        }
        let answer = &test.tg.calls("sendMessage")[0];
        assert_eq!((&answer["text"], &answer["reply_parameters"]["message_id"]), (&json!("✅ Paid"), &json!(50)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_never_had_a_message_ends_without_one() {
        // The update can be a minute old when it comes again, and then it waits in line.
        let patience = MINUTE + LINE_LIMIT.as_millis() as i64;
        for (age, is_over) in [(patience - 5_000, false), (patience + 1, true)] {
            let test = test_app();
            test.app.stores.payments.claim(ACTION, &Progress::default(), time::now_ms() - age).unwrap();
            follow_all(&test).await;
            assert_eq!(claim(&test).finished, is_over, "{age}");
            assert!(test.tg.methods().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_unclear_payment_without_a_message_is_still_followed() {
        let test = test_app();
        test.chain.lose();
        let sent = sent(&test, 0).await;
        stopped(&test, 0, &Progress { sent: Some(sent.clone()), ..Progress::default() });
        follow_all(&test).await;
        assert!(claim(&test).progress.unclear && !claim(&test).finished);
        test.chain.set_status(&sent.transaction.signature, status("confirmed", Value::Null));
        follow_all(&test).await;
        assert!(claim(&test).finished && test.tg.methods().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_stop_the_search_leaves_the_next_payments_alone() {
        let test = test_app();
        let ending = Some(Ending { paid: true, text: "✅ Paid".into() });
        let progress = Progress { ending, ..shown() };
        for payment in 0..=SEARCHES {
            test.app.stores.payments.claim(&format!("payment {payment}"), &progress, time::now_ms()).unwrap();
            test.tg.delay("editMessageText", Duration::from_secs(2));
        }
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            test.app.shutdown.trigger();
        };
        tokio::join!(follow_all(&test), stop);
        assert_eq!(texts(&test, "editMessageText").len(), SEARCHES);
        assert_eq!(test.app.stores.payments.open_actions().unwrap().len(), 1, "the next start shows it");
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_ended_since_the_list_was_read_is_left_alone() {
        let test = test_app();
        follow(&test.app, ACTION.into(), time::now_ms()).await.unwrap();
        let ending = Some(Ending { paid: true, text: "✅ Paid".into() });
        stopped(&test, 0, &Progress { ending, ..shown() });
        test.app.stores.payments.finish(ACTION).unwrap();
        follow(&test.app, ACTION.into(), time::now_ms()).await.unwrap();
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_that_nobody_can_read_is_still_followed() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.chain.lose();
        test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
        // The first message says that the payment is on its way, the second one replaces it.
        test.tg.answer("sendMessage", Ok(json!({ "ok": true, "result": message(50, WAITING, false) })));
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
        run(&test.message("/pay", false), order(&test)).await.unwrap();
        let progress = claim(&test).progress;
        assert!(progress.unclear && !claim(&test).finished);
        test.chain.set_status(&progress.sent.unwrap().transaction.signature, status("confirmed", Value::Null));
        follow_all(&test).await;
        assert!(claim(&test).finished);
    }

    #[tokio::test(start_paused = true)]
    async fn a_node_that_takes_no_payments_can_still_know_the_result() {
        let test = test_app();
        let sent = sent(&test, 1).await;
        stopped(&test, 1, &Progress { sent: Some(sent.clone()), ..shown() });
        test.chain.rpc.on(|_, method, _| {
            (method == "sendTransaction").then(|| Err(RpcError::json_rpc(-32000, "the node is behind")))
        });
        test.chain.set_status(&sent.transaction.signature, status("confirmed", Value::Null));
        follow_all(&test).await;
        assert_eq!(texts(&test, "editMessageText"), ["✅ Paid"]);
        assert!(claim(&test).finished);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_cannot_be_read_does_not_stop_the_others() {
        let test = test_app();
        let paid = || Progress { ending: Some(Ending { paid: true, text: "✅ Paid".into() }), ..shown() };
        test.app.stores.payments.claim("broken", &paid(), 1).unwrap();
        test.sql(FILE, "UPDATE wallet_payments SET progress = '{'");
        stopped(&test, 0, &paid());
        follow_all(&test).await;
        assert!(claim(&test).finished);
        assert_eq!(test.app.stores.payments.open_actions().unwrap(), ["broken"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_database_that_takes_no_changes_does_not_hide_the_result() {
        let tip = Tip { from: 7, to: 8, notice: "💸".into(), details: None };
        for (tip, said) in [(None, vec![WAITING]), (Some(tip), vec![WAITING, "💸"])] {
            let test = test_app();
            fund(&test, 2 * SOL, &[]);
            test.sql(
                FILE,
                "CREATE TRIGGER stuck BEFORE UPDATE ON wallet_payments WHEN OLD.progress -> 'ending' ->> 'paid' \
                 BEGIN SELECT RAISE(FAIL, 'stuck'); END",
            );
            let answer = run(&test.message("/tip", false), Order { tip, ..order(&test) }).await.unwrap();
            assert!(matches!(answer, Answer::Paid));
            assert!(texts(&test, "editMessageText")[0].starts_with("✅ 1000000000"));
            assert!(!claim(&test).finished);
            follow_all(&test).await;
            assert_eq!(texts(&test, "sendMessage"), [WAITING]);
            test.sql(FILE, "DROP TRIGGER stuck");
            follow_all(&test).await;
            assert_eq!(texts(&test, "sendMessage"), said);
            assert!(claim(&test).finished);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_from_a_menu_stays_in_it_until_the_menu_is_used() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        let ctx = test.press("confirm", false);
        let at = ctx.at().unwrap();
        super::super::menu_used(&ctx, at);
        test.chain.lose();
        let answer = run(&ctx, Order { in_menu: true, ..order(&test) }).await.unwrap();
        assert!(matches!(answer, Answer::Failed(WalletError::OutcomeUnknown { .. })));
        assert!(test.tg.calls("sendMessage").is_empty());
        let waiting = &test.tg.calls("editMessageText")[0];
        assert_eq!((&waiting["text"], &waiting["message_id"]), (&json!(WAITING), &json!(5)));
        // The menu can be the caption of a video.
        let unclear = &test.tg.calls("editMessageCaption")[0];
        assert_eq!(unclear["reply_markup"], json!(keyboards::back_to_wallet()));

        super::super::menu_used(&ctx, at);
        let signature = claim(&test).progress.sent.unwrap().transaction.signature;
        test.chain.set_status(&signature, status("confirmed", Value::Null));
        follow_all(&test).await;
        assert_eq!(test.tg.calls("editMessageCaption").len(), 1);
        let result = &test.tg.calls("sendMessage")[0];
        assert!(result["text"].as_str().unwrap().starts_with("✅ 1000000000"));
        assert_eq!(result["reply_markup"], json!(keyboards::back_to_wallet()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_menu_is_known_before_it_shows_the_payment() {
        let test = test_app();
        test.tg.hang("editMessageText");
        let ctx = test.press("confirm", false);
        let run = run(&ctx, Order { in_menu: true, ..order(&test) });
        assert!(tokio::time::timeout(Duration::from_millis(1), run).await.is_err(), "Telegram did not answer");
        assert_eq!(claim(&test).progress.message, ctx.at());
    }

    #[tokio::test(start_paused = true)]
    async fn a_paid_tip_is_announced_once() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        let tip = Tip { from: 7, to: 8, notice: "💸 a <b>tip</b>".into(), details: None };
        let ctx = test.message("/tip", true);
        run(&ctx, Order { tip: Some(tip.clone()), ..order(&test) }).await.unwrap();
        let notice = &test.tg.calls("sendMessage")[1];
        assert_eq!((&notice["chat_id"], &notice["text"]), (&json!(8), &json!(tip.notice)));
        test.app.stores.games.save_player("a wallet", "8", None).unwrap();
        let wrapped = test.app.stores.games.wrapped_context("8", 0, time::now_ms() + 1).unwrap().unwrap();
        assert_eq!((wrapped.tips_sent, wrapped.tips_received), (0, 1));
        follow_all(&test).await;
        assert_eq!(test.tg.calls("sendMessage").len(), 2);

        // A person who never wrote to the bot does not get the notice, and the tip is good.
        test.tg.refuse("sendMessage", 403, "Forbidden: bot can't initiate conversation with a user");
        let progress = Progress {
            tip: Some(tip.clone()),
            sent: claim(&test).progress.sent,
            ending: Some(Ending { paid: true, text: "✅".into() }),
            ..shown()
        };
        test.app.stores.payments.release(ACTION).unwrap();
        stopped(&test, 0, &progress);
        follow_all(&test).await;
        assert!(claim(&test).finished);

        // No chat has such a number.
        let far = Progress { tip: Some(Tip { to: u64::MAX, ..tip.clone() }), ..progress.clone() };
        test.app.stores.payments.release(ACTION).unwrap();
        stopped(&test, 0, &far);
        follow_all(&test).await;
        assert!(claim(&test).finished);

        // No tip arrived, so nobody gets a notice.
        let failed = Progress { ending: Some(Ending { paid: false, text: "❌".into() }), ..progress };
        test.app.stores.payments.release(ACTION).unwrap();
        stopped(&test, 0, &failed);
        follow_all(&test).await;
        assert_eq!(test.tg.calls("sendMessage").len(), 3);
    }

    /// The time and the chat of the only tip.
    fn recorded(test: &TestApp) -> (i64, i64) {
        let file = rusqlite::Connection::open(test.dir.path().join("games.sqlite")).unwrap();
        file.query_row("SELECT recorded_at, chat_id FROM wrapped_tips", [], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
    }

    fn detailed(chat_id: i64) -> Tip {
        let details = TipDetails {
            chat_id,
            sender_name: "A".into(),
            recipient_name: "B".into(),
            amount: 1,
            ticker: "SOL".into(),
            decimals: 9,
            usd: None,
        };
        Tip { from: 7, to: 8, notice: "💸".into(), details: Some(details) }
    }

    #[tokio::test(start_paused = true)]
    async fn a_tip_that_cannot_be_recorded_is_recorded_later() {
        let mut test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.sql(
            "games.sqlite",
            "CREATE TRIGGER full BEFORE INSERT ON wrapped_tips BEGIN SELECT RAISE(FAIL, 'full'); END",
        );
        let answer = run(&test.message("/tip", true), Order { tip: Some(detailed(-100)), ..order(&test) }).await;
        assert!(matches!(answer.unwrap(), Answer::Paid));
        follow_all(&test).await;
        assert!(!claim(&test).finished);
        assert_eq!((texts(&test, "sendMessage"), texts(&test, "editMessageText").len()), (vec![WAITING.into()], 1));
        test.restart();
        test.sql("games.sqlite", "DROP TRIGGER full");
        for _ in 0..2 {
            follow_all(&test).await;
            assert_eq!(texts(&test, "sendMessage"), [WAITING, "💸"]);
        }
        assert_eq!(texts(&test, "editMessageText").len(), 1, "the sender knew the result already");
        let claim = claim(&test);
        assert!(claim.finished);
        assert_eq!(recorded(&test), (claim.progress.sent.unwrap().at, -100));
    }

    #[tokio::test(start_paused = true)]
    async fn a_tip_has_the_time_of_its_payment_and_the_new_id_of_its_chat() {
        let mut test = test_app();
        let sent = sent(&test, 90).await;
        let at = sent.at;
        let ending = Some(Ending { paid: true, text: "✅".into() });
        stopped(&test, 90, &Progress { tip: Some(detailed(-100)), sent: Some(sent), ending, ..shown() });
        services::migrate_chat(&test.app, -100, -200, 1, Keep::Old).unwrap();
        services::migrate_chat(&test.app, -300, -400, 1, Keep::Old).unwrap();
        test.restart();
        let games = &test.app.stores.games;
        assert_eq!([-100, -200, -300].map(|chat| games.current_chat(chat).unwrap()), [-200, -200, -400]);
        follow_all(&test).await;
        assert_eq!(recorded(&test), (at, -200));
    }

    /// Telegram refuses the message in group -100, and tells the ID that the group has now.
    fn moved(test: &TestApp) {
        let moved = json!({
            "ok": false, "error_code": 400, "parameters": { "migrate_to_chat_id": -200 },
            "description": "Bad Request: group chat was upgraded to a supergroup chat",
        });
        test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
        test.tg.answer("sendMessage", Ok(moved));
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_comes_to_the_new_id_of_a_group() {
        // The bot heard about the new ID before, or hears it with the refusal of the result.
        for heard_before in [true, false] {
            let test = test_app();
            let sent = sent(&test, 0).await;
            let ending = Some(Ending { paid: true, text: "✅ Paid".into() });
            let message = Some(MessageRef { chat_id: -100, message_id: 50 });
            stopped(&test, 0, &Progress { tip: Some(detailed(-100)), sent: Some(sent), ending, message, ..shown() });
            if heard_before {
                services::migrate_chat(&test.app, -100, -200, 1, Keep::Old).unwrap();
            } else {
                moved(&test);
            }
            follow_all(&test).await;
            let messages = test.tg.calls("sendMessage");
            let [.., result, notice] = messages.as_slice() else { panic!("{messages:?}") };
            assert_eq!((&result["chat_id"], &result["text"]), (&json!(-200), &json!("✅ Paid")), "{heard_before}");
            assert_eq!(result.get("reply_parameters"), None, "the message has another number there");
            assert_eq!(notice["text"], "💸");
            assert_eq!(messages.len(), if heard_before { 2 } else { 3 });
            assert_eq!(test.tg.calls("editMessageText").len(), usize::from(!heard_before));
            assert!(claim(&test).finished);
            assert_eq!(recorded(&test).1, -200);
        }
    }

    /// Without this text, the user could pay again.
    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_comes_to_the_new_id_of_a_group() {
        let test = test_app();
        test.chain.lose();
        let sent = sent(&test, 24 * 60 + 1).await;
        let message = Some(MessageRef { chat_id: -100, message_id: 50 });
        stopped(&test, 24 * 60 + 1, &Progress { sent: Some(sent), message, ..shown() });
        let _is_down = no_statuses(&test);
        moved(&test);
        for _ in 0..2 {
            follow_all(&test).await;
            let messages = test.tg.calls("sendMessage");
            assert_eq!(messages.len(), 2, "{messages:?}");
            assert_eq!(messages[1]["chat_id"], -200);
            let text = messages[1]["text"].as_str().unwrap();
            assert!(text.contains(&claim(&test).progress.sent.unwrap().transaction.signature), "{text}");
        }
        assert!(claim(&test).progress.unclear && !claim(&test).finished);
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_that_cannot_be_marked_as_told_is_told_once() {
        for tip in [None, Some(detailed(-100))] {
            let test = test_app();
            let is_tip = tip.is_some();
            let sent = sent(&test, 0).await;
            let ending = Some(Ending { paid: true, text: "✅ Paid".into() });
            stopped(&test, 0, &Progress { tip, sent: Some(sent), ending, ..shown() });
            test.sql(
                FILE,
                "CREATE TRIGGER full BEFORE UPDATE ON wallet_payments BEGIN SELECT RAISE(FAIL, 'full'); END",
            );
            for _ in 0..3 {
                follow_all(&test).await;
                assert_eq!(texts(&test, "editMessageText"), ["✅ Paid"], "tip: {is_tip}");
                assert!(!claim(&test).finished);
            }
            assert!(texts(&test, "sendMessage").is_empty(), "the notice waits, because it could come twice");
            test.sql(FILE, "DROP TRIGGER full");
            for _ in 0..2 {
                follow_all(&test).await;
                assert!(claim(&test).finished);
                assert_eq!(texts(&test, "editMessageText").len(), 1);
                assert_eq!(texts(&test, "sendMessage").len(), usize::from(is_tip));
            }
        }
    }

    /// The user of a failed payment can make another one, so the bot must not try this one again.
    #[tokio::test(start_paused = true)]
    async fn a_payment_whose_failure_was_told_is_not_made_again() {
        for in_menu in [false, true] {
            let test = test_app();
            let full = "CREATE TRIGGER full BEFORE UPDATE ON wallet_payments BEGIN SELECT RAISE(FAIL, 'full'); END";
            test.sql(FILE, full);
            let ctx = if in_menu { test.press("confirm", false) } else { test.message("/pay", false) };
            let order = || Order { in_menu, ..order(&test) };
            // Without money, nothing is signed.
            assert!(matches!(run(&ctx, order()).await.unwrap(), Answer::Failed(_)));
            let said = || test.tg.methods().iter().filter(|method| !method.starts_with("get")).count();
            let before = said();
            fund(&test, 2 * SOL, &[]);
            assert!(matches!(run(&ctx, order()).await.unwrap(), Answer::Elsewhere));
            assert_eq!(command_action(&ctx).unwrap(), None);
            test.sql(FILE, "DROP TRIGGER full");
            tokio::time::advance(Duration::from_secs(3_600)).await;
            follow(&test.app, ACTION.into(), time::now_ms() + 60 * MINUTE).await.unwrap();
            assert!(claim(&test).finished && test.chain.sent().is_empty(), "in_menu: {in_menu}");
            assert_eq!(said(), before, "the user knows the reason, in_menu: {in_menu}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_is_told_after_an_outage() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.chain.lose();
        (0..4).for_each(|_| test.tg.answer("editMessageText", lost()));
        run(&test.message("/pay", false), order(&test)).await.unwrap();
        let requests = texts(&test, "editMessageText").len();
        assert!(claim(&test).progress.untold, "{requests}");
        for _ in 0..2 {
            follow_all(&test).await;
            let texts = texts(&test, "editMessageText");
            assert_eq!(texts.len(), requests + 1);
            assert!(texts[requests].starts_with("⏳"), "{texts:?}");
            assert!(!claim(&test).progress.untold);
        }
    }

    /// The menu that the user opened during the outage stays.
    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_leaves_a_newer_menu_alone() {
        let test = test_app();
        let sent = sent(&test, 0).await;
        test.chain.lose();
        let at = MessageRef { chat_id: 7, message_id: 5 };
        let progress =
            Progress { sent: Some(sent), menu: true, message: Some(at), unclear: true, ..Progress::default() };
        stopped(&test, 0, &Progress { untold: true, ..progress });
        super::super::menu_used(&test.press("wallet", false), at);
        follow_all(&test).await;
        assert!(texts(&test, "sendMessage")[0].starts_with("⏳"));
        assert!(test.tg.calls("editMessageCaption").is_empty() && !claim(&test).progress.untold);
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_does_not_wait_for_the_moves_of_chats() {
        let test = test_app();
        fund(&test, 2 * SOL, &[]);
        test.sql("games.sqlite", "DROP TABLE moved_chats");
        run(&test.message("/withdraw", false), order(&test)).await.unwrap();
        assert!(texts(&test, "editMessageText")[0].starts_with("✅ 1000000000"));
        assert!(claim(&test).finished);
    }

    #[tokio::test(start_paused = true)]
    async fn the_notice_about_a_tip_is_sent_after_an_outage() {
        let lost = || Err(TgError::NoAnswer { method: "sendMessage".into(), reason: "connection reset".into() });
        let limited = json!({ "ok": false, "error_code": 429, "parameters": { "retry_after": 90 } });
        // One call repeats a lost request 3 times. It does not wait for a long rate limit.
        for trouble in [vec![lost(), lost(), lost(), lost()], vec![Ok(limited)]] {
            let test = test_app();
            fund(&test, 2 * SOL, &[]);
            let requests = trouble.len();
            test.tg.answer("sendMessage", Ok(json!({ "ok": true, "result": message(50, WAITING, false) })));
            trouble.into_iter().for_each(|answer| test.tg.answer("sendMessage", answer));
            let tip = Some(Tip { from: 7, to: 8, notice: "💸".into(), details: None });
            run(&test.message("/tip", false), Order { tip, ..order(&test) }).await.unwrap();
            assert_eq!(test.tg.calls("sendMessage").len(), 1 + requests);
            for _ in 0..2 {
                follow_all(&test).await;
                let sent = test.tg.calls("sendMessage");
                assert_eq!((sent.len(), &sent[requests + 1]["text"]), (requests + 2, &json!("💸")));
            }
            assert!(claim(&test).finished);
            assert_eq!(texts(&test, "editMessageText").len(), 1, "the sender knew the result already");
        }
    }

    #[tokio::test]
    async fn a_command_whose_payment_runs_is_already_made() {
        let test = test_app();
        let ctx = test.message("/tip", false);
        let action = command_action(&ctx).unwrap().unwrap();
        let turn = test.app.states.wallet.running.start(&action);
        assert_eq!(command_action(&ctx).unwrap(), None);
        drop(turn);
        assert_eq!(command_action(&ctx).unwrap(), Some(action));
    }

    #[tokio::test(start_paused = true)]
    async fn the_search_leaves_a_running_payment_alone_and_forgets_old_ones() {
        let test = test_app();
        let payments = &test.app.stores.payments;
        stopped(&test, 7, &shown());
        let turn = test.app.states.wallet.running.start(ACTION);
        follow_all(&test).await;
        assert!(test.tg.methods().is_empty());
        drop(turn);
        follow_all(&test).await;
        assert_eq!(texts(&test, "editMessageText"), [NOT_SENT]);

        let week = 7 * 24 * 60;
        for (action, minutes) in [("old", week + 1), ("newer", week - 1)] {
            payments.claim(action, &shown(), time::now_ms() - minutes * MINUTE).unwrap();
            payments.finish(action).unwrap();
        }
        follow_all(&test).await;
        assert!(payments.get("old").unwrap().is_none() && payments.get("newer").unwrap().is_some());
    }
}
