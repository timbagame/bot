//! Accounts, blocks and transactions of the fake chain.

use std::collections::{BTreeMap, HashMap};

use anyhow::{Context, Result};
use indexmap::IndexMap;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use timba_protocol::address::{
    find_associated_token_address, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT,
};
use timba_protocol::contracts::{
    find_game_token_pda, find_game_vault_pda, find_oracle_pda, GameTokenAccount, OracleAccount, PROGRAM_ID,
};
use timba_protocol::{AccountMeta, Address, ContractVersion, Instruction};

use super::message::ParsedTransaction;
use super::programs::{
    new_token_account, rent, Account, Accounts, Machine, ProgramError, EXCHANGE_PROGRAM_ID, MEMO_PROGRAM_ID,
};
use super::token::{decode_mint, encode_mint, is_token_program, MintSpec, TOKEN_2022_PROGRAM_ID};

pub const LAMPORTS_PER_SIGNATURE: u64 = 5_000;
const BLOCKS_PER_BLOCKHASH: u64 = 150;
const MILLIS_PER_BLOCK: u64 = 400;
const FIRST_SLOT: u64 = 400_000_000;
/// The slot number runs ahead of the block height, as on the real chain.
const HEIGHT_BEHIND_SLOT: u64 = 22_000_000;
const DEFAULT_UNITS_PER_INSTRUCTION: u64 = 200_000;
const LOADER_PROGRAM_ID: Address = Address::from_static("BPFLoaderUpgradeab1e11111111111111111111111");
/// Money in the account that holds the code of a program.
const CODE_LAMPORTS: u64 = 3_000_000_000;
const METADATA_PROGRAM_ID: Address = Address::from_static("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransactionError {
    AccountNotFound,
    BlockhashNotFound,
    AlreadyProcessed,
    InsufficientFundsForFee,
    InsufficientFundsForRent(usize),
    Instruction(usize, ProgramError),
}

impl TransactionError {
    pub fn to_json(&self) -> Value {
        match self {
            Self::AccountNotFound => json!("AccountNotFound"),
            Self::BlockhashNotFound => json!("BlockhashNotFound"),
            Self::AlreadyProcessed => json!("AlreadyProcessed"),
            Self::InsufficientFundsForFee => json!("InsufficientFundsForFee"),
            Self::InsufficientFundsForRent(index) => json!({ "InsufficientFundsForRent": { "account_index": index } }),
            Self::Instruction(index, error) => json!({ "InstructionError": [index, error.to_json()] }),
        }
    }

    /// The text a node puts in the message of a failed preflight.
    pub fn text(&self) -> String {
        match self {
            Self::AccountNotFound => "Attempt to debit an account but found no record of a prior credit.".into(),
            Self::BlockhashNotFound => "Blockhash not found".into(),
            Self::AlreadyProcessed => "This transaction has already been processed".into(),
            Self::InsufficientFundsForFee => "Insufficient funds for fee".into(),
            Self::InsufficientFundsForRent(index) => {
                format!("Transaction results in an account ({index}) with insufficient funds for rent")
            }
            Self::Instruction(index, ProgramError::Custom(code)) => {
                format!("Error processing Instruction {index}: custom program error: {code:#x}")
            }
            Self::Instruction(index, ProgramError::Named(name)) => {
                format!("Error processing Instruction {index}: {name}")
            }
        }
    }
}

/// What a transaction did, or would do.
#[derive(Debug, Clone)]
pub struct Execution {
    pub accounts: Vec<AccountMeta>,
    pub instructions: Vec<Instruction>,
    pub logs: Vec<String>,
    pub units: u64,
    pub fee: u64,
    pub error: Option<TransactionError>,
    pub before: BTreeMap<Address, Holding>,
    pub after: BTreeMap<Address, Holding>,
}

/// The money in one account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holding {
    pub lamports: u64,
    pub token: Option<TokenHolding>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenHolding {
    pub mint: Address,
    pub owner: Address,
    pub program: Address,
    pub amount: u64,
    pub decimals: u8,
}

#[derive(Debug, Clone)]
pub struct Landed {
    pub transaction: ParsedTransaction,
    pub execution: Execution,
    pub slot: u64,
    pub block_time: u64,
}

pub struct Ledger {
    pub accounts: Accounts,
    pub transactions: IndexMap<String, Landed>,
    pub version: ContractVersion,
    /// The open slot. The next transaction lands in it, and its block time is now.
    pub slot: u64,
    /// Block height at the last clock update and the wall time of the first block.
    started_ms: u64,
    extra_blocks: u64,
    blockhashes: HashMap<[u8; 32], u64>,
    blockhash_counter: u64,
    lookup_tables: BTreeMap<Address, Vec<Address>>,
}

/// The account of a program, which points to the account with its code.
fn program_account(code: &Address) -> Account {
    let data = [&2u32.to_le_bytes()[..], &code.0].concat();
    Account { lamports: rent(data.len()), owner: LOADER_PROGRAM_ID, data, executable: true }
}

impl Ledger {
    pub fn new(version: ContractVersion, now_ms: u64) -> Result<Self> {
        let mut accounts = Accounts::new();
        for program in [
            SYSTEM_PROGRAM_ID,
            COMPUTE_BUDGET_PROGRAM_ID,
            TOKEN_PROGRAM_ID,
            TOKEN_2022_PROGRAM_ID,
            timba_protocol::address::ASSOCIATED_TOKEN_PROGRAM_ID,
            MEMO_PROGRAM_ID,
            EXCHANGE_PROGRAM_ID,
            PROGRAM_ID,
        ] {
            let (code, _) = Address::find_program_address(&[&program.0], &LOADER_PROGRAM_ID)?;
            accounts.insert(program, program_account(&code));
            let data = vec![3; 45];
            accounts
                .insert(code, Account { lamports: CODE_LAMPORTS, owner: LOADER_PROGRAM_ID, data, executable: false });
        }
        Ok(Self {
            accounts,
            transactions: IndexMap::new(),
            version,
            slot: FIRST_SLOT,
            started_ms: now_ms,
            extra_blocks: 0,
            blockhashes: HashMap::new(),
            blockhash_counter: 0,
            lookup_tables: BTreeMap::new(),
        })
    }

    pub fn block_height(&self, now_ms: u64) -> u64 {
        FIRST_SLOT - HEIGHT_BEHIND_SLOT + now_ms.saturating_sub(self.started_ms) / MILLIS_PER_BLOCK + self.extra_blocks
    }

    /// Makes every blockhash that is out now expire.
    pub fn skip_blocks(&mut self, blocks: u64) {
        self.extra_blocks += blocks;
    }

    pub fn latest_blockhash(&mut self, now_ms: u64) -> ([u8; 32], u64) {
        self.blockhash_counter += 1;
        let hash: [u8; 32] = Sha256::digest(format!("parity blockhash {}", self.blockhash_counter)).into();
        let last_valid = self.block_height(now_ms) + BLOCKS_PER_BLOCKHASH;
        self.blockhashes.insert(hash, last_valid);
        (hash, last_valid)
    }

    pub fn blockhash_is_valid(&self, hash: &[u8; 32], now_ms: u64) -> bool {
        self.blockhashes.get(hash).is_some_and(|last_valid| self.block_height(now_ms) <= *last_valid)
    }

    pub fn put_wallet(&mut self, address: Address, lamports: u64) {
        self.accounts.insert(address, Account::wallet(lamports));
    }

    pub fn put_mint(&mut self, address: Address, spec: &MintSpec) {
        let data = encode_mint(&address, spec, 1_000_000_000_000_000);
        let owner = if spec.token_2022 { TOKEN_2022_PROGRAM_ID } else { TOKEN_PROGRAM_ID };
        self.accounts.insert(address, Account { lamports: rent(data.len()), owner, data, executable: false });
    }

    /// Stores the Metaplex metadata account of a classic mint.
    pub fn put_metadata(&mut self, mint: &Address, name: &str, symbol: &str) -> Result<()> {
        let (address, _) =
            Address::find_program_address(&[b"metadata", &METADATA_PROGRAM_ID.0, &mint.0], &METADATA_PROGRAM_ID)?;
        let mut data = vec![4];
        data.extend_from_slice(&[9; 32]);
        data.extend_from_slice(&mint.0);
        for (text, size) in [(name, 32), (symbol, 10), ("", 200)] {
            let mut padded = text.as_bytes().to_vec();
            padded.resize(size, 0);
            data.extend_from_slice(&u32::try_from(size)?.to_le_bytes());
            data.extend_from_slice(&padded);
        }
        data.resize(607, 0);
        self.accounts.insert(
            address,
            Account { lamports: rent(data.len()), owner: METADATA_PROGRAM_ID, data, executable: false },
        );
        Ok(())
    }

    /// Sets the balance of an owner's associated token account. Creates the account when needed.
    pub fn put_tokens(&mut self, owner: &Address, mint: &Address, amount: u64) -> Result<Address> {
        let mint_account = self.accounts.get(mint).context("unknown mint")?;
        let program = mint_account.owner;
        let spec = decode_mint(&mint_account.data).context("account is not a mint")?;
        let address = find_associated_token_address(owner, mint, &program);
        let data = new_token_account(mint, owner, &spec, program == TOKEN_2022_PROGRAM_ID, amount);
        let native = if *mint == WRAPPED_SOL_MINT { amount } else { 0 };
        self.accounts
            .insert(address, Account { lamports: rent(data.len()) + native, owner: program, data, executable: false });
        Ok(address)
    }

    /// The oracle account of the program.
    pub fn put_oracle(&mut self, oracle: &OracleAccount) {
        let data = oracle.encode();
        self.accounts.insert(
            find_oracle_pda(&PROGRAM_ID),
            Account { lamports: rent(data.len()), owner: PROGRAM_ID, data, executable: false },
        );
    }

    /// Makes a mint playable: its vault, and its policy account on contract 0.2.0.
    pub fn put_game_token(&mut self, mint: &Address, minimum: u64, enabled: bool) -> Result<()> {
        let vault = find_game_vault_pda(mint, &PROGRAM_ID);
        self.put_tokens(&vault, mint, 0)?;
        if self.version == ContractVersion::V0_2_0 {
            let token =
                GameTokenAccount { token_mint: *mint, vault_bump: 255, min_amount: minimum, fee_amount: 0, enabled };
            let data = token.encode();
            self.accounts.insert(
                find_game_token_pda(mint, &PROGRAM_ID),
                Account { lamports: rent(data.len()), owner: PROGRAM_ID, data, executable: false },
            );
        }
        Ok(())
    }

    fn holding(&self, accounts: &Accounts, address: &Address) -> Holding {
        let account = accounts.get(address);
        let token = account.filter(|account| is_token_program(&account.owner)).and_then(|account| {
            let token = super::token::decode_token_account(&account.data)?;
            let decimals = decode_mint(&accounts.get(&token.mint)?.data)?.decimals;
            Some(TokenHolding {
                mint: token.mint,
                owner: token.owner,
                program: account.owner,
                amount: token.amount,
                decimals,
            })
        });
        Holding { lamports: account.map_or(0, |account| account.lamports), token }
    }

    /// Runs a transaction without changing the ledger. Returns the new accounts with the result.
    pub fn execute(&self, transaction: &ParsedTransaction, now_ms: u64) -> Result<(Execution, Accounts)> {
        let metas = transaction.accounts(|table| self.lookup_tables.get(table).cloned())?;
        let instructions = transaction.instructions(&metas)?;
        let payer = transaction.fee_payer();
        let fee = transaction_fee(transaction.signatures.len(), &instructions);
        let snapshot = |accounts: &Accounts| -> BTreeMap<Address, Holding> {
            metas.iter().map(|meta| (meta.address, self.holding(accounts, &meta.address))).collect()
        };
        let before = snapshot(&self.accounts);
        let mut execution = Execution {
            accounts: metas.clone(),
            instructions: instructions.clone(),
            logs: Vec::new(),
            units: 0,
            fee,
            error: None,
            before: before.clone(),
            after: before.clone(),
        };
        let mut paid = self.accounts.clone();
        match paid.get_mut(&payer) {
            None => execution.error = Some(TransactionError::AccountNotFound),
            Some(account) if account.lamports < fee => {
                execution.error = Some(TransactionError::InsufficientFundsForFee)
            }
            Some(account) => account.lamports -= fee,
        }
        if execution.error.is_some() {
            return Ok((execution, self.accounts.clone()));
        }
        let mut accounts = paid.clone();
        let mut machine = Machine {
            accounts: &mut accounts,
            logs: Vec::new(),
            units: 0,
            now: now_ms / 1000,
            slot: self.slot,
            version: self.version,
        };
        for (index, instruction) in instructions.iter().enumerate() {
            if let Err(error) = machine.run(instruction) {
                execution.error = Some(TransactionError::Instruction(index, error));
                break;
            }
        }
        execution.logs = std::mem::take(&mut machine.logs);
        execution.units = machine.units;
        accounts.retain(|_, account| account.lamports > 0);
        if execution.error.is_none() {
            execution.error = metas.iter().enumerate().find_map(|(index, meta)| {
                let old = self.accounts.get(&meta.address);
                accounts
                    .get(&meta.address)
                    .is_some_and(|new| meta.writable && breaks_rent(old, new))
                    .then_some(TransactionError::InsufficientFundsForRent(index))
            });
        }
        // A failed transaction still pays its fee.
        let result = if execution.error.is_some() { paid } else { accounts };
        execution.after = snapshot(&result);
        Ok((execution, result))
    }

    /// Lands a transaction in the open slot, also when it fails. `forced` makes a good one fail.
    pub fn land(
        &mut self,
        transaction: &ParsedTransaction,
        now_ms: u64,
        forced: Option<TransactionError>,
    ) -> Result<&Landed> {
        let (mut execution, mut accounts) = self.execute(transaction, now_ms)?;
        if let (Some(error), None) = (forced, &execution.error) {
            accounts = self.accounts.clone();
            if let Some(payer) = accounts.get_mut(&transaction.fee_payer()) {
                payer.lamports = payer.lamports.saturating_sub(execution.fee);
            }
            execution.error = Some(error);
            execution.after =
                execution.accounts.iter().map(|m| (m.address, self.holding(&accounts, &m.address))).collect();
        }
        self.accounts = accounts;
        let landed = Landed { transaction: transaction.clone(), execution, slot: self.slot, block_time: now_ms / 1000 };
        self.slot += 1;
        Ok(self.transactions.entry(transaction.id()).or_insert(landed))
    }
}

fn breaks_rent(old: Option<&Account>, new: &Account) -> bool {
    if new.executable || new.lamports >= rent(new.data.len()) {
        return false;
    }
    // An account that was already below the minimum may stay there, but may not get more.
    !old.is_some_and(|old| old.lamports < rent(old.data.len()) && old.lamports >= new.lamports)
}

/// Signatures plus the priority fee of the compute budget instructions.
pub fn transaction_fee(signatures: usize, instructions: &[Instruction]) -> u64 {
    let mut limit = None;
    let mut price = 0u64;
    let mut others = 0u64;
    for instruction in instructions {
        if instruction.program_id != COMPUTE_BUDGET_PROGRAM_ID {
            others += 1;
            continue;
        }
        let number = |len: usize| {
            instruction
                .data
                .get(1..=len)
                .map(|bytes| bytes.iter().rev().fold(0u64, |sum, byte| sum << 8 | u64::from(*byte)))
        };
        match instruction.data.first() {
            Some(2) => limit = number(4),
            Some(3) => price = number(8).unwrap_or(0),
            _ => {}
        }
    }
    let limit = limit.unwrap_or(others * DEFAULT_UNITS_PER_INSTRUCTION);
    let priority = (u128::from(price) * u128::from(limit)).div_ceil(1_000_000);
    LAMPORTS_PER_SIGNATURE * signatures as u64 + u64::try_from(priority).unwrap_or(u64::MAX)
}
