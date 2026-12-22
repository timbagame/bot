//! Transfers, and conversions between SOL and wrapped SOL.

use std::sync::Arc;

use timba_protocol::address::{TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::instructions::{
    close_token_account, create_token_account, sync_native, transfer_sol_instruction, TokenTransfer,
};
use timba_runtime::solana::message::MessageV0;
use timba_runtime::solana::token::TokenProgram;
use timba_runtime::solana::Keypair;
use timba_runtime::{info, warn};

use super::{Payment, Wallet, WalletError};

/// The fee of a transaction with one signature.
const BASE_FEE: u64 = 5_000;

/// How much wrapped SOL to convert back.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Unwrap {
    /// In lamports. `None` converts everything.
    pub amount: Option<u64>,
    /// The whole balance that the user confirmed. The conversion stops when it changed.
    pub expected_balance: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unwrapped {
    pub signature: String,
    pub lamports: u64,
    pub remaining: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Withdrawal {
    pub signature: String,
    pub lamports: u64,
}

struct UnwrapPlan {
    instructions: Vec<Instruction>,
    lamports: u64,
    remaining: u64,
    /// The payer puts this in the new account that keeps the rest.
    payer_rent: u64,
    /// The closed account gives this back to its owner.
    released_rent: u64,
}

fn wrapped_sol_account(owner: &Address) -> Address {
    TokenProgram::Token.account_of(owner, &WRAPPED_SOL_MINT)
}

impl Wallet {
    // -- transfers ------------------------------------------------------------

    /// A payment that sends SOL.
    pub fn sol_transfer(&self, from: &Arc<Keypair>, to: &Address, lamports: u64) -> Result<Payment, WalletError> {
        if lamports == 0 {
            return Err(WalletError::ZeroAmount);
        }
        let transfer = transfer_sol_instruction(&from.address(), to, lamports);
        Ok(Payment::new("SOL transfer", from, vec![transfer]))
    }

    /// A payment that sends tokens to the token account of `to`, and creates that account when
    /// it is missing. `decimals` is the scale that `amount` was computed with.
    pub async fn token_transfer(
        &self,
        from: &Arc<Keypair>,
        to: &Address,
        mint: &Address,
        amount: u64,
        decimals: u8,
    ) -> Result<Payment, WalletError> {
        if amount == 0 {
            return Err(WalletError::ZeroAmount);
        }
        // A Token-2022 mint can be closed and created again with other decimals.
        let state = self.read_mint(mint).await?;
        if state.decimals != decimals {
            return Err(WalletError::DecimalsChanged);
        }
        let sender = from.address();
        let (source, destination) = tokio::join!(
            self.seat_in(state.program, &sender, mint, &sender),
            self.seat_in(state.program, to, mint, &sender)
        );
        let (source, destination) = (source?, destination?);
        let transfer = TokenTransfer {
            token_program: state.program.id(),
            mint: *mint,
            decimals,
            source: source.address,
            authority: sender,
            destination: destination.address,
            amount,
        };
        let instructions = source.create.into_iter().chain(destination.create).chain([transfer.instruction()]);
        Ok(Payment::new("Token transfer", from, instructions.collect()))
    }

    /// Sends all SOL of a wallet, minus the network fee.
    pub async fn withdraw_all_sol(&self, from: &Arc<Keypair>, to: &Address) -> Result<Withdrawal, WalletError> {
        let sender = from.address();
        let balance = self.fresh_sol_balance(&sender).await?;
        if balance == 0 {
            return Err(WalletError::NothingToWithdraw);
        }
        // The amount does not change the fee.
        let fee = match self.fee_of(&sender, &[transfer_sol_instruction(&sender, to, 0)]).await {
            Ok(fee) => fee,
            Err(error) => {
                warn!("⚠️ Failed to estimate fee, falling back to default: {error}");
                BASE_FEE
            }
        };
        let lamports = balance.checked_sub(fee).filter(|rest| *rest > 0).ok_or(WalletError::NotEnoughForFee)?;
        let transfer = transfer_sol_instruction(&sender, to, lamports);
        let signature = self.pay(&Payment::new("Withdraw SOL", from, vec![transfer])).await?;
        info!("[Withdraw SOL] Sent {lamports} of {balance} lamports, fee {fee}: {signature}");
        Ok(Withdrawal { signature, lamports })
    }

    /// The exact fee of a transaction with these instructions.
    async fn fee_of(&self, payer: &Address, instructions: &[Instruction]) -> Result<u64, WalletError> {
        self.pace.wait(payer).await;
        let lifetime = self.blockhash().await?;
        let message = MessageV0::compile(payer, &lifetime.blockhash, instructions, &[])?;
        self.rpc.get_fee_for_message(&message.encode()).await?.ok_or(WalletError::FeeUnknown)
    }

    // -- wrapped SOL ----------------------------------------------------------

    /// Converts SOL to wrapped SOL.
    pub async fn wrap_sol(&self, owner: &Arc<Keypair>, lamports: u64) -> Result<String, WalletError> {
        if lamports == 0 {
            return Err(WalletError::ZeroAmount);
        }
        let address = owner.address();
        let seat = self.seat_in(TokenProgram::Token, &address, &WRAPPED_SOL_MINT, &address).await?;
        let instructions = seat.create.into_iter().chain([
            transfer_sol_instruction(&address, &seat.address, lamports),
            sync_native(&TOKEN_PROGRAM_ID, &seat.address),
        ]);
        self.pay(&Payment::new("Wrap SOL", owner, instructions.collect())).await
    }

    /// The wrapped SOL that a wallet can convert, in lamports. It counts SOL that somebody
    /// sent to the account without updating its token amount.
    pub async fn wrapped_sol(&self, owner: &Address) -> Result<u64, WalletError> {
        Ok(self.read_wrapped_sol(owner).await?.map_or(0, |(available, _)| available))
    }

    /// The available lamports of the wrapped SOL account, and its rent.
    async fn read_wrapped_sol(&self, owner: &Address) -> Result<Option<(u64, u64)>, WalletError> {
        let address = wrapped_sol_account(owner);
        let Some((account, lamports)) = self.read_token_account(owner, &address).await? else { return Ok(None) };
        if account.mint != WRAPPED_SOL_MINT || account.owner != *owner {
            return Err(WalletError::InvalidWrappedSolAccount("it belongs to another owner or mint"));
        }
        let rent = account.rent_reserve.ok_or(WalletError::InvalidWrappedSolAccount("it has no rent reserve"))?;
        let available = lamports.checked_sub(rent);
        let available = available.ok_or(WalletError::InvalidWrappedSolAccount("its lamports are below its rent"))?;
        Ok(Some((available, rent)))
    }

    /// Closes the wrapped SOL account, which gives back everything, and opens a new one for
    /// the part that stays wrapped.
    async fn plan_unwrap(&self, owner: &Address, payer: &Address, unwrap: Unwrap) -> Result<UnwrapPlan, WalletError> {
        let (available, rent) = self.read_wrapped_sol(owner).await?.ok_or(WalletError::NoWrappedSolAccount)?;
        if available == 0 {
            return Err(WalletError::WrappedSolEmpty);
        }
        if unwrap.expected_balance.is_some_and(|expected| expected != available) {
            return Err(WalletError::WrappedSolChanged);
        }
        let lamports = unwrap.amount.unwrap_or(available);
        if lamports == 0 {
            return Err(WalletError::ZeroAmount);
        }
        let remaining =
            available.checked_sub(lamports).ok_or(WalletError::UnwrapTooLarge { requested: lamports, available })?;
        let account = wrapped_sol_account(owner);
        let mut instructions = vec![
            sync_native(&TOKEN_PROGRAM_ID, &account),
            close_token_account(&TOKEN_PROGRAM_ID, &account, owner, owner),
        ];
        if remaining > 0 {
            instructions.extend([
                create_token_account(payer, &account, owner, &WRAPPED_SOL_MINT, &TOKEN_PROGRAM_ID),
                transfer_sol_instruction(owner, &account, remaining),
                sync_native(&TOKEN_PROGRAM_ID, &account),
            ]);
        }
        let (payer_rent, released_rent) = if remaining > 0 { (rent, 0) } else { (0, rent) };
        Ok(UnwrapPlan { instructions, lamports, remaining, payer_rent, released_rent })
    }

    /// The lamports that a wallet lacks to pay the fee of an unwrap itself. The SOL that the
    /// unwrap releases comes too late for its own fee.
    pub async fn unwrap_shortfall(&self, owner: &Address, unwrap: Unwrap) -> Result<u64, WalletError> {
        let balance = self.rpc.get_balance(owner).await?;
        let plan = self.plan_unwrap(owner, owner, unwrap).await?;
        Ok(self.fee_of(owner, &plan.instructions).await?.saturating_sub(balance))
    }

    /// Converts wrapped SOL to SOL. A `sponsor` pays the network fee and the rent of the new
    /// account, and gets both back in the same transaction.
    pub async fn unwrap_sol(
        &self,
        owner: &Arc<Keypair>,
        unwrap: Unwrap,
        sponsor: Option<&Arc<Keypair>>,
    ) -> Result<Unwrapped, WalletError> {
        let address = owner.address();
        let payer = sponsor.unwrap_or(owner);
        let mut plan = self.plan_unwrap(&address, &payer.address(), unwrap).await?;
        let mut payment = Payment::new("Unwrap WSOL", payer, std::mem::take(&mut plan.instructions));
        if sponsor.is_some() {
            let repay = |lamports| transfer_sol_instruction(&address, &payer.address(), lamports);
            payment.instructions.push(repay(0));
            // The sponsor must get back what it pays, so an estimate is not enough.
            let fee = self.fee_of(&payer.address(), &payment.instructions).await?;
            payment.instructions.pop();
            // The rent of the new account comes out of the closed one. The fee must come from
            // the converted SOL, or from SOL that the wallet already has.
            let proceeds = plan.lamports.saturating_add(plan.released_rent);
            if proceeds < fee && proceeds.saturating_add(self.rpc.get_balance(&address).await?) < fee {
                return Err(WalletError::UnwrapCannotRepaySponsor);
            }
            payment.instructions.push(repay(fee.saturating_add(plan.payer_rent)));
            payment = payment.cosigned_by(owner);
        }
        let signature = self.pay(&payment).await?;
        Ok(Unwrapped { signature, lamports: plan.lamports, remaining: plan.remaining })
    }

    /// Converts wrapped SOL of a user. The operator sponsors it when the user has too little
    /// SOL for the fee.
    pub async fn unwrap_user_sol(&self, owner: &Arc<Keypair>, unwrap: Unwrap) -> Result<Unwrapped, WalletError> {
        let shortfall = self.unwrap_shortfall(&owner.address(), unwrap).await?;
        let sponsor = if shortfall > 0 { Some(self.operator()?) } else { None };
        self.unwrap_sol(owner, unwrap, sponsor.as_ref()).await
    }
}
