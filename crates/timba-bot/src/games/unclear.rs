//! Payments for games whose result nobody knows yet.
//!
//! While an earlier payment can still land, nobody signs another one for the same action. The
//! contract refuses a second join and a second refund of a player, so this only saves fees and
//! wrong answers there. For everything else it is the only protection.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

use timba_protocol::Address;
use timba_runtime::solana::rpc::RpcError;

use crate::app::App;
use crate::wallet::{Payment, Prepared, WalletError};

/// The blocks in which a signed transaction can land.
const BLOCKHASH_LIFE: u64 = 151;

/// What a payment does. The game comes first, and then the wallet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Action {
    Join(Address, Address),
    Refund(Address, Address),
    Close(Address),
    /// The wallet gets wrapped SOL for the stake of a game.
    Wrap(Address),
}

impl Action {
    fn game(&self) -> Option<&Address> {
        match self {
            Self::Join(game, _) | Self::Refund(game, _) | Self::Close(game) => Some(game),
            Self::Wrap(_) => None,
        }
    }
}

#[derive(Debug, Clone)]
struct Sent {
    signature: String,
    last_valid_block_height: u64,
}

#[derive(Default)]
pub(super) struct Unclear {
    sent: Mutex<HashMap<Action, Sent>>,
    /// The height of the chain when the bot first asked after its start.
    first_height: OnceLock<u64>,
}

impl Unclear {
    fn sent(&self) -> MutexGuard<'_, HashMap<Action, Sent>> {
        self.sent.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn forget(&self, game: &Address) {
        self.sent().retain(|action, _| action.game() != Some(game));
    }
}

/// Remembers a payment that the database knows from before a restart.
pub(super) async fn recall(app: &App, action: Action, signature: &str) -> Result<(), RpcError> {
    let unclear = &app.games.unclear;
    if unclear.sent().contains_key(&action) {
        return Ok(());
    }
    // Its last block is not known, but it was signed before now.
    let last_valid_block_height = app.wallet.rpc().get_chain_position().await?.block_height + BLOCKHASH_LIFE;
    unclear.sent().insert(action, Sent { signature: signature.into(), last_valid_block_height });
    Ok(())
}

/// The earlier payment for an action that worked, or `None` when a new one is safe. An error means
/// that nobody knows yet.
pub(super) async fn landed(app: &App, action: Action) -> Result<Option<String>, WalletError> {
    let sent = app.games.unclear.sent().get(&action).cloned();
    let Some(sent) = sent else { return Ok(None) };
    match app.wallet.check(&sent.signature, sent.last_valid_block_height).await {
        Err(error) if error.is_outcome_unknown() => Err(error),
        result => {
            app.games.unclear.sent().remove(&action);
            Ok(result.is_ok().then_some(sent.signature))
        }
    }
}

/// Pays for an action, unless an earlier payment for it worked or can still land. `save` gets each
/// transaction before it is sent. Returns the signature of the payment that worked.
pub(super) async fn pay_once(
    app: &App,
    action: Action,
    payment: &Payment,
    mut save: impl FnMut(&Prepared) -> anyhow::Result<()> + Send,
) -> Result<String, WalletError> {
    if let Some(signature) = landed(app, action).await? {
        return Ok(signature);
    }
    let unclear = &app.games.unclear;
    let remember = |prepared: &Prepared| {
        save(prepared)?;
        let Prepared { signature, last_valid_block_height, .. } = prepared.clone();
        unclear.sent().insert(action, Sent { signature, last_valid_block_height });
        Ok(())
    };
    let result = app.wallet.pay_with(payment, remember, None).await;
    if !matches!(&result, Err(error) if error.is_outcome_unknown()) {
        unclear.sent().remove(&action);
    }
    result
}

/// Whether every payment that the bot signed before its start is on the chain or expired. The
/// database does not have the signatures of refunds.
pub(super) async fn is_past_start(app: &App) -> Result<bool, RpcError> {
    let height = app.wallet.rpc().get_chain_position().await?.block_height;
    Ok(height > app.games.unclear.first_height.get_or_init(|| height) + BLOCKHASH_LIFE)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use timba_runtime::solana::instructions::transfer_sol;

    use super::super::testing::{table, Fate, SOL};
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn an_action_is_paid_once() {
        let table = table();
        let (app, from) = (&table.test.app, table.user(7, SOL, 0));
        let to = table.user(8, SOL, 0);
        let payment = || Payment::new("test", &app.wallet.signer(7).unwrap(), vec![transfer_sol(&from, &to, 1_000)]);
        let action = Action::Close(Address([1; 32]));
        assert_eq!(landed(app, action).await.unwrap(), None);
        let mut saved = Vec::new();
        let mut pay = async || {
            let save = |prepared: &Prepared| {
                saved.push(prepared.signature.clone());
                Ok(())
            };
            pay_once(app, action, &payment(), save).await
        };
        table.chain().fates.push_back(Fate::Late(Duration::from_secs(50)));
        let first = pay().await.unwrap_err();
        assert!(first.is_outcome_unknown());
        assert!(pay().await.unwrap_err().is_outcome_unknown());
        table.wait(Duration::from_secs(10)).await;
        assert_eq!(Some(pay().await.unwrap().as_str()), first.signature(), "the first one counts");
        assert_ne!(Some(pay().await.unwrap().as_str()), first.signature(), "a new action pays again");
        table.chain().fates.push_back(Fate::Fails(1));
        assert!(!pay().await.unwrap_err().is_outcome_unknown());
        assert_eq!(landed(app, action).await.unwrap(), None);
        assert_eq!(saved.len(), 3);
        assert_eq!(table.sol(&to), SOL + 2_000);
        let refused = pay_once(app, action, &payment(), |_| anyhow::bail!("disk full")).await;
        assert!(matches!(refused, Err(WalletError::NotSaved { .. })));
        assert_eq!(table.payments().len(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_payment_keeps_its_place_until_it_cannot_land() {
        let table = table();
        let (app, unclear) = (&table.test.app, &table.test.app.games.unclear);
        let (game, player) = (Address([1; 32]), Address([2; 32]));
        let (join, refund) = (Action::Join(game, player), Action::Refund(game, player));
        recall(app, join, "from the database").await.unwrap();
        table.wait(Duration::from_secs(30)).await;
        // A second look at the database does not renew the time.
        recall(app, join, "from the database").await.unwrap();
        assert!(landed(app, join).await.unwrap_err().is_outcome_unknown());
        table.wait(Duration::from_secs(32)).await;
        assert_eq!(landed(app, join).await.unwrap(), None);

        recall(app, join, "s").await.unwrap();
        recall(app, refund, "s").await.unwrap();
        recall(app, Action::Close(player), "s").await.unwrap();
        unclear.forget(&game);
        assert_eq!(unclear.sent().keys().copied().collect::<Vec<_>>(), [Action::Close(player)]);
        recall(app, Action::Wrap(player), "s").await.unwrap();
        unclear.forget(&player);
        assert_eq!(unclear.sent().keys().copied().collect::<Vec<_>>(), [Action::Wrap(player)]);
    }

    #[tokio::test(start_paused = true)]
    async fn payments_from_before_the_start_are_over_after_a_minute() {
        let table = table();
        // The chain makes a block every 400 ms, so 151 blocks take 60.4 seconds.
        for (millis, expected) in [(0, false), (60_000, false), (400, false), (400, true)] {
            table.wait(Duration::from_millis(millis)).await;
            assert_eq!(is_past_start(&table.test.app).await.unwrap(), expected, "{millis}");
        }
    }
}
