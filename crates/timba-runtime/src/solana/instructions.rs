//! Instructions of the compute budget, system and token programs. `timba-protocol` has the
//! ones that game plans also use; the SPL ones here work for both token programs.

pub use timba_protocol::plans::transfer_sol_instruction;

use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use timba_protocol::{AccountMeta, Address, Instruction};

const SET_COMPUTE_UNIT_LIMIT: u8 = 2;
const SET_COMPUTE_UNIT_PRICE: u8 = 3;
const CREATE_IDEMPOTENT: u8 = 1;
const CLOSE_ACCOUNT: u8 = 9;
const TRANSFER_CHECKED: u8 = 12;
const SYNC_NATIVE: u8 = 17;

pub fn set_compute_unit_limit(units: u32) -> Instruction {
    let mut data = vec![SET_COMPUTE_UNIT_LIMIT];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: COMPUTE_BUDGET_PROGRAM_ID, accounts: Vec::new(), data }
}

pub fn set_compute_unit_price(micro_lamports: u64) -> Instruction {
    let mut data = vec![SET_COMPUTE_UNIT_PRICE];
    data.extend_from_slice(&micro_lamports.to_le_bytes());
    Instruction { program_id: COMPUTE_BUDGET_PROGRAM_ID, accounts: Vec::new(), data }
}

/// True for an instruction that sets the compute unit limit. A transaction may have one.
pub fn sets_compute_unit_limit(instruction: &Instruction) -> bool {
    instruction.program_id == COMPUTE_BUDGET_PROGRAM_ID && instruction.data.first() == Some(&SET_COMPUTE_UNIT_LIMIT)
}

/// Creates the associated token account of `owner`, or does nothing when it exists.
pub fn create_token_account(
    payer: &Address,
    account: &Address,
    owner: &Address,
    mint: &Address,
    token_program: &Address,
) -> Instruction {
    Instruction {
        program_id: ASSOCIATED_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::writable_signer(*payer),
            AccountMeta::writable(*account),
            AccountMeta::readonly(*owner),
            AccountMeta::readonly(*mint),
            AccountMeta::readonly(SYSTEM_PROGRAM_ID),
            AccountMeta::readonly(*token_program),
        ],
        data: vec![CREATE_IDEMPOTENT],
    }
}

pub struct TokenTransfer {
    pub token_program: Address,
    pub mint: Address,
    pub decimals: u8,
    /// Token account that pays, and the wallet that owns it.
    pub source: Address,
    pub authority: Address,
    pub destination: Address,
    pub amount: u64,
}

impl TokenTransfer {
    /// The program refuses it when the mint or its decimals are not the expected ones.
    pub fn instruction(&self) -> Instruction {
        let mut data = vec![TRANSFER_CHECKED];
        data.extend_from_slice(&self.amount.to_le_bytes());
        data.push(self.decimals);
        Instruction {
            program_id: self.token_program,
            accounts: vec![
                AccountMeta::writable(self.source),
                AccountMeta::readonly(self.mint),
                AccountMeta::writable(self.destination),
                AccountMeta::readonly_signer(self.authority),
            ],
            data,
        }
    }
}

/// Makes the token amount of a wrapped SOL account equal to its lamports.
pub fn sync_native(token_program: &Address, account: &Address) -> Instruction {
    Instruction { program_id: *token_program, accounts: vec![AccountMeta::writable(*account)], data: vec![SYNC_NATIVE] }
}

/// Closes a token account and sends its lamports to `destination`.
pub fn close_token_account(
    token_program: &Address,
    account: &Address,
    destination: &Address,
    owner: &Address,
) -> Instruction {
    Instruction {
        program_id: *token_program,
        accounts: vec![
            AccountMeta::writable(*account),
            AccountMeta::writable(*destination),
            AccountMeta::readonly_signer(*owner),
        ],
        data: vec![CLOSE_ACCOUNT],
    }
}
