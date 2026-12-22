//! Swap transactions, which another service builds and wallets of the bot sign.
//!
//! A signature allows everything that is in a transaction. So the bot first reads who signs and
//! who pays, and runs the transaction in a simulation. It signs only when its wallets lose no more
//! than the quoted amount and the network fee, get at least the quoted minimum, and stay in
//! control of every account that they have.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::json;
use timba_protocol::address::{COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::lookup_table::LookupTable;
use timba_runtime::solana::message::{sign, MessageError, MessageV0};
use timba_runtime::solana::rpc::{AccountInfo, LatestBlockhash, RpcError};
use timba_runtime::solana::token::{AccountState, TokenAccount, TOKEN_ACCOUNT_BYTES};
use timba_runtime::solana::Keypair;

use super::payment::SIGNATURE_LIFE;
use super::{Prepared, Wallet, WalletError};

const SIGNATURE_FEE: u64 = 5_000;
const MICRO_LAMPORTS: u128 = 1_000_000;
/// What a transaction without a limit may use for each instruction, and in total.
const DEFAULT_UNITS: u64 = 200_000;
pub const MAX_SWAP_UNITS: u64 = 1_400_000;
const SET_COMPUTE_UNIT_LIMIT: u8 = 2;
const SET_COMPUTE_UNIT_PRICE: u8 = 3;
/// The system instruction that keeps a transaction valid for ever.
const ADVANCE_NONCE: [u8; 4] = [4, 0, 0, 0];
/// Enough of an account to see whose tokens it holds.
const ACCOUNT_START: usize = TOKEN_ACCOUNT_BYTES + 1;
/// The code of a node that refuses a transaction because its simulation failed.
const SIMULATION_FAILED: i64 = -32_002;

/// Why the bot does not sign the transaction of a swap.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SwapRefusal {
    #[error("it would fail: {0}")]
    Fails(Box<RpcError>),
    #[error("it gives {got} and not at least {least}")]
    GivesLess { got: i128, least: u64 },
    #[error("{0}")]
    Unexpected(String),
}

fn unexpected(reason: impl std::fmt::Display) -> WalletError {
    WalletError::SwapRefused(SwapRefusal::Unexpected(reason.to_string()))
}

/// What a swap used in a simulation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SwapProbe {
    pub units: u64,
    /// Lamports that the payer had less after it, with the network fee.
    pub payer_loss: u64,
}

/// What a swap may do to the wallets that sign it.
pub struct SwapTerms<'a> {
    pub taker: &'a Arc<Keypair>,
    /// Pays the network fee when the taker does not.
    pub sponsor: Option<&'a Arc<Keypair>>,
    pub input: Address,
    pub output: Address,
    /// The most that the taker pays, in base units of the input.
    pub amount: u64,
    /// The least that the taker gets, in base units of the output.
    pub least_out: u64,
    /// Lamports that the taker may lose besides the swap, for fees and rent.
    pub taker_cost: u64,
    /// Lamports that the sponsor may lose.
    pub sponsor_cost: u64,
}

impl SwapTerms<'_> {
    fn payer(&self) -> &Arc<Keypair> {
        self.sponsor.unwrap_or(self.taker)
    }

    /// The most that the payer spends on the network.
    fn payer_cost(&self) -> u64 {
        if self.sponsor.is_some() {
            self.sponsor_cost
        } else {
            self.taker_cost
        }
    }
}

/// The network fee of a transaction with this many signatures, from its compute budget.
pub fn network_fee(signatures: usize, instructions: &[Instruction]) -> u64 {
    let (mut limit, mut price, mut others) = (None, 0, 0);
    for instruction in instructions {
        if instruction.program_id != COMPUTE_BUDGET_PROGRAM_ID {
            others += 1;
            continue;
        }
        let Some((kind, value)) = instruction.data.split_first() else { continue };
        let mut number = [0; 8];
        number.iter_mut().zip(value).for_each(|(byte, value)| *byte = *value);
        match *kind {
            SET_COMPUTE_UNIT_LIMIT => limit = Some(u64::from_le_bytes(number)),
            SET_COMPUTE_UNIT_PRICE => price = u64::from_le_bytes(number),
            _ => {}
        }
    }
    let units = limit.unwrap_or(DEFAULT_UNITS * others).min(MAX_SWAP_UNITS);
    let priority = (u128::from(price) * u128::from(units)).div_ceil(MICRO_LAMPORTS);
    let signatures = SIGNATURE_FEE * signatures as u64;
    u64::try_from(priority).unwrap_or(u64::MAX).saturating_add(signatures)
}

/// What a transaction asks for, with full addresses.
struct Contents {
    instructions: Vec<Instruction>,
    blockhash: Address,
}

/// A wallet that signs, before or after the swap.
#[derive(Default)]
struct Wealth {
    /// Lamports of the wallet and of all its token accounts, also the ones with wrapped SOL.
    sol: i128,
    /// Other tokens.
    tokens: BTreeMap<Address, i128>,
}

impl Wealth {
    fn token(&self, mint: &Address) -> i128 {
        self.tokens.get(mint).copied().unwrap_or(0)
    }
}

/// The accounts that a transaction can change and that matter to the bot.
struct Watched {
    addresses: Vec<Address>,
    before: Vec<Option<AccountInfo>>,
}

fn token_account(account: Option<&AccountInfo>) -> Option<TokenAccount> {
    TokenAccount::decode(account?).ok()
}

impl Watched {
    fn wealth(&self, owner: &Address, accounts: &[Option<AccountInfo>]) -> Wealth {
        let mut wealth = Wealth::default();
        for (address, account) in self.addresses.iter().zip(accounts) {
            let Some(account) = account else { continue };
            if address == owner {
                wealth.sol += i128::from(account.lamports);
            }
            let Some(token) = token_account(Some(account)).filter(|token| token.owner == *owner) else { continue };
            wealth.sol += i128::from(account.lamports);
            // The lamports of the account already count wrapped SOL.
            if token.mint != WRAPPED_SOL_MINT {
                *wealth.tokens.entry(token.mint).or_default() += i128::from(token.amount);
            }
        }
        wealth
    }

    /// Checks that nobody else can use what the wallets have after the swap.
    fn check_control(&self, after: &[Option<AccountInfo>], terms: &SwapTerms<'_>) -> Result<(), WalletError> {
        let ours: Vec<Address> =
            [Some(terms.taker), terms.sponsor].into_iter().flatten().map(|k| k.address()).collect();
        for ((address, before), after) in self.addresses.iter().zip(&self.before).zip(after) {
            let Some(after) = after else { continue };
            if ours.contains(address) && (after.owner != SYSTEM_PROGRAM_ID || !after.data.is_empty()) {
                return Err(unexpected(format!("it gives away the wallet {address}")));
            }
            let Some(now) = token_account(Some(after)) else { continue };
            let kept = match token_account(before.as_ref()).filter(|before| ours.contains(&before.owner)) {
                Some(before) => {
                    now.owner == before.owner
                        && now.close_authority == before.close_authority
                        && (now.delegate.is_none() || now.delegate == before.delegate)
                        && now.delegated_amount <= before.delegated_amount
                }
                None if ours.contains(&now.owner) => {
                    let closes = now.close_authority.is_none_or(|authority| ours.contains(&authority));
                    closes && now.delegate.is_none()
                }
                None => continue,
            };
            if !kept || now.state == AccountState::Frozen {
                return Err(unexpected(format!("it gives away the token account {address}")));
            }
        }
        Ok(())
    }

    fn check(&self, after: &[Option<AccountInfo>], terms: &SwapTerms<'_>) -> Result<(), WalletError> {
        self.check_control(after, terms)?;
        let taker = terms.taker.address();
        let (old, new) = (self.wealth(&taker, &self.before), self.wealth(&taker, after));
        let when = |condition: bool, amount: u64| if condition { i128::from(amount) } else { 0 };
        let (sells_sol, buys_sol) = (terms.input == WRAPPED_SOL_MINT, terms.output == WRAPPED_SOL_MINT);

        let sol = new.sol - old.sol + when(sells_sol, terms.amount) + i128::from(terms.taker_cost);
        if buys_sol && sol < i128::from(terms.least_out) {
            return Err(SwapRefusal::GivesLess { got: sol, least: terms.least_out }.into());
        }
        if sol < 0 {
            return Err(unexpected(format!("it costs the taker {} lamports too much", -sol)));
        }
        for mint in old.tokens.keys() {
            let lost = old.token(mint) - new.token(mint);
            if lost > when(*mint == terms.input, terms.amount) {
                return Err(unexpected(format!("it takes {lost} of {mint}")));
            }
        }
        let got = new.token(&terms.output) - old.token(&terms.output);
        if !buys_sol && got < i128::from(terms.least_out) {
            return Err(SwapRefusal::GivesLess { got, least: terms.least_out }.into());
        }

        let Some(sponsor) = terms.sponsor.map(|sponsor| sponsor.address()) else { return Ok(()) };
        let (old, new) = (self.wealth(&sponsor, &self.before), self.wealth(&sponsor, after));
        let lost = old.sol - new.sol;
        if lost > i128::from(terms.sponsor_cost) {
            return Err(unexpected(format!("it costs the sponsor {lost} lamports")));
        }
        match old.tokens.keys().find(|mint| new.token(mint) < old.token(mint)) {
            Some(mint) => Err(unexpected(format!("it takes {mint} from the sponsor"))),
            None => Ok(()),
        }
    }
}

impl Wallet {
    /// Checks a transaction that is not from this bot, and signs it when it does only what the
    /// terms allow. Returns it without sending it. `deadline` is the last valid block height that
    /// its author gave.
    pub async fn sign_swap(
        &self,
        mut transaction: Transaction,
        deadline: Option<u64>,
        terms: &SwapTerms<'_>,
    ) -> Result<Prepared, WalletError> {
        let payer = terms.payer().address();
        let signers: Vec<Address> = transaction.signatures.iter().map(|(address, _)| *address).collect();
        let allowed: BTreeSet<Address> = [payer, terms.taker.address()].into();
        if signers.first() != Some(&payer) || BTreeSet::from_iter(signers.iter().copied()) != allowed {
            return Err(unexpected(format!("its signers are {signers:?}")));
        }
        let contents = self.read_contents(&transaction).await?;
        let first = contents.instructions.first();
        if first.is_some_and(|first| first.program_id == SYSTEM_PROGRAM_ID && first.data.starts_with(&ADVANCE_NONCE)) {
            return Err(unexpected("it never expires"));
        }
        let fee = network_fee(signers.len(), &contents.instructions);
        if fee > terms.payer_cost() {
            return Err(unexpected(format!("its network fee is {fee} lamports")));
        }

        let watched = self.watch(&contents.instructions, &allowed).await?;
        let (_, after) = self.simulate_swap(&transaction, &watched.addresses).await?;
        watched.check(&after, terms)?;

        // The newest blockhash ends last, so the swap cannot land after it. With only the word of
        // the author, a swap that still lands could count as lost.
        let newest = self.rpc.get_latest_blockhash().await?.last_valid_block_height;
        let keys: Vec<&Keypair> = terms.sponsor.into_iter().chain([terms.taker]).map(Arc::as_ref).collect();
        sign(&mut transaction, &keys)?;
        let last_valid_block_height = deadline.map_or(newest, |deadline| deadline.max(newest));
        let lifetime = LatestBlockhash { blockhash: contents.blockhash, last_valid_block_height };
        let prepared = Prepared::new(&transaction, &lifetime)?;
        // Two swaps with the same bytes would be one swap.
        if self.signatures.get(&prepared.signature).is_some() {
            return Err(WalletError::NoFreshBlockhash);
        }
        self.signatures.put(prepared.signature.clone(), (), SIGNATURE_LIFE);
        Ok(prepared)
    }

    /// Runs a swap that the bot put together in a simulation, to learn its size and its cost.
    pub async fn probe_swap(
        &self,
        payer: &Address,
        instructions: &[Instruction],
        tables: &[LookupTable],
    ) -> Result<SwapProbe, WalletError> {
        // The node replaces the blockhash.
        let transaction = MessageV0::compile(payer, &Address([0; 32]), instructions, tables)?.into_transaction();
        let before = self.rpc.get_balance(payer).await?;
        let (units, after) = self.simulate_swap(&transaction, &[*payer]).await?;
        let after = after.into_iter().flatten().map(|account| account.lamports).sum();
        Ok(SwapProbe { units: units.unwrap_or(MAX_SWAP_UNITS), payer_loss: before.saturating_sub(after) })
    }

    /// The compute units of a swap, and the accounts as it leaves them.
    async fn simulate_swap(
        &self,
        transaction: &Transaction,
        addresses: &[Address],
    ) -> Result<(Option<u64>, Vec<Option<AccountInfo>>), WalletError> {
        let (simulation, after) = self.rpc.simulate_accounts(&transaction.to_base64(), addresses).await?;
        let Some(failure) = simulation.err else { return Ok((simulation.units_consumed, after)) };
        let data = json!({ "err": failure.0, "logs": simulation.logs });
        let reason = RpcError::json_rpc(SIMULATION_FAILED, "The swap failed in a simulation").with_data(data);
        Err(SwapRefusal::Fails(Box::new(reason)).into())
    }

    async fn read_contents(&self, transaction: &Transaction) -> Result<Contents, WalletError> {
        let bytes = &transaction.message_bytes;
        match MessageV0::decode(bytes) {
            Ok(message) => {
                let tables = self.lookup_tables(message.lookups.iter().map(|lookup| lookup.table).collect()).await?;
                Ok(Contents { instructions: message.instructions(&tables)?, blockhash: message.recent_blockhash })
            }
            // A legacy message has no version. Any other version stays refused.
            Err(MessageError::UnsupportedVersion) => {
                let message = LegacyMessage::deserialize(bytes).map_err(unexpected)?;
                Ok(Contents { instructions: message.decompile()?, blockhash: message.recent_blockhash })
            }
            Err(error) => Err(error.into()),
        }
    }

    /// The tables of a message. Without one, the message does not tell its accounts.
    async fn lookup_tables(&self, addresses: Vec<Address>) -> Result<Vec<LookupTable>, WalletError> {
        let accounts = self.rpc.get_multiple_accounts(&addresses).await?;
        let read = |(address, account): (&Address, Option<AccountInfo>)| match account {
            Some(account) => Ok(LookupTable::decode(*address, &account)?),
            None => Err(MessageError::MissingLookupTable(*address).into()),
        };
        addresses.iter().zip(accounts).map(read).collect()
    }

    /// Our wallets, and the writable accounts that are ours or that do not exist yet.
    async fn watch(&self, instructions: &[Instruction], ours: &BTreeSet<Address>) -> Result<Watched, WalletError> {
        let metas = instructions.iter().flat_map(|instruction| &instruction.accounts);
        let writable = metas.filter(|meta| meta.writable).map(|meta| meta.address);
        let addresses: Vec<Address> =
            ours.iter().copied().chain(writable).collect::<BTreeSet<_>>().into_iter().collect();
        let accounts = self.rpc.get_account_starts(&addresses, ACCOUNT_START).await?;
        let matters = |(address, account): &(Address, Option<AccountInfo>)| {
            let Some(account) = account else { return true };
            ours.contains(address) || token_account(Some(account)).is_some_and(|token| ours.contains(&token.owner))
        };
        let (addresses, before) = addresses.into_iter().zip(accounts).filter(matters).unzip();
        Ok(Watched { addresses, before })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use timba_protocol::address::TOKEN_PROGRAM_ID;
    use timba_protocol::AccountMeta;
    use timba_runtime::solana::instructions::{set_compute_unit_limit, set_compute_unit_price, transfer_sol};
    use timba_runtime::solana::keypair::verify_signature;
    use timba_runtime::solana::lookup_table::LOOKUP_TABLE_PROGRAM_ID;
    use timba_runtime::solana::token::TokenProgram;

    use super::*;
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::{message, token_data, FakeChain};
    use crate::wallet::PaymentProblem;

    const BLOCKHASH: Address = Address([9; 32]);
    const EXCHANGE: Address = Address([8; 32]);
    const STRANGER: Address = Address([6; 32]);
    const OTHER_MINT: Address = Address([5; 32]);
    const RENT: u64 = 2_039_280;
    const SOL: u64 = 1_000_000_000;

    /// A taker with 1 SOL and 50 USDC, and a sponsor with 2 SOL.
    struct World {
        chain: FakeChain,
        wallet: Wallet,
        taker: Arc<Keypair>,
        sponsor: Arc<Keypair>,
    }

    fn usdc_of(owner: &Address) -> Address {
        TokenProgram::Token.account_of(owner, &USDC_MINT)
    }

    fn wrapped_of(owner: &Address) -> Address {
        TokenProgram::Token.account_of(owner, &WRAPPED_SOL_MINT)
    }

    fn world() -> World {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let (taker, sponsor) = (wallet.signer(7).unwrap(), Arc::new(Keypair::from_seed(&[3; 32])));
        chain.fund(&taker.address(), SOL);
        chain.fund(&sponsor.address(), 2 * SOL);
        let usdc = token_data(&USDC_MINT, &taker.address(), 50_000_000, None);
        chain.set_account(&usdc_of(&taker.address()), &TOKEN_PROGRAM_ID, RENT, &usdc);
        World { chain, wallet, taker, sponsor }
    }

    impl World {
        /// 15 USDC for at least 0.1 SOL.
        fn sells_usdc(&self) -> SwapTerms<'_> {
            SwapTerms {
                taker: &self.taker,
                sponsor: None,
                input: USDC_MINT,
                output: WRAPPED_SOL_MINT,
                amount: 15_000_000,
                least_out: SOL / 10,
                taker_cost: 10_000,
                sponsor_cost: 0,
            }
        }

        /// 0.1 SOL for at least 15 USDC.
        fn buys_usdc(&self) -> SwapTerms<'_> {
            SwapTerms {
                input: WRAPPED_SOL_MINT,
                output: USDC_MINT,
                amount: SOL / 10,
                least_out: 15_000_000,
                ..self.sells_usdc()
            }
        }

        fn swap(&self) -> Instruction {
            let taker = self.taker.address();
            let accounts = vec![
                AccountMeta::writable_signer(taker),
                AccountMeta::writable(usdc_of(&taker)),
                AccountMeta::writable(wrapped_of(&taker)),
                AccountMeta::writable(STRANGER),
            ];
            Instruction { program_id: EXCHANGE, accounts, data: vec![1] }
        }

        fn transaction(&self, payer: &Keypair, instructions: &[Instruction]) -> Transaction {
            MessageV0::compile(&payer.address(), &BLOCKHASH, instructions, &[]).unwrap().into_transaction()
        }

        fn leaves_sol(&self, owner: &Address, lamports: u64) {
            self.chain.simulate_account(owner, Some((&SYSTEM_PROGRAM_ID, lamports, &[])));
        }

        fn leaves_tokens(&self, address: &Address, data: &[u8]) {
            self.chain.simulate_account(address, Some((&TOKEN_PROGRAM_ID, RENT, data)));
        }

        fn leaves_usdc(&self, amount: u64) {
            let taker = self.taker.address();
            self.leaves_tokens(&usdc_of(&taker), &token_data(&USDC_MINT, &taker, amount, None));
        }

        async fn sign(&self, terms: &SwapTerms<'_>) -> Result<Prepared, WalletError> {
            let transaction = self.transaction(terms.payer(), &[self.swap()]);
            self.wallet.sign_swap(transaction, None, terms).await
        }

        async fn refusal(&self, terms: &SwapTerms<'_>) -> String {
            self.sign(terms).await.unwrap_err().to_string()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_does_what_the_quote_says_is_signed() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_usdc(35_000_000);
        // The fee and other costs take all of the 10000 lamports.
        world.leaves_sol(&taker, SOL + SOL / 10 - 10_000);
        let prepared = world.sign(&world.sells_usdc()).await.unwrap();
        let transaction = Transaction::from_base64(&prepared.wire).unwrap();
        let signature = transaction.signature_of(&taker).unwrap();
        assert!(verify_signature(&taker, &transaction.message_bytes, signature));
        assert_eq!(prepared.signature, bs58::encode(signature).into_string());
        assert_eq!((prepared.blockhash.as_str(), prepared.last_valid_block_height), (&*BLOCKHASH.to_base58(), 1_150));
        assert_eq!(message(&prepared.wire).recent_blockhash, BLOCKHASH);
        assert!(world.chain.sent().is_empty());
        // The same bytes again would not be a second swap.
        assert_eq!(world.sign(&world.sells_usdc()).await, Err(WalletError::NoFreshBlockhash));

        // Too little by one lamport, or one unit too expensive.
        world.leaves_sol(&taker, SOL + SOL / 10 - 10_001);
        let error = world.sign(&world.sells_usdc()).await.unwrap_err();
        assert_eq!(error.problem(), PaymentProblem::PriceMoved);
        assert_eq!(error.to_string(), "Swap transaction refused: it gives 99999999 and not at least 100000000");
        world.leaves_sol(&taker, SOL * 2);
        world.leaves_usdc(34_999_999);
        assert!(world.refusal(&world.sells_usdc()).await.ends_with(&format!("it takes 15000001 of {USDC_MINT}")));
    }

    #[tokio::test(start_paused = true)]
    async fn the_later_deadline_counts() {
        let world = world();
        world.leaves_sol(&world.taker.address(), 2 * SOL);
        for (blockhash, claimed, deadline) in [(1, None, 1_150), (2, Some(1_149), 1_150), (3, Some(1_151), 1_151)] {
            let hash = Address([blockhash; 32]);
            let payer = world.taker.address();
            let transaction = MessageV0::compile(&payer, &hash, &[world.swap()], &[]).unwrap().into_transaction();
            let signed = world.wallet.sign_swap(transaction, claimed, &world.sells_usdc()).await.unwrap();
            assert_eq!(signed.last_valid_block_height, deadline);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn buying_a_token_costs_the_amount_and_the_fee() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_usdc(65_000_000);
        world.leaves_sol(&taker, SOL - SOL / 10 - 10_000);
        assert!(world.sign(&world.buys_usdc()).await.is_ok());

        world.leaves_sol(&taker, SOL - SOL / 10 - 10_001);
        assert!(world.refusal(&world.buys_usdc()).await.ends_with("it costs the taker 1 lamports too much"));
        world.leaves_sol(&taker, SOL - SOL / 10);
        world.leaves_usdc(64_999_999);
        let error = world.sign(&world.buys_usdc()).await.unwrap_err();
        let expected = SwapRefusal::GivesLess { got: 14_999_999, least: 15_000_000 };
        assert_eq!(error, WalletError::SwapRefused(expected));
    }

    #[tokio::test(start_paused = true)]
    async fn rent_in_own_accounts_is_not_a_cost() {
        let world = world();
        let taker = world.taker.address();
        world.chain.remove_account(&usdc_of(&taker));
        world.leaves_usdc(15_000_000);
        world.leaves_sol(&taker, SOL - SOL / 10 - 5_000 - RENT);
        assert!(world.sign(&world.buys_usdc()).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn wrapped_sol_that_was_there_becomes_sol() {
        let world = world();
        let taker = world.taker.address();
        let wrapped = token_data(&WRAPPED_SOL_MINT, &taker, SOL, Some(RENT));
        world.chain.set_account(&wrapped_of(&taker), &TOKEN_PROGRAM_ID, SOL + RENT, &wrapped);
        world.chain.simulate_account(&wrapped_of(&taker), None);
        world.leaves_usdc(35_000_000);
        world.leaves_sol(&taker, 2 * SOL + RENT + SOL / 10);
        assert!(world.sign(&world.sells_usdc()).await.is_ok());
        world.leaves_sol(&taker, 2 * SOL);
        assert!(world.refusal(&world.sells_usdc()).await.contains("it gives -2029280 and not at least"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_takes_no_other_token() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_sol(&taker, 2 * SOL);
        world.chain.set_account(&STRANGER, &TOKEN_PROGRAM_ID, RENT, &token_data(&OTHER_MINT, &taker, 7, None));
        assert!(world.sign(&world.sells_usdc()).await.is_ok());
        world.leaves_tokens(&STRANGER, &token_data(&OTHER_MINT, &taker, 6, None));
        assert!(world.refusal(&world.sells_usdc()).await.ends_with(&format!("it takes 1 of {OTHER_MINT}")));
    }

    #[tokio::test(start_paused = true)]
    async fn the_wallets_stay_in_control() {
        let world = world();
        let taker = world.taker.address();
        let account = usdc_of(&taker);
        world.leaves_sol(&taker, 2 * SOL);
        let refused = format!("Swap transaction refused: it gives away the token account {account}");
        let data = token_data(&USDC_MINT, &taker, 50_000_000, None);
        let with = |offset: usize, bytes: &[u8]| {
            let mut data = data.clone();
            data[offset..offset + bytes.len()].copy_from_slice(bytes);
            data
        };
        let delegate = [&[1, 0, 0, 0][..], &STRANGER.0].concat();
        for changed in
            [with(32, &STRANGER.0), with(72, &delegate), with(108, &[2]), with(121, &[1]), with(129, &delegate)]
        {
            world.leaves_tokens(&account, &changed);
            assert_eq!(world.refusal(&world.sells_usdc()).await, refused);
        }
        // What was so before is not the fault of the swap.
        let old = [with(72, &delegate), with(129, &delegate)];
        for (index, old) in old.iter().enumerate() {
            world.chain.set_account(&account, &TOKEN_PROGRAM_ID, RENT, old);
            world.leaves_tokens(&account, old);
            let hash = Address([index as u8 + 20; 32]);
            let message = MessageV0::compile(&taker, &hash, &[world.swap()], &[]).unwrap();
            assert!(world.wallet.sign_swap(message.into_transaction(), None, &world.sells_usdc()).await.is_ok());
        }

        for after in [(&STRANGER, &[][..]), (&SYSTEM_PROGRAM_ID, &[0; 80])] {
            world.chain.simulate_account(&taker, Some((after.0, 2 * SOL, after.1)));
            let refused = format!("Swap transaction refused: it gives away the wallet {taker}");
            assert_eq!(world.refusal(&world.sells_usdc()).await, refused);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_account_of_the_taker_has_no_other_master() {
        let world = world();
        let (taker, sponsor) = (world.taker.address(), world.sponsor.address());
        let account = usdc_of(&taker);
        world.chain.remove_account(&account);
        world.leaves_sol(&taker, SOL);
        let with_authority = |offset: usize, address: &Address| {
            let mut data = token_data(&USDC_MINT, &taker, 15_000_000, None);
            data[offset] = 1;
            data[offset + 4..offset + 36].copy_from_slice(&address.0);
            data
        };
        for (offset, address) in [(129, STRANGER), (72, STRANGER), (72, sponsor), (129, sponsor)] {
            world.leaves_tokens(&account, &with_authority(offset, &address));
            let refused = format!("Swap transaction refused: it gives away the token account {account}");
            assert_eq!(world.refusal(&world.buys_usdc()).await, refused);
        }
        // A sponsor may close the account that it paid for.
        world.leaves_sol(&sponsor, 2 * SOL);
        let sponsored = SwapTerms { sponsor: Some(&world.sponsor), sponsor_cost: 10_000, ..world.buys_usdc() };
        assert!(world.sign(&sponsored).await.is_ok());
        // Who controls the new account of a stranger does not matter.
        world.chain.simulate_account(&account, None);
        let mut of_stranger = token_data(&USDC_MINT, &STRANGER, 1, None);
        of_stranger[72] = 1;
        world.leaves_tokens(&STRANGER, &of_stranger);
        assert!(world.refusal(&world.buys_usdc()).await.contains("it gives 0 and not at least 15000000"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsor_loses_only_the_cost() {
        let world = world();
        let (taker, sponsor) = (world.taker.address(), world.sponsor.address());
        world.leaves_sol(&taker, SOL + SOL / 10);
        let terms =
            |cost| SwapTerms { sponsor: Some(&world.sponsor), taker_cost: 0, sponsor_cost: cost, ..world.sells_usdc() };
        world.leaves_sol(&sponsor, 2 * SOL - 12_000);
        // This account of the sponsor stays as it is.
        let of_sponsor = |amount| token_data(&OTHER_MINT, &sponsor, amount, None);
        world.chain.set_account(&STRANGER, &TOKEN_PROGRAM_ID, RENT, &of_sponsor(5));
        let prepared = world.sign(&terms(12_000)).await.unwrap();
        let signed = Transaction::from_base64(&prepared.wire).unwrap();
        assert_eq!(signed.signatures.iter().map(|(address, _)| *address).collect::<Vec<_>>(), [sponsor, taker]);
        assert!(signed.is_fully_signed());
        assert!(world.refusal(&terms(11_999)).await.ends_with("it costs the sponsor 12000 lamports"));
        // The fee of two signatures.
        assert!(world.refusal(&terms(9_999)).await.ends_with("its network fee is 10000 lamports"));

        world.leaves_tokens(&STRANGER, &of_sponsor(4));
        assert!(world.refusal(&terms(12_000)).await.ends_with(&format!("it takes {OTHER_MINT} from the sponsor")));
        // The taker pays nothing for the network here.
        world.leaves_tokens(&STRANGER, &of_sponsor(6));
        world.leaves_sol(&taker, SOL + SOL / 10 - 1);
        assert!(world.refusal(&terms(12_000)).await.contains("it gives 99999999 and not at least"));
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_expected_wallets_sign_and_pay() {
        let world = world();
        let (taker, sponsor) = (world.taker.clone(), world.sponsor.clone());
        let terms = world.sells_usdc();
        let sponsored = || SwapTerms { sponsor: Some(&world.sponsor), sponsor_cost: 10_000, ..world.sells_usdc() };
        let other = Instruction {
            program_id: EXCHANGE,
            accounts: vec![AccountMeta::readonly_signer(STRANGER)],
            data: Vec::new(),
        };
        let only_sponsor = transfer_sol(&sponsor.address(), &STRANGER, 1);
        for (transaction, terms) in [
            // The sponsor pays, or signs, without being one.
            (world.transaction(&sponsor, &[world.swap()]), &terms),
            (world.transaction(&taker, &[world.swap(), only_sponsor.clone()]), &terms),
            // A stranger has to sign too.
            (world.transaction(&taker, &[world.swap(), other]), &terms),
            // The taker pays instead of the sponsor, or does not sign at all.
            (world.transaction(&taker, &[world.swap()]), &sponsored()),
            (world.transaction(&taker, &[world.swap(), only_sponsor.clone()]), &sponsored()),
            (world.transaction(&sponsor, &[only_sponsor]), &sponsored()),
        ] {
            let error = world.wallet.sign_swap(transaction, None, terms).await.unwrap_err().to_string();
            assert!(error.starts_with("Swap transaction refused: its signers are ["), "{error}");
        }
        assert!(world.chain.rpc.calls_for("simulateTransaction").is_empty());
        assert_eq!(terms.payer().address(), taker.address());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_never_expires_is_refused() {
        let world = world();
        world.leaves_sol(&world.taker.address(), 2 * SOL);
        let nonce = Instruction { program_id: SYSTEM_PROGRAM_ID, accounts: Vec::new(), data: ADVANCE_NONCE.to_vec() };
        let transaction = world.transaction(&world.taker, &[nonce.clone(), world.swap()]);
        let error = world.wallet.sign_swap(transaction, None, &world.sells_usdc()).await.unwrap_err();
        assert_eq!(error.to_string(), "Swap transaction refused: it never expires");
        // Only the first instruction can do that, and only the one of the system program.
        let mut fake = nonce.clone();
        fake.program_id = EXCHANGE;
        let transaction = world.transaction(&world.taker, &[fake, nonce, world.swap()]);
        assert!(world.wallet.sign_swap(transaction, None, &world.sells_usdc()).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_would_fail_is_refused_with_its_reason() {
        let world = world();
        let fails = |failure: Value, logs: Value| {
            let value = json!({ "err": failure, "logs": logs, "unitsConsumed": 1, "accounts": null });
            world.chain.rpc.push("simulateTransaction", Ok(json!({ "context": { "slot": 1 }, "value": value })));
        };
        for (failure, logs, problem) in [
            (json!({ "InstructionError": [2, { "Custom": 6001 }] }), json!([]), PaymentProblem::PriceMoved),
            (
                json!({ "InstructionError": [2, { "Custom": 1 }] }),
                json!(["Transfer: insufficient lamports 5, need 7"]),
                PaymentProblem::MissingSol { lamports: 2 },
            ),
            (json!({ "InstructionError": [2, { "Custom": 6000 }] }), json!([]), PaymentProblem::Rejected),
        ] {
            fails(failure, logs);
            let error = world.sign(&world.sells_usdc()).await.unwrap_err();
            assert_eq!(error.problem(), problem);
            assert!(error.to_string().contains("it would fail: The swap failed in a simulation"), "{error}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_probe_tells_the_size_and_the_cost() {
        let world = world();
        let (payer, swap) = (world.sponsor.address(), [world.swap()]);
        world.leaves_sol(&payer, 2 * SOL - 12_345);
        let probe = world.wallet.probe_swap(&payer, &swap, &[]).await.unwrap();
        assert_eq!(probe, SwapProbe { units: 450, payer_loss: 12_345 });
        world.leaves_sol(&payer, 3 * SOL);
        assert_eq!(world.wallet.probe_swap(&payer, &swap, &[]).await.unwrap().payer_loss, 0);
        world.chain.change(|settings| settings.units = None);
        let error = world.wallet.probe_swap(&payer, &swap, &[]).await.unwrap_err();
        assert!(matches!(error, WalletError::SwapRefused(SwapRefusal::Fails(_))), "{error}");
        world.chain.rpc.on(|_, method, _| {
            let answer = json!({ "context": { "slot": 1 }, "value": { "err": null, "logs": [], "accounts": [null] } });
            (method == "simulateTransaction").then_some(Ok(answer))
        });
        let units = world.wallet.probe_swap(&payer, &swap, &[]).await.unwrap().units;
        assert_eq!(units, 1_400_000, "the most that a node allows");
    }

    #[tokio::test(start_paused = true)]
    async fn accounts_come_from_lookup_tables_too() {
        let world = world();
        let taker = world.taker.address();
        let table = LookupTable { address: Address([40; 32]), addresses: vec![usdc_of(&taker), STRANGER] };
        let message = MessageV0::compile(&taker, &BLOCKHASH, &[world.swap()], std::slice::from_ref(&table)).unwrap();
        assert_eq!(message.lookups.len(), 1);
        let transaction = message.into_transaction();
        let terms = world.sells_usdc();
        let sign = || world.wallet.sign_swap(transaction.clone(), None, &terms);
        let missing = MessageError::MissingLookupTable(table.address);
        assert_eq!(sign().await, Err(WalletError::Message(missing)));

        let header = [&[1, 0, 0, 0][..], &[0; 52]].concat();
        let data = [&header[..], &table.addresses[0].0, &table.addresses[1].0].concat();
        world.chain.set_account(&table.address, &LOOKUP_TABLE_PROGRAM_ID, 1, &data);
        world.leaves_sol(&taker, 2 * SOL);
        world.leaves_usdc(1);
        assert!(sign().await.unwrap_err().to_string().contains("it takes 49999999 of"));
        world.leaves_usdc(35_000_000);
        assert!(sign().await.is_ok());
        world.chain.set_account(&table.address, &TOKEN_PROGRAM_ID, 1, &data);
        assert!(matches!(sign().await, Err(WalletError::Account(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn messages_of_both_known_versions_are_read() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_sol(&taker, 2 * SOL);
        let legacy = LegacyMessage::compile(&taker, &BLOCKHASH, &[world.swap()]).unwrap();
        let signed = world.wallet.sign_swap(Transaction::from_message(&legacy), None, &world.sells_usdc()).await;
        assert_eq!(signed.unwrap().blockhash, BLOCKHASH.to_base58());

        let mut other = world.transaction(&world.taker, &[world.swap()]);
        other.message_bytes[0] = 0x81;
        let error = world.wallet.sign_swap(other.clone(), None, &world.sells_usdc()).await.unwrap_err();
        assert!(matches!(error, WalletError::SwapRefused(SwapRefusal::Unexpected(_))), "{error}");
        other.message_bytes[0] = 0x80;
        other.message_bytes.push(0);
        let error = world.wallet.sign_swap(other, None, &world.sells_usdc()).await.unwrap_err();
        assert!(matches!(error, WalletError::Message(MessageError::Decode(_))), "{error}");
    }

    #[test]
    fn the_network_fee_follows_from_the_compute_budget() {
        let other =
            |count: usize| vec![Instruction { program_id: EXCHANGE, accounts: vec![], data: vec![2, 9] }; count];
        let budget = |data: Vec<u8>| Instruction { program_id: COMPUTE_BUDGET_PROGRAM_ID, accounts: vec![], data };
        let fee = |signatures, budget: &[Instruction], others| {
            network_fee(signatures, &[budget, &other(others)[..]].concat())
        };
        assert_eq!(fee(1, &[], 3), 5_000);
        assert_eq!(fee(2, &[], 3), 10_000);
        let (limit, price) = (set_compute_unit_limit(100_001), set_compute_unit_price(10_000));
        assert_eq!(fee(1, &[limit.clone(), price.clone()], 3), 5_000 + 1_001, "rounded up");
        assert_eq!(fee(1, std::slice::from_ref(&price), 3), 5_000 + 6_000, "200000 units for each instruction");
        assert_eq!(fee(1, std::slice::from_ref(&price), 8), 5_000 + 14_000, "at most 1.4 million units");
        assert_eq!(fee(1, &[price.clone(), set_compute_unit_limit(u32::MAX)], 1), 5_000 + 14_000);
        assert_eq!(fee(1, &[budget(vec![]), budget(vec![1, 255, 255]), limit], 1), 5_000);
        assert_eq!(fee(1, &[set_compute_unit_price(u64::MAX)], 7), u64::MAX);
    }
}
