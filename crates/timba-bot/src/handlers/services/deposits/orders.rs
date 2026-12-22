//! The life of a Lightning order: made once, followed until its SOL is in the wallet.

use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use serde_json::{json, Value};
use timba_protocol::Address;
use timba_runtime::solana::rpc::{TransactionInfo, NEWEST_TRANSACTION_VERSION};
use timba_runtime::time::now_ms;
use timba_runtime::{error, info, warn, Shutdown};

use super::fixedfloat::{invoice_asks_for, sats, Problem};
use super::{text, Lightning};
use crate::amounts;
use crate::app::App;
use crate::store::lightning::{Deposit, DepositState, Order, OrderStatus, OrderType};
use crate::store::readable;
use crate::telegram::MessageRef;

const PERIOD: Duration = Duration::from_secs(10);
/// The time between two questions about an open order.
const POLL_MS: i64 = 30_000;
/// The same for an order that waits for a person or that already ended, and after many failures.
const SLOW_POLL_MS: i64 = 300_000;

/// Follows open Lightning deposits until the shutdown. Without a configuration it only waits.
pub async fn follow_deposits(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    if let Some(lightning) = Lightning::new(&app) {
        lightning.journal.recover()?;
        let mut ticks = tokio::time::interval(PERIOD);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                () = shutdown.wait() => return Ok(()),
                _ = ticks.tick() => {}
            }
            if let Err(error) = lightning.follow().await {
                error!("Could not follow the Lightning deposits: {error:#}");
            }
        }
    }
    shutdown.wait().await;
    Ok(())
}

/// Accepts a quote and asks for its order, whatever happens to the caller. Gives the deposit as it
/// is then.
pub async fn create(app: &Arc<App>, deposit: Deposit) -> anyhow::Result<Deposit> {
    let work = {
        let app = app.clone();
        async move {
            let lightning = Lightning::new(&app).context("Lightning deposits are off")?;
            lightning.create(&deposit).await
        }
    };
    app.tasks.spawn("Lightning order", work).await?.context("The order task ended early")?
}

impl Lightning<'_> {
    async fn create(&self, deposit: &Deposit) -> anyhow::Result<Deposit> {
        let Deposit { id, owner, .. } = deposit;
        if self.journal.admit(id, *owner, now_ms())? {
            let state = match self.fixedfloat.create(deposit.sats, &deposit.destination).await {
                Ok(order) => {
                    // The token is the only way back to the order, so it is stored before all checks.
                    let stored = self.journal.update(id, DepositState::Unknown, Some(&order), 0, 0);
                    stored.with_context(|| format!("The FixedFloat order {} could not be stored", order.id))?;
                    if is_payable(&order, deposit, now_ms()) {
                        DepositState::Active
                    } else {
                        DepositState::Unknown
                    }
                }
                Err(Problem::Unclear) => DepositState::Unknown,
                Err(Problem::Refused(_) | Problem::NotDone) => DepositState::Failed,
            };
            self.journal.update(id, state, None, now_ms() + POLL_MS, 0)?;
        } else {
            // The quote is too old, or someone already used it.
            self.journal.cancel_quote(id, *owner)?;
        }
        self.journal.deposit(id)?.context("The deposit is gone")
    }

    /// Asks once about every deposit that is due, and shows what changed.
    pub(super) async fn follow(&self) -> anyhow::Result<()> {
        for deposit in self.app.while_running(readable(self.journal.due(now_ms())?)) {
            match self.progress(&deposit).await {
                Ok((state, order)) => {
                    let wait = match state {
                        DepositState::Expired | DepositState::Emergency => SLOW_POLL_MS,
                        _ => POLL_MS,
                    };
                    self.journal.update_checked(&deposit, state, Some(&order), now_ms() + wait, 0)?;
                    if state == DepositState::Completed {
                        self.app.wallet.forget(&Address::parse(&deposit.destination)?);
                    }
                }
                Err(error) => {
                    warn!("Could not check the Lightning deposit {}: {error:#}", deposit.id);
                    let wait = (POLL_MS << deposit.attempts.min(4)).min(SLOW_POLL_MS);
                    let attempts = deposit.attempts.saturating_add(1);
                    self.journal.update_checked(&deposit, deposit.state, None, now_ms() + wait, attempts)?;
                }
            }
        }
        for (deposit, message_id) in self.app.while_running(readable(self.journal.notifications()?)) {
            if let Err(error) = self.notify(&deposit, message_id).await {
                warn!("Could not show the Lightning deposit {}: {error:#}", deposit.id);
            }
        }
        Ok(())
    }

    /// What is known about a deposit now.
    async fn progress(&self, deposit: &Deposit) -> anyhow::Result<(DepositState, Order)> {
        let stored = deposit.order.as_ref().context("It has no order")?;
        // FixedFloat already said that it paid, so only the chain can say more. It also forgets old orders.
        if deposit.state == DepositState::Settling && self.has_arrived(deposit, stored).await? {
            return Ok((DepositState::Completed, stored.clone()));
        }
        let token = stored.token.as_deref().context("Its order has no token")?;
        let order = self.fixedfloat.order(&stored.id, token).await?;
        anyhow::ensure!(order.id == stored.id && order.kind == stored.kind, "FixedFloat answered about another order");
        anyhow::ensure!(is_for(&order, deposit), "The order does not match the deposit");
        let state = match order.status {
            OrderStatus::Expired => DepositState::Expired,
            OrderStatus::Emergency => DepositState::Emergency,
            OrderStatus::Done if self.has_arrived(deposit, &order).await? => DepositState::Completed,
            OrderStatus::Done => DepositState::Settling,
            _ => DepositState::Active,
        };
        Ok((state, Order { token: stored.token.clone(), ..order }))
    }

    /// Whether the payment that FixedFloat reports is final on the chain and brought its amount.
    async fn has_arrived(&self, deposit: &Deposit, order: &Order) -> anyhow::Result<bool> {
        let Some((id, amount)) = order.to.tx.as_ref().and_then(|tx| tx.id.as_ref().zip(tx.amount.as_ref())) else {
            return Ok(false);
        };
        let lamports = amounts::parse(amount, 9)?;
        let config = json!({
            "commitment": "finalized", "encoding": "json",
            "maxSupportedTransactionVersion": NEWEST_TRANSACTION_VERSION,
        });
        let transaction = self.app.wallet.rpc().request("getTransaction", json!([id, config])).await?;
        Ok(TransactionInfo::from_value(transaction)
            .is_some_and(|transaction| received(&transaction, &deposit.destination) >= lamports.into()))
    }

    async fn notify(&self, deposit: &Deposit, message_id: i32) -> anyhow::Result<()> {
        // Another menu can take over the message while Telegram is slow.
        let is_wanted = {
            let (app, id) = (self.app.clone(), deposit.id.clone());
            move || {
                let deposit = app.stores.lightning.as_ref().and_then(|journal| journal.deposit(&id).ok().flatten());
                deposit.is_some_and(|deposit| deposit.message_id == Some(message_id))
            }
        };
        let tg = self.app.tg.while_wanted(is_wanted);
        let at = MessageRef { chat_id: deposit.owner.try_into()?, message_id };
        let card = text::card(deposit, now_ms()).no_preview();
        let shown = match tg.edit_text(at, &card).await {
            Err(error) if error.has_nothing_to_edit() => tg.edit_caption(at, &card).await,
            shown => shown,
        };
        match shown {
            // The user deleted the message or blocked the bot, or the message already says it.
            Err(error) if error.is_refused() => info!("A deposit card stays as it is: {error}"),
            shown => shown?,
        }
        Ok(self.journal.mark_notified(deposit)?)
    }
}

/// Whether this order moves the money of this deposit.
fn is_for(order: &Order, deposit: &Deposit) -> bool {
    order.from.code == "BTCLN"
        && order.to.code == "SOL"
        && order.to.address == deposit.destination
        && sats(&order.from.amount) == Ok(deposit.sats)
}

/// Whether the user can pay the invoice of a new order.
pub(super) fn is_payable(order: &Order, deposit: &Deposit, now: i64) -> bool {
    is_for(order, deposit)
        && order.kind == OrderType::Float
        && invoice_asks_for(&order.from.address, deposit.sats)
        && order.time.expiration.saturating_mul(1000) > now
}

/// The lamports that a successful transaction added to an account.
fn received(transaction: &TransactionInfo, account: &str) -> u128 {
    let keys = transaction.account_keys();
    let Some(index) = keys.iter().position(|key| key == account).filter(|_| transaction.err.is_none()) else {
        return 0;
    };
    let balance = |list: &str| lamports(&transaction.raw["meta"][list][index]);
    match (balance("preBalances"), balance("postBalances")) {
        (Some(before), Some(after)) => after.saturating_sub(before),
        _ => 0,
    }
}

/// Lamports as a node writes them: a whole number in any form of JSON, or digits in a text.
fn lamports(value: &Value) -> Option<u128> {
    let whole = |number: f64| (number.fract() == 0.0 && (0.0..9e15).contains(&number)).then_some(number as u128);
    match value {
        Value::Number(number) => number.as_u64().map(u128::from).or_else(|| whole(number.as_f64()?)),
        Value::String(digits) => digits.parse().ok(),
        _ => None,
    }
}
