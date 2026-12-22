//! Does what the actions in the database say: signs, sends, and waits for the blocks.
//!
//! A wallet has one transaction at a time. Its bytes are in the database before the network gets
//! them, so that the bot can always send the same bytes again and never pays twice. Nothing raises
//! the fee of a transaction, and the bot gives it up only when it can never get into a block.

use std::sync::Arc;

use alloy_primitives::{Address, Bytes, B256, U256};
use alloy_sol_types::SolCall;
use anyhow::{bail, Context};
use timba_protocol::evm::abi::{creationNoncesCall, getGameCall, Game};
use timba_protocol::evm::client::{
    close_game_transaction, create_game_transaction, join_game_transaction, refund_player_transaction,
    token_approval_transaction, ContractTransaction,
};
use timba_protocol::games::{transaction_progress, ActionProgress};
use timba_runtime::time::now_ms;
use timba_runtime::{warn, Shutdown};

use super::body::{Body, Creation};
use super::chain::{allowanceCall, transferCall, Chain};
use super::oracle::Authorization;
use super::token::Decimal;
use super::transaction::{self, Signed};
use super::Evm;
use crate::app::App;
use crate::store::evm::{Action, ActionKind, ActionPhase};
use crate::store::readable;
use crate::wallet::{EvmSigner, Wallet};

/// An action that could sign nothing for so long ends, in milliseconds.
const PATIENCE: i64 = 120_000;
/// How long all nodes must say that another transaction has the nonce, in milliseconds. A node can be
/// behind, and then it knows the receipt later.
const REPLACED_FOR: i64 = 600_000;
const UNREADABLE: &str = "a signed transaction is unreadable";
/// Seconds that a signature for a new game or an invitation is valid.
pub const SIGNATURE_LIFE: u64 = 300;

pub const COINFLIP: u8 = 0;
/// The states of a game in the contract. Zero is a game that does not exist.
pub const OPEN: u8 = 1;
pub const COMPLETED: u8 = 2;
pub const CLOSED: u8 = 3;

pub async fn run(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let Some(evm) = app.states.evm.evm.get() else { return Ok(()) };
    for action in readable(evm.store.pending()?) {
        if shutdown.is_triggered() {
            break;
        }
        evm.advance(&app.wallet, action).await?;
    }
    Ok(())
}

impl Evm {
    pub async fn game(&self, id: B256) -> anyhow::Result<Game> {
        self.chain.call(self.config.deployment.address, getGameCall { gameId: id }).await
    }

    /// Does the next step of an action. A step that fails is done again in the next run.
    async fn advance(&self, wallet: &Wallet, mut action: Action) -> anyhow::Result<()> {
        let Err(error) = self.step(wallet, &mut action).await else { return Ok(()) };
        // A signed transaction can still get into a block, so the wallet waits for it.
        let is_over =
            action.raw.is_none() && Body::parse(&action.body).is_ok_and(|body| body.is_older(PATIENCE, now_ms()));
        if !is_over {
            self.warn(&format!("{error:#}"));
            return Ok(());
        }
        warn!("EVM action {} ends without a transaction: {error:#}", action.id);
        action.phase = ActionPhase::Failed;
        Ok(self.store.update(&action)?)
    }

    async fn step(&self, wallet: &Wallet, action: &mut Action) -> anyhow::Result<()> {
        let body = Body::parse(&action.body)?;
        let signer = wallet.evm_signer(action.user)?;
        match (action.raw.clone(), action.hash.clone()) {
            (Some(raw), Some(hash)) => self.follow(&signer, action, body, &Signed { raw, hash }).await,
            (None, None) if action.phase == ActionPhase::New => self.sign(&signer, action, body).await,
            _ => bail!("a signed transaction is incomplete"),
        }
    }

    /// Waits for a transaction, and decides what comes after it.
    async fn follow(
        &self,
        signer: &EvmSigner,
        action: &mut Action,
        mut body: Body,
        signed: &Signed,
    ) -> anyhow::Result<()> {
        let Some((receipt, node)) = self.chain.receipt(&signed.hash).await? else {
            // The network takes these bytes once. A node that knows them already refuses them.
            let _ = self.chain.send(&signed.raw).await;
            return self.end_replaced(signer.address(), action, body, signed).await;
        };
        if body.replaced_at.take().is_some() {
            self.save(action, &body)?;
        }
        let is_approval = action.phase == ActionPhase::Approval;
        match transaction_progress(Some(receipt), self.config.confirmations)? {
            ActionProgress::Confirmed => {}
            ActionProgress::Failed => {
                action.phase = ActionPhase::Failed;
                return Ok(self.store.update(action)?);
            }
            _ => return Ok(()),
        }
        if is_approval {
            let approved = body.token.zip(body.approval_amount);
            let (token, amount) = approved.context("an approval has no amount")?;
            if self.allowance(&node, token, signer.address()).await? < amount.0 {
                action.phase = ActionPhase::Failed;
                return Ok(self.store.update(action)?);
            }
        } else if action.kind != ActionKind::Close || body.refunding_player.take() != Some(true) {
            action.phase = ActionPhase::Done;
            return Ok(self.store.finish(action)?);
        }
        // The action needs another transaction, which gets its own time.
        body.created_at = Some(now_ms());
        body.next_nonce = Some(transaction::nonce(&signed.raw).context(UNREADABLE)?.saturating_add(1));
        (action.raw, action.hash) = (None, None);
        action.phase = ActionPhase::New;
        self.save(action, &body)
    }

    /// Ends an action whose transaction has no receipt and can never get into a block any more, because
    /// its nonce is used. The bytes stay in the database, and the action signs no others.
    async fn end_replaced(
        &self,
        owner: Address,
        action: &mut Action,
        mut body: Body,
        signed: &Signed,
    ) -> anyhow::Result<()> {
        let now = now_ms();
        if !body.is_older(PATIENCE, now) {
            return Ok(());
        }
        let nonce = transaction::nonce(&signed.raw).context(UNREADABLE)?;
        let is_replaced = self.chain.is_replaced(owner, nonce, &signed.hash).await?;
        body.replaced_at = is_replaced.then(|| body.replaced_at.unwrap_or(now));
        if body.is_replaced_for(REPLACED_FOR, now) {
            if self.has_created(action, &body).await? {
                action.phase = ActionPhase::Done;
                return Ok(self.store.finish(action)?);
            }
            warn!("EVM action {} ends without a receipt, and its nonce is used", action.id);
            // An approval pays nothing, so its action surely did not happen.
            body.replaced_at = body.replaced_at.filter(|_| action.phase != ActionPhase::Approval);
            action.phase = ActionPhase::Failed;
        }
        self.save(action, &body)
    }

    /// Whether the chain has the game that an action creates. Nodes keep games longer than receipts.
    async fn has_created(&self, action: &Action, body: &Body) -> anyhow::Result<bool> {
        match body.game.filter(|_| action.kind == ActionKind::Create) {
            Some(id) => Ok(self.game(id).await?.status != 0),
            None => Ok(false),
        }
    }

    fn save(&self, action: &mut Action, body: &Body) -> anyhow::Result<()> {
        action.body = body.json();
        Ok(self.store.update(action)?)
    }

    /// What the contract may take from a wallet.
    async fn allowance(&self, chain: &Chain, token: Address, owner: Address) -> anyhow::Result<U256> {
        chain.call(token, allowanceCall { owner, spender: self.config.deployment.address }).await
    }

    /// Signs the next transaction of an action, stores it, and sends it.
    async fn sign(&self, signer: &EvmSigner, action: &mut Action, mut body: Body) -> anyhow::Result<()> {
        let Some((mut call, spend)) = self.next_call(signer, action, &mut body).await? else { return Ok(()) };
        action.phase = ActionPhase::Transaction;
        if !spend.is_zero() {
            let token = body.token.context("a stake has no token")?;
            let allowance = self.allowance(&self.chain, token, signer.address()).await?;
            if allowance < spend {
                // Exactly the stake. Some tokens only change an allowance that is zero.
                let amount = if allowance.is_zero() { spend } else { U256::ZERO };
                call = token_approval_transaction(&self.config.deployment, token, amount)?;
                body.approval_amount = Some(Decimal(amount));
                action.phase = ActionPhase::Approval;
            }
        }
        self.chain.check().await?;
        let owner = signer.address();
        let (nonce, fees) = (self.next_nonce(action.user, owner).await?, self.chain.fees().await?);
        let gas = self.chain.estimate_gas(owner, nonce, &fees, &call).await?;
        let Signed { raw, hash } = transaction::sign(signer, nonce, gas, &fees, &call);
        (action.raw, action.hash) = (Some(raw.clone()), Some(hash));
        // The stored bytes have the nonce now.
        body.next_nonce = None;
        self.save(action, &body)?;
        self.chain.send(&raw).await
    }

    /// The transaction that an action needs now, with the stake that the contract takes for it.
    /// `None` when there is nothing to sign.
    async fn next_call(
        &self,
        signer: &EvmSigner,
        action: &mut Action,
        body: &mut Body,
    ) -> anyhow::Result<Option<(ContractTransaction, U256)>> {
        let deployment = &self.config.deployment;
        let game = || body.game.context("an action has no game");
        let call = match action.kind {
            ActionKind::Create => return self.creation(signer, action, body).await,
            ActionKind::Withdraw => self.withdrawal(body)?,
            ActionKind::Join => {
                let id = game()?;
                let invitation = body.invitation.clone();
                let invitation = invitation.map(|invitation| (invitation.deadline.0, invitation.signature));
                let game = self.game(id).await?;
                body.token = Some(game.token);
                let stake = if game.gameType == COINFLIP { game.ticketAmount } else { U256::ZERO };
                return Ok(Some((join_game_transaction(deployment, id, invitation)?, stake)));
            }
            ActionKind::Refund => refund_player_transaction(deployment, game()?, signer.address())?,
            ActionKind::Close => {
                let id = game()?;
                let game = self.game(id).await?;
                if matches!(game.status, COMPLETED | CLOSED) {
                    action.phase = ActionPhase::Done;
                    self.store.finish(action)?;
                    return Ok(None);
                }
                // A coinflip closes when all its players have their stakes back.
                let player = game.participants.first().filter(|_| game.gameType == COINFLIP);
                body.refunding_player = Some(player.is_some());
                match player {
                    Some(player) => refund_player_transaction(deployment, id, *player)?,
                    None => close_game_transaction(deployment, id)?,
                }
            }
        };
        Ok(Some((call, U256::ZERO)))
    }

    fn withdrawal(&self, body: &Body) -> anyhow::Result<ContractTransaction> {
        let (Decimal(amount), to) = body.amount.zip(body.recipient).context("a withdrawal is incomplete")?;
        let chain_id = self.config.deployment.chain_id;
        if body.native == Some(true) {
            return Ok(ContractTransaction { chain_id, to, data: Bytes::new(), value: amount });
        }
        let token = body.token.context("a withdrawal has no token")?;
        let data = transferCall { to, amount }.abi_encode().into();
        Ok(ContractTransaction { chain_id, to: token, data, value: U256::ZERO })
    }

    async fn creation(
        &self,
        signer: &EvmSigner,
        action: &mut Action,
        body: &mut Body,
    ) -> anyhow::Result<Option<(ContractTransaction, U256)>> {
        let deployment = &self.config.deployment;
        let (creation, signature) = match body.request.clone().zip(body.signature.clone()) {
            Some(allowed) => allowed,
            None => {
                let terms = self.terms(signer.address(), body).await?;
                let allowed = self.oracle.authorize(&self.chain, deployment, signer, &terms).await?;
                let Authorization { game, creation, signature } = allowed;
                body.game = Some(game);
                (body.request, body.signature) = (Some(creation.clone()), Some(signature.clone()));
                self.save(action, body)?;
                (creation, signature)
            }
        };
        if creation.deadline.0 <= U256::from(self.chain.latest_block().await?.timestamp) {
            // The oracle allows the same game again. It keeps its nonce, so it cannot exist twice.
            (body.request, body.signature) = (None, None);
            self.save(action, body)?;
            return Ok(None);
        }
        let creator_plays = creation.game_type == COINFLIP;
        let call = create_game_transaction(deployment, creation.request(), signature, creator_plays)?;
        Ok(Some((call, creation.amount.0)))
    }

    /// The terms of a new game, which the creator signs for the oracle.
    async fn terms(&self, creator: Address, body: &Body) -> anyhow::Result<Creation> {
        let contract = self.config.deployment.address;
        let nonce = Decimal(self.chain.call(contract, creationNoncesCall { creator }).await?);
        let deadline = self.chain.latest_block().await?.timestamp.saturating_add(SIGNATURE_LIFE);
        let terms = || {
            Some(Creation {
                creator,
                token: body.token?,
                game_type: body.game_type?,
                amount: body.amount?,
                min_players: body.min_players?,
                max_players: body.max_players?,
                timeout: body.timeout?,
                is_private: body.is_private?,
                nonce,
                deadline: Decimal(U256::from(deadline)),
                commitment: B256::ZERO,
            })
        };
        terms().context("a new game is incomplete")
    }
}
