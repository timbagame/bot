//! The system, token, associated token, memo and compute budget programs, and a fake exchange.

use std::collections::BTreeMap;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use timba_protocol::address::{
    find_associated_token_address, ASSOCIATED_TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT,
};
use timba_protocol::contracts::PROGRAM_ID;
use timba_protocol::{codec::Reader, Address, ContractVersion, Instruction};

use super::timba;
use super::token::{
    add_withheld_fee, decode_mint, decode_token_account, encode_token_account, is_token_program, set_token_amount,
    Mint, TokenAccount, TOKEN_2022_PROGRAM_ID, TOKEN_ACCOUNT_LEN,
};

pub const MEMO_PROGRAM_ID: Address = Address::from_static("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/// The real address of the Jupiter aggregator. The code behind it is a fake with endless liquidity.
pub const EXCHANGE_PROGRAM_ID: Address = Address::from_static("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
/// The number of its instruction `route_v2`.
pub const EXCHANGE_SWAP: [u8; 8] = [0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14];
pub const LAMPORTS_PER_BYTE: u64 = 6960;
/// `TransferHookError::IncorrectAccount` of the transfer hook interface.
const TRANSFER_HOOK_ACCOUNT_MISSING: u32 = 2_110_272_652;

pub fn rent(len: usize) -> u64 {
    (len as u64 + 128) * LAMPORTS_PER_BYTE
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub lamports: u64,
    pub owner: Address,
    pub data: Vec<u8>,
    pub executable: bool,
}

impl Account {
    pub fn wallet(lamports: u64) -> Self {
        Self { lamports, owner: SYSTEM_PROGRAM_ID, data: Vec::new(), executable: false }
    }
}

pub type Accounts = BTreeMap<Address, Account>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProgramError {
    Custom(u32),
    /// The name in the JSON form of the runtime error, such as `InvalidAccountData`.
    Named(&'static str),
}

impl ProgramError {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Custom(code) => json!({ "Custom": code }),
            Self::Named(name) => json!(name),
        }
    }

    fn log_text(&self) -> String {
        match self {
            Self::Custom(code) => format!("custom program error: {code:#x}"),
            Self::Named("InvalidAccountData") => "invalid account data for instruction".into(),
            Self::Named("MissingRequiredSignature") => "missing required signature for instruction".into(),
            Self::Named("InvalidInstructionData") => "invalid instruction data".into(),
            Self::Named("IllegalOwner") => "Provided owner is not allowed".into(),
            Self::Named(name) => (*name).into(),
        }
    }
}

type Outcome = Result<(), ProgramError>;

/// Runs the instructions of one transaction on a copy of the accounts.
pub struct Machine<'a> {
    pub accounts: &'a mut Accounts,
    pub logs: Vec<String>,
    pub units: u64,
    pub now: u64,
    pub slot: u64,
    pub version: ContractVersion,
}

impl Machine<'_> {
    pub fn log(&mut self, text: impl AsRef<str>) {
        self.logs.push(format!("Program log: {}", text.as_ref()));
    }

    pub fn emit(&mut self, event: &[u8]) {
        self.logs.push(format!("Program data: {}", STANDARD.encode(event)));
    }

    pub fn run(&mut self, instruction: &Instruction) -> Outcome {
        let program = instruction.program_id;
        self.logs.push(format!("Program {program} invoke [1]"));
        let (units, result) = match program {
            SYSTEM_PROGRAM_ID => (150, self.system(instruction)),
            COMPUTE_BUDGET_PROGRAM_ID => (150, Ok(())),
            MEMO_PROGRAM_ID => (5_000, self.memo(instruction)),
            TOKEN_PROGRAM_ID | TOKEN_2022_PROGRAM_ID => (6_200, self.token(instruction)),
            ASSOCIATED_TOKEN_PROGRAM_ID => (22_000, self.associated_token(instruction)),
            PROGRAM_ID => (45_000, timba::run(self, instruction)),
            EXCHANGE_PROGRAM_ID => (95_000, self.exchange(instruction)),
            _ => (0, Err(ProgramError::Named("UnsupportedProgramId"))),
        };
        self.units += units;
        if program != SYSTEM_PROGRAM_ID && program != COMPUTE_BUDGET_PROGRAM_ID {
            self.logs.push(format!("Program {program} consumed {units} of 200000 compute units"));
        }
        self.logs.push(match &result {
            Ok(()) => format!("Program {program} success"),
            Err(error) => format!("Program {program} failed: {}", error.log_text()),
        });
        result
    }

    pub fn move_lamports(&mut self, from: &Address, to: &Address, lamports: u64) -> Outcome {
        let available = self.accounts.get(from).map_or(0, |account| account.lamports);
        let Some(rest) = available.checked_sub(lamports) else {
            self.logs.push(format!("Transfer: insufficient lamports {available}, need {lamports}"));
            return Err(ProgramError::Custom(1));
        };
        if let Some(account) = self.accounts.get_mut(from) {
            account.lamports = rest;
        }
        let target = self.accounts.entry(*to).or_insert_with(|| Account::wallet(0));
        target.lamports = target.lamports.saturating_add(lamports);
        Ok(())
    }

    /// Takes the rent of a new account from the payer and stores the account.
    pub fn create_account(&mut self, payer: &Address, address: &Address, owner: Address, data: Vec<u8>) -> Outcome {
        if self.accounts.get(address).is_some_and(|account| account.owner != SYSTEM_PROGRAM_ID) {
            self.logs.push(format!("Allocate: account Address {{ address: {address}, base: None }} already in use"));
            return Err(ProgramError::Custom(0));
        }
        let missing = rent(data.len()).saturating_sub(self.accounts.get(address).map_or(0, |a| a.lamports));
        self.move_lamports(payer, address, missing)?;
        if let Some(account) = self.accounts.get_mut(address) {
            account.owner = owner;
            account.data = data;
        }
        Ok(())
    }

    pub fn close_account(&mut self, address: &Address, destination: &Address) -> Outcome {
        let lamports = self.accounts.get(address).map_or(0, |account| account.lamports);
        self.move_lamports(address, destination, lamports)?;
        self.accounts.remove(address);
        Ok(())
    }

    fn system(&mut self, instruction: &Instruction) -> Outcome {
        const INVALID: ProgramError = ProgramError::Named("InvalidInstructionData");
        let mut data = Reader::new(&instruction.data);
        let kind = data.u32().map_err(|_| INVALID)?;
        let from = account(instruction, 0)?;
        if !from.signer {
            return Err(ProgramError::Named("MissingRequiredSignature"));
        }
        match kind {
            0 => {
                let to = account(instruction, 1)?;
                let lamports = data.u64().map_err(|_| INVALID)?;
                let space = data.u64().map_err(|_| INVALID)?;
                let owner = data.address().map_err(|_| INVALID)?;
                let space = usize::try_from(space).map_err(|_| INVALID)?;
                self.create_account(&from.address, &to.address, owner, vec![0; space])?;
                let extra = lamports.saturating_sub(rent(space));
                self.move_lamports(&from.address, &to.address, extra)
            }
            2 => {
                let to = account(instruction, 1)?;
                let lamports = data.u64().map_err(|_| INVALID)?;
                if self.accounts.get(&from.address).is_some_and(|account| !account.data.is_empty()) {
                    self.logs.push("Transfer: `from` must not carry data".into());
                    return Err(ProgramError::Named("InvalidArgument"));
                }
                self.move_lamports(&from.address, &to.address, lamports)
            }
            _ => Err(INVALID),
        }
    }

    fn memo(&mut self, instruction: &Instruction) -> Outcome {
        let text =
            String::from_utf8(instruction.data.clone()).map_err(|_| ProgramError::Named("InvalidInstructionData"))?;
        self.log(format!("Memo (len {}): {text:?}", text.len()));
        Ok(())
    }

    pub fn mint(&self, address: &Address) -> Result<Mint, ProgramError> {
        self.accounts
            .get(address)
            .filter(|account| is_token_program(&account.owner))
            .and_then(|account| decode_mint(&account.data))
            .ok_or(ProgramError::Named("InvalidAccountData"))
    }

    pub fn token_account(&self, address: &Address) -> Option<TokenAccount> {
        let account = self.accounts.get(address).filter(|account| is_token_program(&account.owner))?;
        decode_token_account(&account.data)
    }

    fn set_amount(&mut self, address: &Address, amount: u64) {
        if let Some(account) = self.accounts.get_mut(address) {
            set_token_amount(&mut account.data, amount);
        }
    }

    pub fn transfer_tokens(&mut self, from: &Address, to: &Address, amount: u64) -> Outcome {
        const INVALID: ProgramError = ProgramError::Named("InvalidAccountData");
        let source = self.token_account(from).ok_or(INVALID)?;
        let target = self.token_account(to).ok_or(INVALID)?;
        if source.mint != target.mint {
            self.log("Error: Account not associated with this Mint");
            return Err(ProgramError::Custom(3));
        }
        let mint = self.mint(&source.mint)?;
        if mint.non_transferable {
            self.log("Transfer is disabled for this mint");
            return Err(ProgramError::Custom(37));
        }
        if mint.has_transfer_hook {
            // The token program calls the hook, and nobody passes the accounts of the hook.
            self.log("Error: Incorrect account provided");
            return Err(ProgramError::Custom(TRANSFER_HOOK_ACCOUNT_MISSING));
        }
        let Some(rest) = source.amount.checked_sub(amount) else {
            self.log("Error: insufficient funds");
            return Err(ProgramError::Custom(1));
        };
        if from == to {
            return Ok(());
        }
        let fee = u64::try_from((u128::from(amount) * u128::from(mint.transfer_fee_bps)).div_ceil(10_000))
            .unwrap_or(u64::MAX);
        self.set_amount(from, rest);
        self.set_amount(to, target.amount.saturating_add(amount - fee));
        if fee > 0 {
            if let Some(account) = self.accounts.get_mut(to) {
                add_withheld_fee(&mut account.data, fee);
            }
        }
        if source.native_reserve.is_some() {
            self.move_lamports(from, to, amount)?;
        }
        Ok(())
    }

    fn token(&mut self, instruction: &Instruction) -> Outcome {
        const INVALID: ProgramError = ProgramError::Named("InvalidInstructionData");
        let mut data = Reader::new(&instruction.data);
        let first = account(instruction, 0)?.address;
        match data.u8().map_err(|_| INVALID)? {
            3 => {
                self.log("Instruction: Transfer");
                let (to, authority) = (account(instruction, 1)?.address, account(instruction, 2)?);
                self.check_token_authority(&first, authority)?;
                self.transfer_tokens(&first, &to, data.u64().map_err(|_| INVALID)?)
            }
            9 => {
                self.log("Instruction: CloseAccount");
                let (destination, authority) = (account(instruction, 1)?.address, account(instruction, 2)?);
                self.check_token_authority(&first, authority)?;
                let token = self.token_account(&first).ok_or(ProgramError::Named("InvalidAccountData"))?;
                if token.native_reserve.is_none() && token.amount > 0 {
                    self.log("Error: Non-native account can only be closed if its balance is zero");
                    return Err(ProgramError::Custom(11));
                }
                self.close_account(&first, &destination)
            }
            12 => {
                self.log("Instruction: TransferChecked");
                let mint = account(instruction, 1)?.address;
                let (to, authority) = (account(instruction, 2)?.address, account(instruction, 3)?);
                self.check_token_authority(&first, authority)?;
                let amount = data.u64().map_err(|_| INVALID)?;
                let source = self.token_account(&first).ok_or(ProgramError::Named("InvalidAccountData"))?;
                if source.mint != mint {
                    self.log("Error: Account not associated with this Mint");
                    return Err(ProgramError::Custom(3));
                }
                if self.mint(&mint)?.decimals != data.u8().map_err(|_| INVALID)? {
                    self.log("Error: The provided decimals value different from the Mint decimals");
                    return Err(ProgramError::Custom(18));
                }
                self.transfer_tokens(&first, &to, amount)
            }
            17 => {
                self.log("Instruction: SyncNative");
                let token = self.token_account(&first).ok_or(ProgramError::Named("InvalidAccountData"))?;
                let Some(reserve) = token.native_reserve else {
                    self.log("Error: Instruction does not support non-native tokens");
                    return Err(ProgramError::Custom(19));
                };
                let lamports = self.accounts.get(&first).map_or(0, |account| account.lamports);
                self.set_amount(&first, lamports.saturating_sub(reserve));
                Ok(())
            }
            _ => Err(INVALID),
        }
    }

    fn check_token_authority(&mut self, token: &Address, authority: timba_protocol::AccountMeta) -> Outcome {
        if !authority.signer {
            return Err(ProgramError::Named("MissingRequiredSignature"));
        }
        if self.token_account(token).ok_or(ProgramError::Named("InvalidAccountData"))?.owner != authority.address {
            self.log("Error: owner does not match");
            return Err(ProgramError::Custom(4));
        }
        Ok(())
    }

    fn associated_token(&mut self, instruction: &Instruction) -> Outcome {
        let idempotent = instruction.data.first() == Some(&1);
        self.log(if idempotent { "CreateIdempotent" } else { "Create" });
        let payer = account(instruction, 0)?;
        let (address, owner) = (account(instruction, 1)?.address, account(instruction, 2)?.address);
        let (mint, program) = (account(instruction, 3)?.address, account(instruction, 5)?.address);
        if find_associated_token_address(&owner, &mint, &program) != address {
            self.log("Error: Associated address does not match seed derivation");
            return Err(ProgramError::Named("InvalidSeeds"));
        }
        if self.accounts.get(&mint).map(|account| account.owner) != Some(program) {
            return Err(ProgramError::Named("IllegalOwner"));
        }
        if !payer.signer {
            return Err(ProgramError::Named("MissingRequiredSignature"));
        }
        if let Some(existing) = self.token_account(&address) {
            if idempotent && existing.owner == owner {
                return Ok(());
            }
            return Err(ProgramError::Named("IllegalOwner"));
        }
        let data = new_token_account(&mint, &owner, &self.mint(&mint)?, program == TOKEN_2022_PROGRAM_ID, 0);
        let before = self.accounts.get(&address).map_or(0, |account| account.lamports);
        self.create_account(&payer.address, &address, program, data)?;
        if mint == WRAPPED_SOL_MINT && before > rent(TOKEN_ACCOUNT_LEN) {
            self.set_amount(&address, before - rent(TOKEN_ACCOUNT_LEN));
        }
        Ok(())
    }

    /// Accounts: owner, input token account, output token account. Data: amount in, amount out.
    fn exchange(&mut self, instruction: &Instruction) -> Outcome {
        const INVALID: ProgramError = ProgramError::Named("InvalidInstructionData");
        const ACCOUNT: ProgramError = ProgramError::Named("InvalidAccountData");
        self.log("Instruction: Route");
        let mut data = Reader::new(&instruction.data);
        if data.array::<8>().map_err(|_| INVALID)? != EXCHANGE_SWAP {
            return Err(INVALID);
        }
        let (amount_in, amount_out) = (data.u64().map_err(|_| INVALID)?, data.u64().map_err(|_| INVALID)?);
        let owner = account(instruction, 0)?;
        let (input, output) = (account(instruction, 1)?.address, account(instruction, 2)?.address);
        self.check_token_authority(&input, owner)?;
        let source = self.token_account(&input).ok_or(ACCOUNT)?;
        let Some(rest) = source.amount.checked_sub(amount_in) else {
            self.log("Error: insufficient funds");
            return Err(ProgramError::Custom(1));
        };
        self.set_amount(&input, rest);
        if source.native_reserve.is_some() {
            if let Some(account) = self.accounts.get_mut(&input) {
                account.lamports = account.lamports.saturating_sub(amount_in);
            }
        }
        let target = self.token_account(&output).ok_or(ACCOUNT)?;
        self.set_amount(&output, target.amount.saturating_add(amount_out));
        if target.native_reserve.is_some() {
            if let Some(account) = self.accounts.get_mut(&output) {
                account.lamports = account.lamports.saturating_add(amount_out);
            }
        }
        Ok(())
    }
}

pub fn new_token_account(mint: &Address, owner: &Address, spec: &Mint, extended: bool, amount: u64) -> Vec<u8> {
    let native_reserve = (*mint == WRAPPED_SOL_MINT).then(|| rent(TOKEN_ACCOUNT_LEN));
    let account = TokenAccount { mint: *mint, owner: *owner, amount, native_reserve };
    encode_token_account(&account, extended, spec.transfer_fee_bps > 0)
}

pub fn account(instruction: &Instruction, index: usize) -> Result<timba_protocol::AccountMeta, ProgramError> {
    instruction.accounts.get(index).copied().ok_or(ProgramError::Named("NotEnoughAccountKeys"))
}
