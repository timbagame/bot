//! Transfers, and conversions between SOL and wrapped SOL.

use std::sync::Arc;

use timba_protocol::address::{TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::instructions::{
    close_token_account, create_token_account, sync_native, transfer_sol, TokenTransfer,
};
use timba_runtime::solana::message::MessageV0;
use timba_runtime::solana::token::TokenProgram;
use timba_runtime::solana::Keypair;
use timba_runtime::{info, warn};

use super::{Payment, Wallet, WalletError};

/// The fee of a transaction with one signature.
const BASE_FEE: u64 = 5_000;
/// The size of a token account of the first token program.
const TOKEN_ACCOUNT_BYTES: usize = 165;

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

/// A payment that converts wrapped SOL to SOL.
#[derive(Clone)]
pub struct UnwrapPayment {
    pub payment: Payment,
    pub lamports: u64,
    pub remaining: u64,
}

struct UnwrapPlan {
    instructions: Vec<Instruction>,
    lamports: u64,
    remaining: u64,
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
        let transfer = transfer_sol(&from.address(), to, lamports);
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

    /// A payment that sends all SOL of a wallet, minus the network fee, and its lamports.
    pub async fn all_sol_transfer(&self, from: &Arc<Keypair>, to: &Address) -> Result<(Payment, u64), WalletError> {
        let sender = from.address();
        let balance = self.fresh_sol_balance(&sender).await?;
        if balance == 0 {
            return Err(WalletError::NothingToWithdraw);
        }
        // The amount does not change the fee.
        let fee = match self.fee_of(&sender, &[transfer_sol(&sender, to, 0)]).await {
            Ok(fee) => fee,
            Err(error) => {
                warn!("⚠️ Failed to estimate fee, falling back to default: {error}");
                BASE_FEE
            }
        };
        let lamports = balance.checked_sub(fee).filter(|rest| *rest > 0).ok_or(WalletError::NotEnoughForFee)?;
        info!("[Withdraw SOL] Sending {lamports} of {balance} lamports, fee {fee}");
        Ok((Payment::new("Withdraw SOL", from, vec![transfer_sol(&sender, to, lamports)]), lamports))
    }

    /// The exact fee of a transaction with these instructions.
    async fn fee_of(&self, payer: &Address, instructions: &[Instruction]) -> Result<u64, WalletError> {
        self.pace.wait(payer).await;
        let lifetime = self.blockhash().await?;
        let message = MessageV0::compile(payer, &lifetime.blockhash, instructions, &[])?;
        self.rpc.get_fee_for_message(&message.encode()).await?.ok_or(WalletError::FeeUnknown)
    }

    // -- wrapped SOL ----------------------------------------------------------

    /// A payment that converts SOL to wrapped SOL.
    pub async fn wrap_payment(&self, owner: &Arc<Keypair>, lamports: u64) -> Result<Payment, WalletError> {
        if lamports == 0 {
            return Err(WalletError::ZeroAmount);
        }
        let address = owner.address();
        let seat = self.seat_in(TokenProgram::Token, &address, &WRAPPED_SOL_MINT, &address).await?;
        let instructions = seat
            .create
            .into_iter()
            .chain([transfer_sol(&address, &seat.address, lamports), sync_native(&seat.address)]);
        Ok(Payment::new("Wrap SOL", owner, instructions.collect()))
    }

    /// The lamports that a wallet cannot wrap, on top of the fees: the least that the network lets
    /// it keep, and the rent of the wrapped SOL account when that does not exist yet.
    pub async fn wrap_reserve(&self, owner: &Address) -> Result<u64, WalletError> {
        let least = self.rpc.get_minimum_balance_for_rent_exemption(0).await?;
        let rent = match self.read_wrapped_sol(owner).await? {
            Some(_) => 0,
            None => self.rpc.get_minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_BYTES).await?,
        };
        Ok(least.saturating_add(rent))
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
    /// the part that stays wrapped. The owner pays for it out of the closed one.
    async fn plan_unwrap(&self, owner: &Address, unwrap: Unwrap) -> Result<UnwrapPlan, WalletError> {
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
        let mut instructions =
            vec![sync_native(&account), close_token_account(&TOKEN_PROGRAM_ID, &account, owner, owner)];
        if remaining > 0 {
            instructions.extend([
                create_token_account(owner, &account, owner, &WRAPPED_SOL_MINT, &TOKEN_PROGRAM_ID),
                transfer_sol(owner, &account, remaining),
                sync_native(&account),
            ]);
        }
        Ok(UnwrapPlan { instructions, lamports, remaining, released_rent: rent })
    }

    /// The lamports that a wallet lacks to pay the fee of an unwrap itself. The SOL that the
    /// unwrap releases comes too late for its own fee.
    pub async fn unwrap_shortfall(&self, owner: &Address, unwrap: Unwrap) -> Result<u64, WalletError> {
        let balance = self.rpc.get_balance(owner).await?;
        let plan = self.plan_unwrap(owner, unwrap).await?;
        Ok(self.fee_of(owner, &plan.instructions).await?.saturating_sub(balance))
    }

    /// A payment that converts wrapped SOL to SOL. A `sponsor` pays the network fee, and gets it
    /// back in the same transaction.
    pub async fn unwrap_payment(
        &self,
        owner: &Arc<Keypair>,
        unwrap: Unwrap,
        sponsor: Option<&Arc<Keypair>>,
    ) -> Result<UnwrapPayment, WalletError> {
        let address = owner.address();
        let payer = sponsor.unwrap_or(owner);
        let mut plan = self.plan_unwrap(&address, unwrap).await?;
        let mut payment = Payment::new("Unwrap WSOL", payer, std::mem::take(&mut plan.instructions));
        if sponsor.is_some() {
            let repay = |lamports| transfer_sol(&address, &payer.address(), lamports);
            payment.instructions.push(repay(0));
            // The sponsor must get back what it pays, so an estimate is not enough.
            let fee = self.fee_of(&payer.address(), &payment.instructions).await?;
            payment.instructions.pop();
            // The network can ask for another rent than for the closed account.
            let rent = match plan.remaining {
                0 => 0,
                _ => self.rpc.get_minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_BYTES).await?,
            };
            // Both must come from the closed account, or from SOL that the wallet already has.
            let costs = fee.saturating_add(rent);
            let proceeds = plan.lamports.saturating_add(plan.released_rent);
            if proceeds < costs && proceeds.saturating_add(self.rpc.get_balance(&address).await?) < costs {
                return Err(WalletError::UnwrapCannotRepaySponsor);
            }
            payment.instructions.push(repay(fee));
            payment = payment.cosigned_by(owner);
        }
        Ok(UnwrapPayment { payment, lamports: plan.lamports, remaining: plan.remaining })
    }

    /// A payment that converts wrapped SOL of a user. The operator sponsors it when the user has
    /// too little SOL for the fee.
    pub async fn user_unwrap_payment(
        &self,
        owner: &Arc<Keypair>,
        unwrap: Unwrap,
    ) -> Result<UnwrapPayment, WalletError> {
        let shortfall = self.unwrap_shortfall(&owner.address(), unwrap).await?;
        let sponsor = if shortfall > 0 { Some(self.operator()?) } else { None };
        self.unwrap_payment(owner, unwrap, sponsor.as_ref()).await
    }

    /// Converts wrapped SOL of a user, with [`Wallet::user_unwrap_payment`].
    pub async fn unwrap_user_sol(&self, owner: &Arc<Keypair>, unwrap: Unwrap) -> Result<Unwrapped, WalletError> {
        let UnwrapPayment { payment, lamports, remaining } = self.user_unwrap_payment(owner, unwrap).await?;
        Ok(Unwrapped { signature: self.pay(&payment).await?, lamports, remaining })
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use serde_json::Value;
    use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
    use timba_runtime::solana::rpc::RpcError;
    use timba_runtime::solana::token::TOKEN_2022_PROGRAM_ID;

    use super::super::testing::{in_child, message, mint_data, token_data, write_secret, FakeChain};
    use super::*;

    const FRIEND: Address = Address::from_static("AaFSjyXjYqZWwjkYEaf3oCBfJuJ7sb1nVqGtuxZ9pxnt");
    const MINT: Address = Address::from_static("44tvhEzQfUMcAfYTCYzDqxjVTb3hVvYLg2ru4CCsoiiH");
    const RENT: u64 = 2_039_280;

    fn address(value: &Value) -> Address {
        Address::parse(value.as_str().unwrap()).unwrap()
    }

    fn bytes(value: &Value) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD.decode(value.as_str().unwrap()).unwrap()
    }

    /// A chain with a user, and the wrapped SOL account of that user.
    fn chain_with_wrapped(available: u64) -> (FakeChain, Wallet, Arc<Keypair>, Address) {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let owner = wallet.signer(7).unwrap();
        let account = wrapped_sol_account(&owner.address());
        let data = token_data(&WRAPPED_SOL_MINT, &owner.address(), 1, Some(RENT));
        chain.set_account(&account, &TOKEN_PROGRAM_ID, RENT + available, &data);
        (chain, wallet, owner, account)
    }

    fn lamports_of(instruction: &Instruction) -> u64 {
        assert_eq!(instruction.program_id, SYSTEM_PROGRAM_ID);
        u64::from_le_bytes(instruction.data[4..].try_into().unwrap())
    }

    #[tokio::test(start_paused = true)]
    async fn wrapping_leaves_the_rent_of_the_accounts() {
        let (_chain, wallet, owner, _) = chain_with_wrapped(5);
        assert_eq!(wallet.wrap_reserve(&owner.address()).await.unwrap(), 890_880);
        assert_eq!(wallet.wrap_reserve(&FRIEND).await.unwrap(), 890_880 + RENT);
    }

    /// The payments in `fixtures/wallet/payments.json` are what the TypeScript wallet sent.
    #[tokio::test(start_paused = true)]
    async fn sends_the_bytes_of_the_typescript_bot() {
        let fixture: Value = serde_json::from_str(include_str!("../../fixtures/wallet/payments.json")).unwrap();
        let operator = Arc::new(Keypair::from_seed(&bytes(&fixture["operatorSeed"]).try_into().unwrap()));
        for payment in fixture["payments"].as_array().unwrap() {
            let (call, state) = (&payment["call"], &payment["chain"]);
            let chain = FakeChain::default();
            chain.change(|settings| {
                settings.blockhash = Some(address(&state["blockhash"]));
                settings.fee = state["fee"].as_u64();
                settings.units = Some(state["units"].as_u64().unwrap_or(0));
                settings.priority_fee = state["priorityFee"].as_f64();
            });
            for (key, account) in state["accounts"].as_object().unwrap() {
                let (owner, lamports) = (address(&account["owner"]), account["lamports"].as_u64().unwrap());
                chain.set_account(&Address::parse(key).unwrap(), &owner, lamports, &bytes(&account["data"]));
            }
            let wallet = chain.wallet();
            let user = wallet.signer(7).unwrap();
            let number = |value: &Value| value.as_u64().unwrap();
            let mut partial = false;
            if let Some(call) = call.get("solTransfer") {
                let payment = wallet.sol_transfer(&user, &address(&call["to"]), number(&call["lamports"])).unwrap();
                wallet.pay(&payment).await.unwrap();
            } else if let Some(call) = call.get("priorityPayment") {
                let payment = wallet.sol_transfer(&user, &address(&call["to"]), number(&call["lamports"])).unwrap();
                wallet.pay(&payment.with_priority_fee()).await.unwrap();
            } else if let Some(call) = call.get("withdrawAll") {
                let (payment, lamports) = wallet.all_sol_transfer(&user, &address(&call["to"])).await.unwrap();
                let balance = number(&state["accounts"][user.address().to_base58()]["lamports"]);
                assert_eq!(lamports, balance - number(&state["fee"]));
                wallet.pay(&payment).await.unwrap();
            } else if let Some(call) = call.get("tokenTransfer") {
                let decimals = number(&call["decimals"]).try_into().unwrap();
                let (to, mint, amount) = (address(&call["to"]), address(&call["mint"]), number(&call["amount"]));
                let payment = wallet.token_transfer(&user, &to, &mint, amount, decimals).await.unwrap();
                wallet.pay(&payment).await.unwrap();
            } else if let Some(call) = call.get("wrap") {
                wallet.pay(&wallet.wrap_payment(&user, number(&call["lamports"])).await.unwrap()).await.unwrap();
            } else {
                let call = &call["unwrap"];
                let unwrap = Unwrap { amount: call["amount"].as_u64(), expected_balance: Some(900_000) };
                let sponsor = call["sponsored"].as_bool().unwrap().then_some(&operator);
                let done = wallet.unwrap_payment(&user, unwrap, sponsor).await.unwrap();
                wallet.pay(&done.payment).await.unwrap();
                assert_eq!(done.lamports, unwrap.amount.unwrap_or(900_000));
                assert_eq!(done.remaining, 900_000 - done.lamports);
                partial = done.remaining > 0;
            }
            let expected = payment["sent"].as_str().unwrap();
            if partial {
                // TypeScript creates the new account with an instruction that fails when the
                // account exists. The bot uses the one that does not everywhere.
                let (sent, expected) = (message(&chain.payments()[0]), message(expected));
                let mut instructions = expected.instructions(&[]).unwrap();
                let mut create = instructions.iter_mut().filter(|ix| ix.data == [0]);
                let new = create.next().unwrap();
                assert!(create.next().is_none());
                new.data = vec![1];
                if new.accounts[0].address == operator.address() {
                    // There the sponsor pays for the account and gets it back. Here the owner pays.
                    new.accounts[0].address = user.address();
                    let repaid = instructions.last_mut().unwrap();
                    repaid.data = transfer_sol(&Address([0; 32]), &FRIEND, lamports_of(repaid) - RENT).data;
                }
                assert_eq!(sent.instructions(&[]).unwrap(), instructions, "{call}");
                assert_eq!((sent.static_keys[0], sent.header), (expected.static_keys[0], expected.header));
            } else {
                assert_eq!(chain.payments(), [expected], "{call}");
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn empty_amounts_are_not_sent() {
        let (chain, wallet, owner, _) = chain_with_wrapped(5);
        assert!(matches!(wallet.sol_transfer(&owner, &FRIEND, 0), Err(WalletError::ZeroAmount)));
        assert!(matches!(wallet.token_transfer(&owner, &FRIEND, &MINT, 0, 6).await, Err(WalletError::ZeroAmount)));
        assert!(matches!(wallet.wrap_payment(&owner, 0).await, Err(WalletError::ZeroAmount)));
        let unwrap = Unwrap { amount: Some(0), expected_balance: None };
        assert!(matches!(wallet.unwrap_payment(&owner, unwrap, None).await, Err(WalletError::ZeroAmount)));
        assert!(chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_transfer_needs_the_confirmed_decimals() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let owner = wallet.signer(7).unwrap();
        let send = |decimals| wallet.token_transfer(&owner, &FRIEND, &MINT, 5, decimals);
        assert!(matches!(send(6).await, Err(WalletError::MintNotFound(MINT))));
        chain.set_account(&MINT, &TOKEN_PROGRAM_ID, 1, &mint_data(9));
        assert!(matches!(send(6).await, Err(WalletError::DecimalsChanged)));
        assert!(send(9).await.is_ok());
        // The mint is read each time, because a closed one can come back with other decimals.
        chain.set_account(&MINT, &TOKEN_2022_PROGRAM_ID, 1, &mint_data(6));
        assert!(matches!(send(9).await, Err(WalletError::DecimalsChanged)));
        let payment = send(6).await.unwrap();
        assert_eq!(payment.instructions.last().unwrap().program_id, TOKEN_2022_PROGRAM_ID);
    }

    #[tokio::test(start_paused = true)]
    async fn tokens_do_not_go_to_an_account_that_changed_hands() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let owner = wallet.signer(7).unwrap();
        chain.set_account(&MINT, &TOKEN_PROGRAM_ID, 1, &mint_data(9));
        let account = TokenProgram::Token.account_of(&FRIEND, &MINT);
        let creates = |payment: &Payment| {
            let creates = payment.instructions.iter().filter(|ix| ix.program_id == ASSOCIATED_TOKEN_PROGRAM_ID);
            creates.filter(|ix| ix.accounts[1].address == account).count()
        };
        chain.set_account(&account, &TOKEN_PROGRAM_ID, RENT, &token_data(&MINT, &FRIEND, 0, None));
        assert_eq!(creates(&wallet.token_transfer(&owner, &FRIEND, &MINT, 5, 9).await.unwrap()), 0);
        chain.set_account(&account, &TOKEN_PROGRAM_ID, RENT, &token_data(&MINT, &Address([9; 32]), 0, None));
        assert_eq!(creates(&wallet.token_transfer(&owner, &FRIEND, &MINT, 5, 9).await.unwrap()), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_withdrawal_leaves_the_fee() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let owner = wallet.signer(7).unwrap();
        let withdraw = || wallet.all_sol_transfer(&owner, &FRIEND);
        assert!(matches!(withdraw().await, Err(WalletError::NothingToWithdraw)));
        for balance in [1, 5_000] {
            chain.fund(&owner.address(), balance);
            assert!(matches!(withdraw().await, Err(WalletError::NotEnoughForFee)));
        }
        // Without an answer about the fee, it leaves the fee of one signature.
        chain.fund(&owner.address(), 5_001);
        chain.change(|settings| settings.fee = None);
        let (payment, lamports) = withdraw().await.unwrap();
        assert_eq!((lamports, lamports_of(&payment.instructions[0])), (1, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn wrapped_sol_counts_lamports_that_were_only_sent() {
        let (chain, wallet, owner, account) = chain_with_wrapped(77);
        let read = || wallet.wrapped_sol(&FRIEND);
        assert_eq!(wallet.wrapped_sol(&owner.address()).await.unwrap(), 77);
        assert_eq!(read().await.unwrap(), 0, "no account");
        let friend_account = wrapped_sol_account(&FRIEND);
        chain.fund(&friend_account, 5);
        assert_eq!(read().await.unwrap(), 0, "only SOL at the address of a missing account");
        for (data, lamports) in [
            (token_data(&WRAPPED_SOL_MINT, &owner.address(), 1, Some(RENT)), RENT),
            (token_data(&MINT, &FRIEND, 1, Some(RENT)), RENT),
            (token_data(&WRAPPED_SOL_MINT, &FRIEND, 1, None), RENT),
            (token_data(&WRAPPED_SOL_MINT, &FRIEND, 1, Some(RENT)), RENT - 1),
        ] {
            chain.set_account(&friend_account, &TOKEN_PROGRAM_ID, lamports, &data);
            assert!(matches!(read().await, Err(WalletError::InvalidWrappedSolAccount(_))));
        }
        chain.set_account(&account, &TOKEN_PROGRAM_ID, RENT, &[0; 5]);
        assert!(matches!(wallet.wrapped_sol(&owner.address()).await, Err(WalletError::Account(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unwrap_needs_the_confirmed_balance() {
        let (chain, wallet, owner, account) = chain_with_wrapped(100);
        let plan = |amount, expected_balance| {
            let (wallet, owner) = (&wallet, owner.address());
            async move { wallet.plan_unwrap(&owner, Unwrap { amount, expected_balance }).await.map(|p| p.lamports) }
        };
        assert_eq!(plan(None, None).await.unwrap(), 100);
        assert_eq!(plan(Some(100), Some(100)).await.unwrap(), 100);
        assert!(matches!(plan(None, Some(99)).await, Err(WalletError::WrappedSolChanged)));
        let error = plan(Some(101), None).await.unwrap_err();
        assert!(matches!(error, WalletError::UnwrapTooLarge { requested: 101, available: 100 }));
        chain.set_account(
            &account,
            &TOKEN_PROGRAM_ID,
            RENT,
            &token_data(&WRAPPED_SOL_MINT, &owner.address(), 0, Some(RENT)),
        );
        assert!(matches!(plan(None, None).await, Err(WalletError::WrappedSolEmpty)));
        chain.remove_account(&account);
        assert!(matches!(plan(None, None).await, Err(WalletError::NoWrappedSolAccount)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsor_gets_everything_back() {
        let sponsor = Arc::new(Keypair::generate());
        for (available, amount, funds, repaid, balance_reads) in [
            // The rent of the closed account pays the fee when the balance does not.
            (10, None, 0, Some(5_000), 0),
            // A partial unwrap spends that rent on the new account.
            (10_000, Some(5_000), 0, Some(5_000), 0),
            (10_000, Some(4_999), 1, Some(5_000), 1),
            (10_000, Some(4_999), 0, None, 1),
        ] {
            let (chain, wallet, owner, _) = chain_with_wrapped(available);
            chain.fund(&owner.address(), funds);
            let unwrap = Unwrap { amount, expected_balance: None };
            let result = wallet.unwrap_payment(&owner, unwrap, Some(&sponsor)).await;
            assert_eq!(chain.rpc.calls_for("getBalance").len(), balance_reads);
            let Some(repaid) = repaid else {
                assert!(matches!(result, Err(WalletError::UnwrapCannotRepaySponsor)));
                continue;
            };
            wallet.pay(&result.unwrap().payment).await.unwrap();
            let message = message(&chain.payments()[0]);
            assert_eq!(message.static_keys[0], sponsor.address(), "the sponsor pays the fee");
            assert_eq!(message.header.num_required_signatures, 2);
            let instructions = message.instructions(&[]).unwrap();
            let last = instructions.last().unwrap();
            assert_eq!((last.accounts[0].address, last.accounts[1].address), (owner.address(), sponsor.address()));
            assert_eq!(lamports_of(last), repaid);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_owner_pays_what_a_new_account_costs_now() {
        let sponsor = Arc::new(Keypair::generate());
        for (rent, amount, works) in [
            // The owner keeps the difference to the rent of the closed account.
            (754_475, 5_000, true),
            // The fee is 5,000, and the converted SOL pays for a higher rent too.
            (RENT + 1_000, 6_000, true),
            (RENT + 1_000, 5_999, false),
        ] {
            let (chain, wallet, owner, _) = chain_with_wrapped(10_000);
            chain.fund(&owner.address(), 0);
            chain.rpc.on(move |_, method, _| {
                (method == "getMinimumBalanceForRentExemption").then(|| Ok(serde_json::json!(rent)))
            });
            let unwrap = Unwrap { amount: Some(amount), expected_balance: None };
            let result = wallet.unwrap_payment(&owner, unwrap, Some(&sponsor)).await;
            assert_eq!(result.is_ok(), works, "{rent} {amount}");
            let Ok(unwrap) = result else { continue };
            let paid = |instruction: &&Instruction| {
                let payer = instruction.accounts.first().map(|account| account.address);
                payer == Some(sponsor.address())
            };
            assert_eq!(unwrap.payment.instructions.iter().filter(paid).count(), 0, "the sponsor opens no account");
            let last = unwrap.payment.instructions.last().unwrap();
            assert_eq!((last.accounts[1].address, lamports_of(last)), (sponsor.address(), 5_000));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsor_needs_the_exact_fee() {
        let (chain, wallet, owner, _) = chain_with_wrapped(100);
        chain.change(|settings| settings.fee = None);
        let sponsor = Arc::new(Keypair::generate());
        let result = wallet.unwrap_payment(&owner, Unwrap::default(), Some(&sponsor)).await;
        assert!(matches!(result, Err(WalletError::FeeUnknown)));
        assert!(matches!(
            wallet.unwrap_shortfall(&owner.address(), Unwrap::default()).await,
            Err(WalletError::FeeUnknown)
        ));
        assert!(chain.sent().is_empty());
    }

    #[test]
    fn the_operator_helps_only_users_without_sol_for_the_fee() {
        let dir = tempfile::tempdir().unwrap();
        let operator = Keypair::from_seed(&[3; 32]);
        let file = serde_json::to_string(&operator.to_bytes().to_vec()).unwrap();
        write_secret(&dir.path().join("operator-keypair.json"), &file);
        let test = "wallet::transfers::tests::the_operator_helps_only_users_without_sol_for_the_fee";
        if !in_child(test, dir.path(), &[]) {
            return;
        }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap();
        runtime.block_on(async {
            for (funds, shortfall) in [(5_000, 0), (4_999, 1), (0, 5_000)] {
                let (chain, wallet, owner, _) = chain_with_wrapped(100);
                chain.fund(&owner.address(), funds);
                let missing = wallet.unwrap_shortfall(&owner.address(), Unwrap::default()).await.unwrap();
                assert_eq!(missing, shortfall);
                wallet.unwrap_user_sol(&owner, Unwrap::default()).await.unwrap();
                let payer = if shortfall == 0 { owner.address() } else { operator.address() };
                assert_eq!(message(&chain.payments()[0]).static_keys[0], payer);
            }
        });
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_account_is_created_again() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let owner = wallet.signer(7).unwrap();
        chain.rpc.push("getAccountInfo", Err(RpcError::json_rpc(-32603, "broken")));
        wallet.pay(&wallet.wrap_payment(&owner, 5).await.unwrap()).await.unwrap();
        let instructions = message(&chain.payments()[0]).instructions(&[]).unwrap();
        assert_eq!(instructions[0].program_id, ASSOCIATED_TOKEN_PROGRAM_ID);
        assert_eq!(lamports_of(&instructions[1]), 5);
    }
}
