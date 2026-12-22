//! Payments that wait until their user presses Confirm.
//!
//! An approval belongs to the message that shows it. A new menu in that message replaces it, and
//! one press uses it up.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use timba_runtime::time;

use super::pay::{self, Answer, Order, Receipt, Transfer};
use crate::app::App;
use crate::error::PromptRefused;
use crate::keyboards::{self, Keyboard};
use crate::telegram::timed::Timed;
use crate::telegram::{Ctx, MessageRef, Outgoing, Place, Shown};
use crate::wallet::WalletError;

/// The toast for a button whose payment is gone.
pub(super) const EXPIRED: &str = "❌ Transaction expired or not found";
const NOT_YOURS: &str = "❌ Unauthorized transaction";
const CHAT_IS_BUSY: &str = "Telegram could not show the wallet card. Please try your reply again in a moment.";

/// What a user can approve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Request {
    Send {
        /// What the menu calls this token, see [`super::send`].
        token: String,
        ticker: String,
        transfer: Transfer,
        amount_text: String,
    },
    Wrap {
        lamports: u64,
    },
    /// Everything, as long as it is still this balance.
    Unwrap {
        lamports: u64,
    },
}

struct Approval {
    id: String,
    user: u64,
    request: Request,
}

#[derive(Default)]
pub(super) struct Approvals(Timed<MessageRef, Approval>);

/// The ID of a new approval, which nobody can guess.
pub fn new_id() -> String {
    let secret: [u8; 16] = rand::random();
    format!("tx_{}_{}", time::now_ms(), URL_SAFE_NO_PAD.encode(secret))
}

/// The name of the payment of an approval.
fn action(id: &str) -> String {
    format!("approval:{id}")
}

impl Approvals {
    pub fn add(&self, at: MessageRef, id: String, user: u64, request: Request) {
        self.0.insert(at, Approval { id, user, request });
    }

    /// Ends the wraps and unwraps of a user in this chat. Only the newest one shows the balances
    /// that the user saw last.
    pub fn cancel_conversions(&self, ctx: &Ctx) {
        let (chat, user) = (ctx.chat_id(), ctx.user_id());
        self.0.remove_where(|at, approval| {
            Some(at.chat_id) == chat && Some(approval.user) == user && !matches!(approval.request, Request::Send { .. })
        });
    }

    /// The request behind the pressed button. The error is the toast for the user.
    fn take(&self, ctx: &Ctx, id: &str) -> Result<Request, &'static str> {
        let at = ctx.at().ok_or(EXPIRED)?;
        let user = self.0.update(&at, |approval| (approval.id == id).then_some(approval.user)).flatten();
        if user.ok_or(EXPIRED)? != ctx.user_id().ok_or(EXPIRED)? {
            return Err(NOT_YOURS);
        }
        self.0.take(&at).map(|approval| approval.request).ok_or(EXPIRED)
    }
}

/// Whether the payment of an approval exists.
pub(super) fn has_payment(app: &App, id: &str) -> anyhow::Result<bool> {
    Ok(app.stores.payments.get(&action(id))?.is_some())
}

/// Takes the request that a press approves or cancels. `None` after the user read why there is
/// none.
pub(super) async fn take(ctx: &Ctx, id: &str) -> anyhow::Result<Option<Request>> {
    let toast = match ctx.app.states.wallet.approvals.take(ctx, id) {
        Ok(request) => return Ok(Some(request)),
        // This press came before. It opens no other menu, so its message still belongs to the
        // payment and says what became of it.
        Err(_) if has_payment(&ctx.app, id)? => {
            if let Some(at) = ctx.at() {
                ctx.app.states.wallet.presses.remove(&at);
            }
            ""
        }
        Err(toast) => toast,
    };
    ctx.answer(toast).await;
    Ok(None)
}

/// Shows a menu that a reply or a payment depends on, in place of a prompt that the user answered
/// or of the pressed menu. In a busy chat nothing changes, and the user can try again.
pub(super) async fn show_card(ctx: &Ctx, prompt: Option<MessageRef>, menu: Outgoing) -> anyhow::Result<Shown> {
    let place = prompt.map_or_else(Place::default, Place::at);
    ctx.show_in(place.required(), menu).await.map_err(|error| {
        if error.is_rate_limited() {
            PromptRefused::err(CHAT_IS_BUSY)
        } else {
            error.into()
        }
    })
}

/// Whether the wallet of a user lacks SOL for an amount and its fees. Balances change after a
/// menu showed them.
pub(super) async fn lacks_sol(app: &App, user: u64, lamports: u64) -> Result<bool, WalletError> {
    let owner = app.wallet.address(user)?;
    let (balance, fees) = tokio::join!(app.wallet.fresh_sol_balance(&owner), app.wallet.fee_budget());
    let balance = balance?;
    Ok(lamports.checked_add(fees.single_transaction).is_none_or(|needed| needed > balance))
}

/// The toasts for the end of a payment.
#[derive(Clone, Copy)]
pub(super) struct Toasts {
    pub paid: &'static str,
    pub unclear: &'static str,
    pub failed: &'static str,
}

/// Shows in place of the menu why a payment did not start.
pub(super) async fn fail(ctx: &Ctx, text: String, toast: &str) -> anyhow::Result<()> {
    ctx.show(Outgoing::html(text).keyboard(keyboards::back_to_wallet())).await?;
    ctx.answer(toast).await;
    Ok(())
}

/// Makes a payment that the user approved, in place of the menu.
pub(super) async fn pay(
    ctx: &Ctx,
    id: &str,
    transfer: Transfer,
    waiting: String,
    receipt: Receipt,
    toasts: Toasts,
) -> anyhow::Result<()> {
    let order = Order {
        action: action(id),
        owner: ctx.require_user()?,
        transfer,
        waiting: Outgoing::html(waiting).keyboard(Keyboard::new().build()),
        in_menu: true,
        receipt,
        tip: None,
    };
    let toast = match pay::run(ctx, order).await? {
        Answer::Paid => toasts.paid,
        Answer::Failed(error) if error.is_outcome_unknown() => toasts.unclear,
        Answer::Failed(WalletError::WrappedSolEmpty | WalletError::NoWrappedSolAccount) => "ℹ️ No WSOL to unwrap",
        Answer::Failed(_) => toasts.failed,
        Answer::Elsewhere => "",
    };
    ctx.answer(toast).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{alice, message, test_app, TestApp};

    const WRAP: Request = Request::Wrap { lamports: 5 };

    fn send() -> Request {
        let transfer = Transfer::AllSol { to: timba_protocol::Address([9; 32]) };
        Request::Send { token: "native-sol".into(), ticker: "SOL".into(), transfer, amount_text: "MAX".into() }
    }

    fn at(chat_id: i64, message_id: i32) -> MessageRef {
        MessageRef { chat_id, message_id }
    }

    /// A press of someone under message 5 of the group.
    fn press(test: &TestApp, user: u64) -> Ctx {
        let mut from = alice();
        from["id"] = json!(user);
        test.ctx(json!({ "update_id": 1, "callback_query": {
            "id": "cb1", "from": from, "chat_instance": "1", "data": "x", "message": message(5, "menu", true),
        }}))
    }

    #[test]
    fn an_id_is_new_each_time() {
        let (one, two) = (new_id(), new_id());
        assert_ne!(one, two);
        let parts: Vec<&str> = one.split('_').collect();
        assert_eq!((parts[0], parts[1].len()), ("tx", 13));
        assert_eq!(one.len(), 3 + 13 + 1 + 22);
        assert!(format!("confirm_unwrap_{one}").len() <= 64, "Telegram takes at most 64 bytes");
    }

    #[tokio::test]
    async fn only_its_user_can_approve_and_only_once() {
        let test = test_app();
        let approvals = &test.app.states.wallet.approvals;
        approvals.add(at(-100, 5), "a".into(), 7, WRAP);
        assert_eq!(approvals.take(&press(&test, 8), "a"), Err(NOT_YOURS));
        assert_eq!(approvals.take(&press(&test, 7), "b"), Err(EXPIRED));
        assert_eq!(approvals.take(&press(&test, 7), "a"), Ok(WRAP));
        assert_eq!(approvals.take(&press(&test, 7), "a"), Err(EXPIRED));
        assert_eq!(take(&press(&test, 7), "a").await.unwrap(), None);
        assert_eq!(test.tg.calls("answerCallbackQuery")[0]["text"], EXPIRED);
        approvals.add(at(-100, 6), "a".into(), 7, WRAP);
        assert_eq!(approvals.take(&press(&test, 7), "a"), Err(EXPIRED), "another message");
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_was_made_before_adds_nothing() {
        let test = test_app();
        super::super::testing::usual(&test);
        let transfer = Transfer::Sol { to: timba_protocol::Address([9; 32]), lamports: 5_000_000 };
        for toast in ["paid", ""] {
            let toasts = Toasts { paid: "paid", unclear: "unclear", failed: "failed" };
            pay(&press(&test, 7), "a", transfer, "⏳".into(), Box::new(|_, _| "✅".into()), toasts).await.unwrap();
            assert_eq!(test.tg.calls("answerCallbackQuery").pop().unwrap()["text"].as_str().unwrap_or_default(), toast);
        }
        assert_eq!(test.chain.payments().len(), 1);
        // A second press on Confirm shows no other menu, so the message still belongs to the payment.
        let ctx = press(&test, 7);
        let at = ctx.at().unwrap();
        super::super::menu_used(&ctx, at);
        assert_eq!(take(&ctx, "b").await.unwrap(), None);
        assert!(test.app.states.wallet.presses.get(&at).is_some());
        assert_eq!(take(&ctx, "a").await.unwrap(), None);
        assert!(test.app.states.wallet.presses.get(&at).is_none());
        // Telegram can leave out the message of a press.
        let mut update = json!(*ctx.update);
        update["callback_query"]["message"].take();
        assert_eq!(take(&test.ctx(update), "a").await.unwrap(), None);
        assert_eq!(test.tg.calls("answerCallbackQuery").pop().unwrap()["text"].as_str().unwrap_or_default(), "");
    }

    #[tokio::test(start_paused = true)]
    async fn a_balance_must_cover_the_amount_and_the_fee() {
        let test = test_app();
        super::super::testing::fund(&test, 2_000_000, &[]);
        let most = 2_000_000 - test.app.wallet.fee_budget().await.single_transaction;
        for (lamports, lacks) in [(most, false), (most + 1, true), (u64::MAX, true)] {
            assert_eq!(lacks_sol(&test.app, 7, lamports).await, Ok(lacks), "{lamports}");
        }
    }

    #[tokio::test]
    async fn a_card_that_telegram_refuses_is_not_a_busy_chat() {
        let test = test_app();
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked from the supergroup chat");
        let error = show_card(&test.message("5", true), None, Outgoing::text("a card")).await.unwrap_err();
        assert!(!error.is::<PromptRefused>(), "{error:#}");
    }

    #[tokio::test]
    async fn a_new_conversion_ends_the_others_of_the_user_in_the_chat() {
        let test = test_app();
        let approvals = &test.app.states.wallet.approvals;
        for (chat, message, user, request) in
            [(-100, 5, 7, WRAP), (-100, 6, 7, Request::Unwrap { lamports: 5 }), (-100, 7, 8, WRAP), (-200, 5, 7, WRAP)]
        {
            approvals.add(at(chat, message), "a".into(), user, request);
        }
        approvals.add(at(-100, 8), "a".into(), 7, send());
        approvals.cancel_conversions(&press(&test, 7));
        let left = |chat, message| approvals.0.take(&at(chat, message)).is_some();
        assert_eq!([left(-100, 5), left(-100, 6)], [false; 2]);
        assert_eq!([left(-100, 7), left(-200, 5), left(-100, 8)], [true; 3]);
    }
}
