//! Swap transactions, which another service builds and wallets of the bot sign.
//!
//! A signature allows everything that is in a transaction. So the bot first reads who signs and
//! who pays, and runs the transaction in a simulation. It signs only when the user loses no more
//! than the quoted amount and the network fee, gets at least the quoted minimum, and stays in
//! control of every account that they have. The state of the chain can change after that, so
//! [`Allowed`] also limits what the instructions themselves can do. For a sponsor, only the
//! instructions count.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::json;
use timba_protocol::address::{COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::contracts::PROGRAM_ID;
use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::lookup_table::{LookupTable, LOOKUP_TABLE_PROGRAM_ID};
use timba_runtime::solana::message::{sign, MessageError, MessageV0};
use timba_runtime::solana::rpc::{AccountInfo, LatestBlockhash, RpcError};
use timba_runtime::solana::token::{
    is_empty, AccountState, TokenAccount, TokenProgram, TOKEN_2022_PROGRAM_ID, TOKEN_ACCOUNT_BYTES,
};
use timba_runtime::solana::Keypair;

use super::payment::SIGNATURE_LIFE;
use super::swap_instructions::{Allowed, Sponsor};
use super::{Prepared, Wallet, WalletError};
use crate::tokens::registry::REFERRAL_PROGRAM;

const SIGNATURE_FEE: u64 = 5_000;
const MICRO_LAMPORTS: u128 = 1_000_000;
/// What a transaction without a limit may use for each instruction, and in total.
const DEFAULT_UNITS: u64 = 200_000;
pub const MAX_SWAP_UNITS: u64 = 1_400_000;
const SET_COMPUTE_UNIT_LIMIT: u8 = 2;
const SET_COMPUTE_UNIT_PRICE: u8 = 3;
/// The programs of the games and of the fees. The bot has its own transactions for them.
const OTHER_PROGRAMS: [Address; 2] = [PROGRAM_ID, REFERRAL_PROGRAM];
/// Their accounts give power to the wallets that they name: over a stake, a mint, a program or a
/// table.
const POWER_PROGRAMS: [Address; 8] = [
    SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID,
    LOOKUP_TABLE_PROGRAM_ID,
    Address::from_static("Stake11111111111111111111111111111111111111"),
    Address::from_static("Vote111111111111111111111111111111111111111"),
    Address::from_static("BPFLoaderUpgradeab1e11111111111111111111111"),
    Address::from_static("LoaderV411111111111111111111111111111111111"),
];
/// Enough of an account to see whose tokens it holds.
const ACCOUNT_START: usize = TOKEN_ACCOUNT_BYTES + 1;
/// Blocks after the end of the newest blockhash. An author can know a newer one than our node,
/// but none lives for this much longer.
const LATER_BLOCKS: u64 = 150;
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwapProbe {
    pub units: u64,
    /// The lamports of the taker before it.
    pub taker_had: u64,
    /// Lamports that the taker has more after it and after the closes. The wrapped SOL that it
    /// gets does not count.
    pub taker_gain: i128,
    /// The closes that work: of accounts that are new and empty.
    pub closes: Vec<Instruction>,
}

/// What a swap may do to the wallets that sign it.
pub struct SwapTerms<'a> {
    pub taker: &'a Arc<Keypair>,
    /// Pays the network fee when the taker does not, and lends it SOL.
    pub sponsor: Option<&'a Arc<Keypair>>,
    pub input: Address,
    pub output: Address,
    /// The most that the taker pays, in base units of the input.
    pub amount: u64,
    /// The least that the taker gets, in base units of the output.
    pub least_out: u64,
    /// The least that the swap program itself makes sure of, also when prices change after the
    /// simulation.
    pub promised_out: u64,
    /// Lamports that the taker may lose besides the swap, for fees and rent.
    pub taker_cost: u64,
    /// Lamports that the taker may also lose for accounts that the swap opens for others.
    pub taker_deposits: u64,
    /// The most lamports that the sponsor pays for the network.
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
    /// All accounts and programs, also the ones that no instruction names: a program can call them.
    addresses: Vec<Address>,
    instructions: Vec<Instruction>,
    blockhash: Address,
}

/// What the taker has, before or after the swap.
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

/// The accounts that a transaction can change and that matter to the taker.
struct Watched {
    taker: Address,
    addresses: Vec<Address>,
    before: Vec<Option<AccountInfo>>,
}

fn token_account(account: Option<&AccountInfo>) -> Option<TokenAccount> {
    TokenAccount::decode(account?).ok()
}

/// The tokens of a wallet in an account.
fn tokens_of(wallet: &Address, account: Option<&AccountInfo>) -> Option<TokenAccount> {
    token_account(account).filter(|token| token.owner == *wallet)
}

/// Whether a wallet has power over an account that is no part of a swap. Exchanges keep accounts
/// for their traders, so those may change.
fn controls(wallet: &Address, account: &AccountInfo) -> bool {
    let is_named = account.data.windows(wallet.0.len()).any(|part| part == wallet.0);
    is_named && POWER_PROGRAMS.contains(&account.owner) && tokens_of(wallet, Some(account)).is_none()
}

impl Watched {
    fn wealth(&self, accounts: &[Option<AccountInfo>]) -> Wealth {
        let mut wealth = Wealth::default();
        for (address, account) in self.addresses.iter().zip(accounts) {
            let Some(account) = account else { continue };
            if *address == self.taker {
                wealth.sol += i128::from(account.lamports);
            }
            let Some(token) = tokens_of(&self.taker, Some(account)) else { continue };
            wealth.sol += i128::from(account.lamports);
            // The lamports of the account already count wrapped SOL.
            if token.mint != WRAPPED_SOL_MINT {
                *wealth.tokens.entry(token.mint).or_default() += i128::from(token.amount);
            }
        }
        wealth
    }

    /// The lamports for accounts that the swap opens for others, such as the fee account of a pool.
    fn deposits(&self, after: &[Option<AccountInfo>]) -> i128 {
        let mut sum = 0;
        for ((address, before), after) in self.addresses.iter().zip(&self.before).zip(after) {
            let Some(after) = after.as_ref().filter(|_| *address != self.taker) else { continue };
            // Anybody can send SOL to an account before a program opens it.
            let had = match before {
                None => 0,
                Some(before) if before.owner == SYSTEM_PROGRAM_ID && after.owner != SYSTEM_PROGRAM_ID => {
                    before.lamports
                }
                Some(_) => continue,
            };
            if tokens_of(&self.taker, Some(after)).is_none() {
                sum += i128::from(after.lamports) - i128::from(had);
            }
        }
        sum
    }

    /// Checks that nobody else can use what the taker has after the swap.
    fn check_control(&self, after: &[Option<AccountInfo>]) -> Result<(), WalletError> {
        let taker = &self.taker;
        for ((address, before), after) in self.addresses.iter().zip(&self.before).zip(after) {
            for token in [before, after].into_iter().filter_map(|account| tokens_of(taker, account.as_ref())) {
                // Only the wallet itself could ever give others a right to its usual account.
                if token.program.account_of(taker, &token.mint) != *address {
                    return Err(unexpected(format!("{address} is not the usual token account of the taker")));
                }
            }
            if let Some(before) = before.as_ref().filter(|before| controls(taker, before)) {
                // The bot knows only the start of what was there.
                let is_same = |after: &AccountInfo| {
                    (after.owner, after.lamports) == (before.owner, before.lamports)
                        && after.data.starts_with(&before.data)
                };
                if !after.as_ref().is_some_and(is_same) {
                    return Err(unexpected(format!("it changes {address}, which the taker controls")));
                }
            }
            let Some(after) = after else { continue };
            if address == taker && (after.owner != SYSTEM_PROGRAM_ID || !after.data.is_empty()) {
                return Err(unexpected(format!("it gives away the wallet {address}")));
            }
            let Some(now) = token_account(Some(after)) else { continue };
            let kept = match tokens_of(taker, before.as_ref()) {
                Some(before) => {
                    now.owner == before.owner
                        && now.close_authority == before.close_authority
                        && (now.delegate.is_none() || now.delegate == before.delegate)
                        && now.delegated_amount <= before.delegated_amount
                }
                None if now.owner == *taker => {
                    now.close_authority.is_none_or(|authority| authority == *taker) && now.delegate.is_none()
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
        self.check_control(after)?;
        let (old, new) = (self.wealth(&self.before), self.wealth(after));
        let when = |condition: bool, amount: u64| if condition { i128::from(amount) } else { 0 };
        let (sells_sol, buys_sol) = (terms.input == WRAPPED_SOL_MINT, terms.output == WRAPPED_SOL_MINT);

        let costs = i128::from(terms.taker_cost) + self.deposits(after).min(terms.taker_deposits.into());
        let sol = new.sol - old.sol + when(sells_sol, terms.amount) + costs;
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
        Ok(())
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
        let (payer, taker) = (terms.payer().address(), terms.taker.address());
        let signed_by: Vec<Address> = transaction.signatures.iter().map(|(address, _)| *address).collect();
        if signed_by.first() != Some(&payer) || BTreeSet::from_iter(&signed_by) != BTreeSet::from([&payer, &taker]) {
            return Err(unexpected(format!("its signers are {signed_by:?}")));
        }
        let contents = self.read_contents(&transaction).await?;
        if let Some(program) = contents.addresses.iter().find(|address| OTHER_PROGRAMS.contains(address)) {
            return Err(unexpected(format!("it names the program {program}")));
        }
        let fee = network_fee(signed_by.len(), &contents.instructions);
        if fee > terms.payer_cost() {
            return Err(unexpected(format!("its network fee is {fee} lamports")));
        }
        let operator_trades = self.operator().is_ok_and(|operator| operator.address() == taker);
        let allowed = Allowed {
            taker,
            sponsor: terms.sponsor.map(|sponsor| Sponsor { address: sponsor.address(), network_fee: fee }),
            // The operator gives its signature only to Jupiter itself.
            all_routers: terms.sponsor.is_none() && !operator_trades,
            input: terms.input,
            output: terms.output,
            amount: terms.amount,
            least_out: terms.promised_out,
            deposits: terms.taker_deposits,
        };
        allowed.check(&contents.instructions).map_err(unexpected)?;

        let watched = self.watch(&contents.instructions, taker).await?;
        let (_, after) = self.simulate_swap(&transaction, &watched.addresses).await?;
        watched.check(&after, terms)?;

        // The newest blockhash ends last, so the swap cannot land after it. With only the word of
        // the author, a swap that still lands could count as lost.
        let newest = self.rpc.get_latest_blockhash().await?.last_valid_block_height;
        let keys: Vec<&Keypair> = terms.sponsor.into_iter().chain([terms.taker]).map(Arc::as_ref).collect();
        sign(&mut transaction, &keys)?;
        let latest = newest.saturating_add(LATER_BLOCKS);
        let last_valid_block_height = deadline.map_or(newest, |deadline| deadline.clamp(newest, latest));
        let lifetime = LatestBlockhash { blockhash: contents.blockhash, last_valid_block_height };
        let prepared = Prepared::new(&transaction, &lifetime)?;
        // Two swaps with the same bytes would be one swap.
        if self.signatures.get(&prepared.signature).is_some() {
            return Err(WalletError::NoFreshBlockhash);
        }
        self.signatures.put(prepared.signature.clone(), (), SIGNATURE_LIFE);
        Ok(prepared)
    }

    /// Runs a swap to wrapped SOL that the bot put together in a simulation, to learn its size and
    /// its cost, and which of the `closes` can follow it.
    pub async fn probe_swap(
        &self,
        payer: &Address,
        taker: &Address,
        instructions: &[Instruction],
        tables: &[LookupTable],
        closes: Vec<Instruction>,
    ) -> Result<SwapProbe, WalletError> {
        // The node replaces the blockhash.
        let transaction = MessageV0::compile(payer, &Address([0; 32]), instructions, tables)?.into_transaction();
        let own = [*taker, TokenProgram::Token.account_of(taker, &WRAPPED_SOL_MINT)];
        let closed = closes.iter().filter_map(|close| close.accounts.first()).map(|account| account.address);
        let accounts = Vec::from_iter(own.into_iter().chain(closed));
        let before = self.rpc.get_multiple_accounts(&accounts).await?;
        let (units, after) = self.simulate_swap(&transaction, &accounts).await?;
        let taker_had = before.first().and_then(Option::as_ref).map_or(0, |account| account.lamports);

        let mut changes = before.iter().map(Option::as_ref).zip(after.iter().map(Option::as_ref));
        let unwrapped = |account: Option<&AccountInfo>| {
            let wrapped = token_account(account).map_or(0, |token| token.amount);
            i128::from(account.map_or(0, |account| account.lamports)) - i128::from(wrapped)
        };
        let gain: i128 = changes.by_ref().take(own.len()).map(|(old, new)| unwrapped(new) - unwrapped(old)).sum();
        // An account that was there before stays, and so does one that still holds something.
        let works = |old: Option<&AccountInfo>, new: Option<&AccountInfo>| {
            new.filter(|new| token_account(old).is_none() && is_empty(new)).map(|new| i128::from(new.lamports))
        };
        let (closes, rents): (Vec<Instruction>, Vec<i128>) =
            closes.into_iter().zip(changes).filter_map(|(close, (old, new))| Some((close, works(old, new)?))).unzip();
        let taker_gain = gain + rents.into_iter().sum::<i128>();
        Ok(SwapProbe { units: units.unwrap_or(MAX_SWAP_UNITS), taker_had, taker_gain, closes })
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
                let addresses = message.accounts(&tables)?.into_iter().map(|account| account.address).collect();
                let instructions = message.instructions(&tables)?;
                Ok(Contents { addresses, instructions, blockhash: message.recent_blockhash })
            }
            // A legacy message has no version. Any other version stays refused.
            Err(MessageError::UnsupportedVersion) => {
                let message = LegacyMessage::deserialize(bytes).map_err(unexpected)?;
                let instructions = message.decompile()?;
                Ok(Contents { addresses: message.account_keys, instructions, blockhash: message.recent_blockhash })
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

    /// The taker, and the writable accounts that are its own, that it controls, or that no program
    /// has opened yet.
    async fn watch(&self, instructions: &[Instruction], taker: Address) -> Result<Watched, WalletError> {
        let metas = instructions.iter().flat_map(|instruction| &instruction.accounts);
        let writable = metas.filter(|meta| meta.writable).map(|meta| meta.address);
        let addresses = Vec::from_iter(writable.chain([taker]).collect::<BTreeSet<_>>());
        let accounts = self.rpc.get_account_starts(&addresses, ACCOUNT_START).await?;
        let matters = |(address, account): &(Address, Option<AccountInfo>)| {
            let Some(account) = account else { return true };
            *address == taker
                || account.owner == SYSTEM_PROGRAM_ID
                || tokens_of(&taker, Some(account)).is_some()
                || controls(&taker, account)
        };
        let (addresses, before) = addresses.into_iter().zip(accounts).filter(matters).unzip();
        Ok(Watched { taker, addresses, before })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use timba_protocol::address::ASSOCIATED_TOKEN_PROGRAM_ID;
    use timba_protocol::AccountMeta;
    use timba_runtime::solana::instructions::{
        close_token_account, set_compute_unit_limit, set_compute_unit_price, transfer_sol,
    };
    use timba_runtime::solana::keypair::verify_signature;

    use super::*;
    use crate::tokens::registry::{JUPITER_PROGRAM, OKX_PROGRAM, USDC_MINT};
    use crate::wallet::swap_instructions::testing::route;
    use crate::wallet::swap_instructions::LOAN;
    use crate::wallet::testing::{message, token_data, FakeChain};
    use crate::wallet::PaymentProblem;

    const BLOCKHASH: Address = Address([9; 32]);
    const EXCHANGE: Address = JUPITER_PROGRAM;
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

    fn other_of(owner: &Address) -> Address {
        TokenProgram::Token.account_of(owner, &OTHER_MINT)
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
                promised_out: SOL / 10,
                taker_cost: 10_000,
                taker_deposits: 0,
                sponsor_cost: 0,
            }
        }

        /// The same, but the sponsor pays the network fee of 10,000 lamports first.
        fn sponsored(&self) -> SwapTerms<'_> {
            SwapTerms { sponsor: Some(&self.sponsor), taker_cost: 0, sponsor_cost: 10_000, ..self.sells_usdc() }
        }

        /// These instructions between a loan and its repayment.
        fn lent(&self, instructions: &[Instruction]) -> Vec<Instruction> {
            let (taker, sponsor) = (self.taker.address(), self.sponsor.address());
            let (loan, repayment) =
                (transfer_sol(&sponsor, &taker, LOAN), transfer_sol(&taker, &sponsor, LOAN + 10_000));
            [&[loan], instructions, &[repayment]].concat()
        }

        /// 0.1 SOL for at least 15 USDC.
        fn buys_usdc(&self) -> SwapTerms<'_> {
            SwapTerms {
                input: WRAPPED_SOL_MINT,
                output: USDC_MINT,
                amount: SOL / 10,
                least_out: 15_000_000,
                promised_out: 15_000_000,
                ..self.sells_usdc()
            }
        }

        /// A swap that these terms allow. It also changes an account of a stranger and one more
        /// account of the taker.
        fn swap_for(&self, terms: &SwapTerms<'_>) -> Instruction {
            let taker = self.taker.address();
            let mut swap = route(&taker, (terms.input, terms.output), terms.amount, terms.promised_out);
            swap.accounts.extend([STRANGER, other_of(&taker)].map(AccountMeta::writable));
            swap
        }

        fn swap(&self) -> Instruction {
            self.swap_for(&self.sells_usdc())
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
            let swap = vec![self.swap_for(terms)];
            let instructions = if terms.sponsor.is_some() { self.lent(&swap) } else { swap };
            self.wallet.sign_swap(self.transaction(terms.payer(), &instructions), None, terms).await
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
    async fn the_later_deadline_counts_up_to_a_limit() {
        let world = world();
        world.leaves_sol(&world.taker.address(), 2 * SOL);
        for (blockhash, claimed, deadline) in [
            (1, None, 1_150),
            (2, Some(1_149), 1_150),
            (3, Some(1_151), 1_151),
            // The newest block is 1,000, and no blockhash lives for 300 blocks.
            (4, Some(1_300), 1_300),
            (5, Some(1_301), 1_300),
            (6, Some(u64::MAX), 1_300),
        ] {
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
    async fn new_accounts_of_others_explain_a_loss() {
        let world = world();
        let taker = world.taker.address();
        let terms = || SwapTerms { taker_deposits: RENT, ..world.buys_usdc() };
        let pool = |lamports: u64| world.chain.simulate_account(&STRANGER, Some((&EXCHANGE, lamports, &[1; 170])));
        let costs = |lamports: u64| world.leaves_sol(&taker, SOL - SOL / 10 - 10_000 - lamports);
        world.leaves_usdc(65_000_000);
        for (opens, lost, too_much) in
            [(RENT, RENT, 0), (RENT, RENT + 1, 1), (RENT - 1, RENT, 1), (RENT + 1, RENT + 1, 1), (0, 1, 1)]
        {
            pool(opens);
            costs(lost);
            let result = world.sign(&terms()).await.map_err(|error| error.to_string());
            match too_much {
                0 => assert!(result.is_ok(), "{result:?}"),
                _ => {
                    assert!(result.unwrap_err().ends_with(&format!("it costs the taker {too_much} lamports too much")))
                }
            }
        }
        // An account that was there explains nothing, and the terms can allow no new one.
        pool(RENT);
        costs(RENT);
        assert!(world
            .refusal(&world.buys_usdc())
            .await
            .ends_with(&format!("it costs the taker {RENT} lamports too much")));
        world.chain.set_account(&STRANGER, &EXCHANGE, 1, &[1; 170]);
        assert!(world.refusal(&terms()).await.ends_with(&format!("it costs the taker {RENT} lamports too much")));
    }

    #[tokio::test(start_paused = true)]
    async fn new_accounts_of_the_taker_count_once() {
        let world = world();
        let taker = world.taker.address();
        let terms = SwapTerms { taker_deposits: 5 * SOL, ..world.buys_usdc() };
        world.chain.remove_account(&usdc_of(&taker));
        world.leaves_usdc(15_000_000);
        world.leaves_sol(&taker, SOL - SOL / 10 - 10_000 - RENT - 1);
        assert!(world.refusal(&terms).await.ends_with("it costs the taker 1 lamports too much"));
        // Nor does the wallet itself, when it had no SOL.
        world.chain.remove_account(&taker);
        world.leaves_sol(&taker, 7);
        let sold = SwapTerms { taker_deposits: 5 * SOL, taker_cost: 5_000, ..world.sells_usdc() };
        let expected = SwapRefusal::GivesLess { got: i128::from(5_007 + RENT), least: SOL / 10 };
        assert_eq!(world.sign(&sold).await, Err(expected.into()));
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
        let other = |amount: u64| token_data(&OTHER_MINT, &taker, amount, None);
        world.chain.set_account(&other_of(&taker), &TOKEN_PROGRAM_ID, RENT, &other(7));
        assert!(world.sign(&world.sells_usdc()).await.is_ok());
        world.leaves_tokens(&other_of(&taker), &other(6));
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
        world.leaves_tokens(&account, &with_authority(129, &taker));
        assert!(world.sign(&world.buys_usdc()).await.is_ok());
        // Who controls the new account of a stranger does not matter.
        world.chain.simulate_account(&account, None);
        let mut of_stranger = token_data(&USDC_MINT, &STRANGER, 1, None);
        of_stranger[72] = 1;
        world.leaves_tokens(&STRANGER, &of_stranger);
        assert!(world.refusal(&world.buys_usdc()).await.contains("it gives 0 and not at least 15000000"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsor_pays_only_the_network_fee() {
        let world = world();
        let (taker, sponsor) = (world.taker.address(), world.sponsor.address());
        world.leaves_sol(&taker, SOL + SOL / 10);
        let prepared = world.sign(&world.sponsored()).await.unwrap();
        let signed = Transaction::from_base64(&prepared.wire).unwrap();
        assert_eq!(signed.signatures.iter().map(|(address, _)| *address).collect::<Vec<_>>(), [sponsor, taker]);
        assert!(signed.is_fully_signed());
        // The fee of two signatures.
        let cheaper = SwapTerms { sponsor_cost: 9_999, ..world.sponsored() };
        assert!(world.refusal(&cheaper).await.ends_with("its network fee is 10000 lamports"));
        // The taker pays nothing besides its amounts.
        world.leaves_sol(&taker, SOL + SOL / 10 - 1);
        assert!(world.refusal(&world.sponsored()).await.contains("it gives 99999999 and not at least"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsor_is_only_in_its_loan() {
        let world = world();
        let (taker, sponsor) = (world.taker.address(), world.sponsor.address());
        // In every simulation, the wallets get back what they give.
        world.leaves_sol(&taker, 2 * SOL);
        world.leaves_sol(&sponsor, 2 * SOL);
        let sign = async |instructions: &[Instruction]| {
            let transaction = world.transaction(&world.sponsor, instructions);
            let signed = world.wallet.sign_swap(transaction, None, &world.sponsored()).await;
            signed.map(drop).map_err(|error| error.to_string().replace("Swap transaction refused: ", ""))
        };
        let (lend, repay) =
            (|sum: u64| transfer_sol(&sponsor, &taker, sum), |sum: u64| transfer_sol(&taker, &sponsor, sum));
        let mut named = world.swap();
        named.accounts.push(AccountMeta::writable_signer(sponsor));
        let open = Instruction {
            program_id: ASSOCIATED_TOKEN_PROGRAM_ID,
            accounts: [sponsor, wrapped_of(&taker), taker, WRAPPED_SOL_MINT].map(AccountMeta::writable).to_vec(),
            data: vec![1],
        };
        let (no_loan, no_repayment) = ("it needs one loan before the swap", "it needs one repayment after the swap");
        for (instructions, reason) in [
            (world.lent(&[named]), no_repayment),
            (world.lent(&[open, world.swap()]), no_loan),
            (vec![world.swap(), repay(10_000)], no_loan),
            (vec![lend(LOAN), world.swap(), transfer_sol(&taker, &STRANGER, LOAN + 10_000)], no_repayment),
            (vec![lend(LOAN), world.swap(), repay(LOAN + 9_999)], "it repays 5009999 lamports and not 5010000"),
            (vec![lend(LOAN), world.swap(), repay(LOAN + 10_001)], "it repays 5010001 lamports and not 5010000"),
            (
                vec![lend(LOAN + 1), world.swap(), repay(LOAN + 10_001)],
                "it lends 5000001 lamports and may lend 5000000",
            ),
        ] {
            assert_eq!(sign(&instructions).await, Err(reason.into()));
        }
        assert!(world.chain.rpc.calls_for("simulateTransaction").is_empty());
        assert_eq!(sign(&world.lent(&[world.swap()])).await, Ok(()));
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_expected_wallets_sign_and_pay() {
        let world = world();
        let (taker, sponsor) = (world.taker.clone(), world.sponsor.clone());
        let terms = world.sells_usdc();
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
            (world.transaction(&taker, &[world.swap()]), &world.sponsored()),
            (world.transaction(&taker, &[world.swap(), only_sponsor.clone()]), &world.sponsored()),
            (world.transaction(&sponsor, &[only_sponsor]), &world.sponsored()),
        ] {
            let error = world.wallet.sign_swap(transaction, None, terms).await.unwrap_err().to_string();
            assert!(error.starts_with("Swap transaction refused: its signers are ["), "{error}");
        }
        assert!(world.chain.rpc.calls_for("simulateTransaction").is_empty());
        assert_eq!(terms.payer().address(), taker.address());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_names_no_other_program_of_the_bot() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_sol(&taker, 2 * SOL);
        for program in [PROGRAM_ID, REFERRAL_PROGRAM] {
            let refused = format!("Swap transaction refused: it names the program {program}");
            let refusal = async |transaction: Transaction| {
                world.wallet.sign_swap(transaction, None, &world.sells_usdc()).await.unwrap_err().to_string()
            };
            let called = Instruction { program_id: program, accounts: Vec::new(), data: vec![1] };
            assert_eq!(refusal(world.transaction(&world.taker, &[world.swap(), called.clone()])).await, refused);
            let legacy = LegacyMessage::compile(&taker, &BLOCKHASH, &[world.swap(), called]).unwrap();
            assert_eq!(refusal(Transaction::from_message(&legacy)).await, refused);

            let mut given = world.swap();
            given.accounts.push(AccountMeta::readonly(program));
            assert_eq!(refusal(world.transaction(&world.taker, std::slice::from_ref(&given))).await, refused);
            let table = LookupTable { address: Address([40; 32]), addresses: vec![program, STRANGER] };
            let data = [&[1, 0, 0, 0][..], &[0; 52], &program.0, &STRANGER.0].concat();
            world.chain.set_account(&table.address, &LOOKUP_TABLE_PROGRAM_ID, 1, &data);
            let message = MessageV0::compile(&taker, &BLOCKHASH, &[given], &[table]).unwrap();
            assert!(!message.static_keys.contains(&program));
            assert_eq!(refusal(message.into_transaction()).await, refused);

            // No instruction needs this key.
            let mut message = MessageV0::compile(&taker, &BLOCKHASH, &[world.swap()], &[]).unwrap();
            message.static_keys.push(program);
            message.header.num_readonly_unsigned_accounts += 1;
            assert_eq!(refusal(message.into_transaction()).await, refused);
        }
        assert!(world.chain.rpc.calls_for("simulateTransaction").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_instructions_of_a_swap_are_signed() {
        let world = world();
        let (taker, sponsor) = (world.taker.address(), world.sponsor.address());
        // In every simulation, the wallets get back what they give.
        world.leaves_sol(&taker, 2 * SOL);
        world.leaves_sol(&sponsor, 2 * SOL);
        world.wallet.set_operator(Keypair::from_seed(&[3; 32]));
        let call = |program: Address, accounts: &[Address], data: &[u8]| {
            let signs = |address: &Address| [taker, sponsor].contains(address);
            let meta = |address: &Address| AccountMeta { address: *address, signer: signs(address), writable: true };
            Instruction { program_id: program, accounts: accounts.iter().map(meta).collect(), data: data.to_vec() }
        };
        let tokens = |kind: u8| [&[kind][..], &5_u64.to_le_bytes(), &[6]].concat();
        let lamports = |kind: u8| [&[kind, 0, 0, 0][..], &5_u64.to_le_bytes(), &[0; 32]].concat();
        for (payer, wallet, terms) in [
            (&world.taker, taker, &world.sells_usdc()),
            (&world.sponsor, taker, &world.sponsored()),
            (&world.sponsor, sponsor, &world.sponsored()),
        ] {
            let refund = call(STRANGER, &[OTHER_MINT, usdc_of(&taker)], &[1]);
            for instructions in [
                vec![transfer_sol(&wallet, &STRANGER, 5), refund.clone()],
                vec![call(TOKEN_PROGRAM_ID, &[usdc_of(&wallet), STRANGER, wallet], &tokens(3)), refund.clone()],
                vec![call(TOKEN_PROGRAM_ID, &[usdc_of(&wallet), USDC_MINT, STRANGER, wallet], &tokens(12))],
                vec![call(TOKEN_PROGRAM_ID, &[usdc_of(&wallet), STRANGER, wallet], &tokens(4))],
                vec![call(TOKEN_PROGRAM_ID, &[usdc_of(&wallet), wallet], &tokens(6))],
                vec![call(TOKEN_PROGRAM_ID, &[usdc_of(&wallet), USDC_MINT, wallet], &tokens(8))],
                vec![call(TOKEN_2022_PROGRAM_ID, &[usdc_of(&wallet), USDC_MINT, wallet], &tokens(26))],
                vec![call(SYSTEM_PROGRAM_ID, &[wallet, STRANGER], &lamports(3))],
                vec![
                    call(SYSTEM_PROGRAM_ID, &[wallet], &lamports(8)),
                    call(SYSTEM_PROGRAM_ID, &[wallet], &lamports(1)),
                ],
                // It never expires.
                vec![call(SYSTEM_PROGRAM_ID, &[STRANGER, OTHER_MINT, wallet], &[4, 0, 0, 0])],
                vec![refund],
            ] {
                let names_sponsor = instructions.iter().flat_map(|it| &it.accounts).any(|it| it.address == sponsor);
                let mut all = [&instructions[..], &[world.swap()]].concat();
                if terms.sponsor.is_some() {
                    all = world.lent(&all);
                }
                let transaction = world.transaction(payer, &all);
                let error = world.wallet.sign_swap(transaction, None, terms).await.unwrap_err().to_string();
                let reason =
                    if names_sponsor { "it needs one loan before the swap" } else { "no swap needs the instruction " };
                assert!(error.starts_with(&format!("Swap transaction refused: {reason}")), "{error}");
            }
        }
        assert!(world.chain.rpc.calls_for("simulateTransaction").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_order_limits_the_instructions() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_sol(&taker, 2 * SOL);
        let sign = async |payer: &Keypair, instructions: &[Instruction], terms: &SwapTerms<'_>| {
            let signed = world.wallet.sign_swap(world.transaction(payer, instructions), None, terms).await;
            signed.map(drop).map_err(|error| error.to_string().replace("Swap transaction refused: ", ""))
        };
        let terms = world.sells_usdc();
        let swap = |amount: u64, least: u64| route(&taker, (USDC_MINT, WRAPPED_SOL_MINT), amount, least);
        assert_eq!(sign(&world.taker, &[swap(15_000_000, SOL / 10)], &terms).await, Ok(()));
        let more = sign(&world.taker, &[swap(15_000_001, SOL / 10)], &terms).await;
        assert_eq!(more, Err("it sells 15000001 and not 15000000".into()));
        let less = sign(&world.taker, &[swap(15_000_000, SOL / 10 - 1)], &terms).await;
        assert_eq!(less, Err("it makes sure of only 99999999 and not of 100000000".into()));

        let open = Instruction {
            program_id: ASSOCIATED_TOKEN_PROGRAM_ID,
            accounts: [taker, usdc_of(&STRANGER), STRANGER, USDC_MINT].map(AccountMeta::writable).to_vec(),
            data: vec![1],
        };
        let with_deposits = |taker_deposits: u64| SwapTerms { taker_deposits, ..world.sells_usdc() };
        let both = [open, swap(15_000_000, SOL / 10)];
        assert_eq!(sign(&world.taker, &both, &with_deposits(RENT)).await, Ok(()));
        let refused = format!("it pays for accounts of others {RENT} lamports and may use {}", RENT - 1);
        assert_eq!(sign(&world.taker, &both, &with_deposits(RENT - 1)).await, Err(refused));
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_signs_only_for_jupiter_itself() {
        let world = world();
        world.leaves_sol(&world.taker.address(), 2 * SOL);
        // The amount in, the quote and the slippage follow an ID.
        let accounts = world.swap().accounts;
        let numbers = [15_000_000_u64.to_le_bytes(), (SOL / 10).to_le_bytes(), [0; 8]].concat();
        let data = [&[0xaa, 0x29, 0x55, 0xb1, 0x84, 0x50, 0x1f, 0x35][..], &[0; 8], &numbers].concat();
        let okx = Instruction { program_id: OKX_PROGRAM, accounts, data };
        let sign = async |payer: &Keypair, instructions: &[Instruction], terms: &SwapTerms<'_>| {
            let transaction = world.transaction(payer, instructions);
            world.wallet.sign_swap(transaction, None, terms).await.map(drop).map_err(|error| error.to_string())
        };
        let refused = format!(
            "Swap transaction refused: no swap needs the instruction aa2955b184501f35 of the program {OKX_PROGRAM}"
        );
        let only = std::slice::from_ref(&okx);
        let sponsored = async |instructions| sign(&world.sponsor, &world.lent(instructions), &world.sponsored()).await;
        assert_eq!(sponsored(only).await, Err("Swap transaction refused: it has no swap".into()));
        assert_eq!(sponsored(&[okx.clone(), world.swap()]).await, Err(refused.clone()));
        assert_eq!(sign(&world.taker, only, &world.sells_usdc()).await, Ok(()));
        world.wallet.set_operator(Keypair::from_bytes(&*world.taker.to_bytes()).unwrap());
        assert_eq!(sign(&world.taker, only, &world.sells_usdc()).await, Err(refused));
    }

    #[tokio::test(start_paused = true)]
    async fn what_the_taker_controls_stays_as_it_is() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_sol(&taker, 2 * SOL);
        let refused = format!("Swap transaction refused: it changes {STRANGER}, which the taker controls");
        let (program, stake) = (Address([41; 32]), POWER_PROGRAMS[4]);
        let data = [&[1; 9][..], &taker.0, &[2; 200]].concat();
        let with = |index: usize| {
            let mut data = data.clone();
            data[index] = 3;
            data
        };
        world.chain.set_account(&STRANGER, &stake, RENT, &data);
        for after in [
            None,
            Some((&stake, RENT + 1, &data)),
            Some((&SYSTEM_PROGRAM_ID, RENT, &data)),
            Some((&stake, RENT, &with(8))),
            Some((&stake, RENT, &with(41))),
        ] {
            world.chain.simulate_account(&STRANGER, after.map(|(owner, lamports, data)| (owner, lamports, &data[..])));
            assert_eq!(world.refusal(&world.sells_usdc()).await, refused);
        }
        world.chain.simulate_account(&STRANGER, Some((&stake, RENT, &data)));
        assert!(world.sign(&world.sells_usdc()).await.is_ok());
        // The first 166 bytes tell whether an account holds tokens.
        let (_, read) = world.chain.rpc.calls_for("getMultipleAccounts").pop().unwrap();
        assert_eq!(read[1]["dataSlice"], json!({ "offset": 0, "length": 166 }));

        // Exchanges keep accounts for their traders, and a swap changes those.
        let of_taker = [&[1; 9][..], &taker.0, &[2; 100]].concat();
        let changed = [&of_taker[..100], &[4; 41]].concat();
        let sign = async |hash: u8| {
            let message = MessageV0::compile(&taker, &Address([hash; 32]), &[world.swap()], &[]).unwrap();
            world.wallet.sign_swap(message.into_transaction(), None, &world.sells_usdc()).await
        };
        world.chain.set_account(&STRANGER, &program, RENT, &of_taker);
        world.chain.simulate_account(&STRANGER, Some((&program, RENT, &changed)));
        assert!(sign(50).await.is_ok());
        // So do the tokens of others, such as the ones of a pool.
        let tokens = |amount: u64| token_data(&USDC_MINT, &program, amount, None);
        world.chain.set_account(&STRANGER, &TOKEN_PROGRAM_ID, RENT, &tokens(7));
        world.chain.simulate_account(&STRANGER, Some((&TOKEN_PROGRAM_ID, RENT, &tokens(9))));
        assert!(sign(49).await.is_ok());
        // Not a stake, a nonce, a mint, a program or a table, for users and for the operator.
        for is_operator in [false, true] {
            if is_operator {
                world.wallet.set_operator(Keypair::from_bytes(&*world.taker.to_bytes()).unwrap());
            }
            for owner in POWER_PROGRAMS {
                world.chain.set_account(&STRANGER, &owner, RENT, &of_taker);
                world.chain.simulate_account(&STRANGER, Some((&owner, RENT, &changed)));
                assert_eq!(sign(51).await.unwrap_err().to_string(), refused, "{owner}");
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_that_a_program_owns_does_not_swap() {
        let world = world();
        let taker = world.taker.address();
        world.chain.set_account(&taker, &STRANGER, SOL, &[]);
        world.chain.simulate_account(&taker, Some((&STRANGER, 2 * SOL, &[])));
        let refused = format!("Swap transaction refused: it gives away the wallet {taker}");
        assert_eq!(world.refusal(&world.sells_usdc()).await, refused);
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_uses_only_the_usual_token_accounts_of_the_taker() {
        let world = world();
        let taker = world.taker.address();
        world.leaves_sol(&taker, 2 * SOL);
        let refused = format!("Swap transaction refused: {STRANGER} is not the usual token account of the taker");
        for terms in [world.sells_usdc(), world.sponsored()] {
            let data = token_data(&USDC_MINT, &taker, 7, None);
            // It is there before the swap, or only after it.
            world.chain.set_account(&STRANGER, &TOKEN_PROGRAM_ID, RENT, &data);
            assert_eq!(world.refusal(&terms).await, refused);
            world.chain.remove_account(&STRANGER);
            world.leaves_tokens(&STRANGER, &data);
            assert_eq!(world.refusal(&terms).await, refused);
            world.chain.simulate_account(&STRANGER, None);
        }
        assert!(world.sign(&world.sells_usdc()).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn sol_can_be_at_an_address_before_its_account() {
        let world = world();
        let taker = world.taker.address();
        let account = usdc_of(&taker);
        let fund = |address: &Address, lamports: u64| {
            world.chain.set_account(address, &SYSTEM_PROGRAM_ID, lamports, &[]);
        };
        fund(&account, 1);
        world.leaves_usdc(15_000_000);
        let costs = |lamports: u64| world.leaves_sol(&taker, SOL - SOL / 10 - 10_000 - RENT - lamports);
        costs(0);
        assert!(world.sign(&world.buys_usdc()).await.is_ok());

        // The same for the account of a pool.
        fund(&STRANGER, 1_000);
        world.chain.simulate_account(&STRANGER, Some((&EXCHANGE, RENT, &[1; 170])));
        let terms = || SwapTerms { taker_deposits: 5 * SOL, ..world.buys_usdc() };
        costs(RENT - 999);
        assert!(world.refusal(&terms()).await.ends_with("it costs the taker 1 lamports too much"));
        costs(RENT - 1_000);
        let message = MessageV0::compile(&taker, &Address([60; 32]), &[world.swap_for(&terms())], &[]).unwrap();
        assert!(world.wallet.sign_swap(message.into_transaction(), None, &terms()).await.is_ok());
        // SOL that only moves to somebody is no deposit.
        world.leaves_sol(&STRANGER, RENT);
        costs(1);
        assert!(world.refusal(&terms()).await.ends_with("it costs the taker 1 lamports too much"));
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
            // The code of a node that says the same.
            assert!(error.to_string().ends_with("The swap failed in a simulation (code -32002)"), "{error}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_probe_tells_the_size_and_the_cost() {
        let world = world();
        let (payer, taker, swap) = (world.sponsor.address(), world.taker.address(), [world.swap()]);
        let probe = async || world.wallet.probe_swap(&payer, &taker, &swap, &[], Vec::new()).await;
        let expected = |taker_gain: i128| Ok(SwapProbe { units: 450, taker_had: SOL, taker_gain, closes: Vec::new() });
        world.leaves_sol(&taker, SOL - 12_345);
        assert_eq!(probe().await, expected(-12_345));
        // Of a wrapped SOL account, only the deposit counts, before and after the swap.
        let wrapped = |lamports: u64| (RENT + lamports, token_data(&WRAPPED_SOL_MINT, &taker, lamports, Some(RENT)));
        let (lamports, data) = wrapped(7_000);
        world.chain.simulate_account(&wrapped_of(&taker), Some((&TOKEN_PROGRAM_ID, lamports, &data)));
        assert_eq!(probe().await, expected(i128::from(RENT) - 12_345));
        let (lamports, data) = wrapped(500);
        world.chain.set_account(&wrapped_of(&taker), &TOKEN_PROGRAM_ID, lamports, &data);
        assert_eq!(probe().await, expected(-12_345));
        world.leaves_sol(&taker, 3 * SOL);
        assert_eq!(probe().await, expected(2 * i128::from(SOL)));
        // A wallet that never had SOL.
        world.chain.remove_account(&taker);
        assert_eq!(probe().await.unwrap().taker_had, 0);

        world.chain.change(|settings| settings.units = None);
        let error = probe().await.unwrap_err();
        assert!(matches!(error, WalletError::SwapRefused(SwapRefusal::Fails(_))), "{error}");
        world.chain.rpc.on(|_, method, _| {
            let value = json!({ "err": null, "logs": [], "accounts": [null, null] });
            (method == "simulateTransaction").then(|| Ok(json!({ "context": { "slot": 1 }, "value": value })))
        });
        assert_eq!(probe().await.unwrap().units, 1_400_000, "the most that a node allows");
    }

    #[tokio::test(start_paused = true)]
    async fn a_probe_closes_only_new_and_empty_accounts() {
        let world = world();
        let (taker, stranger) = (world.taker.address(), STRANGER);
        let (first, second) = (other_of(&taker), other_of(&stranger));
        let close = |account: &Address| close_token_account(&TOKEN_PROGRAM_ID, account, &taker, &taker);
        let probe = async || {
            let closes = vec![close(&first), close(&second)];
            let probe = world.wallet.probe_swap(&taker, &taker, &[world.swap()], &[], closes).await.unwrap();
            (probe.taker_gain, probe.closes)
        };
        let after = |address: &Address, lamports: u64, amount: u64| {
            let data = token_data(&OTHER_MINT, &taker, amount, None);
            world.chain.simulate_account(address, Some((&TOKEN_PROGRAM_ID, lamports, &data)));
        };
        world.leaves_sol(&taker, SOL - 1_000);
        assert_eq!(probe().await, (-1_000, vec![]), "the swap opens no account");
        // The rent comes back, and with it SOL that was at the address before.
        world.chain.fund(&second, 1);
        after(&first, 300, 0);
        after(&second, 50, 0);
        assert_eq!(probe().await, (-650, vec![close(&first), close(&second)]));
        after(&first, 300, 1);
        assert_eq!(probe().await, (-950, vec![close(&second)]), "it holds something");
        after(&first, 300, 0);
        world.chain.set_account(&second, &TOKEN_PROGRAM_ID, 50, &token_data(&OTHER_MINT, &taker, 0, None));
        assert_eq!(probe().await, (-700, vec![close(&first)]), "it was there before");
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
