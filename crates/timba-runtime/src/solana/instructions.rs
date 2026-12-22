//! Instructions of the compute budget, system and token programs. `timba-protocol` has the
//! ones that game plans also use.

/// Creates an associated token account, or does nothing when it exists.
pub use timba_protocol::plans::create_associated_token_account_idempotent_instruction as create_token_account;
/// Makes the token amount of a wrapped SOL account equal to its lamports.
pub use timba_protocol::plans::create_sync_native_instruction as sync_native;
pub use timba_protocol::plans::transfer_sol_instruction as transfer_sol;

use timba_protocol::address::COMPUTE_BUDGET_PROGRAM_ID;
use timba_protocol::{AccountMeta, Address, Instruction};

const SET_COMPUTE_UNIT_LIMIT: u8 = 2;
const SET_COMPUTE_UNIT_PRICE: u8 = 3;
const CLOSE_ACCOUNT: u8 = 9;
const TRANSFER_CHECKED: u8 = 12;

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

#[cfg(test)]
pub(super) mod fixtures {
    //! Instructions as the fixtures in `fixtures/solana` write them.

    use serde_json::{json, Value};

    use super::*;

    pub fn address(value: &Value) -> Address {
        Address::parse(value.as_str().unwrap()).unwrap()
    }

    pub fn from_hex(value: &Value) -> Vec<u8> {
        let text = value.as_str().unwrap();
        (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
    }

    pub fn describe(instruction: &Instruction) -> Value {
        let flags = |meta: &AccountMeta| {
            format!("{}{}", if meta.signer { "s" } else { "" }, if meta.writable { "w" } else { "" })
        };
        let accounts: Vec<Value> =
            instruction.accounts.iter().map(|meta| json!([meta.address.to_base58(), flags(meta)])).collect();
        let data: String = instruction.data.iter().map(|byte| format!("{byte:02x}")).collect();
        json!([instruction.program_id.to_base58(), accounts, data])
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::token::TokenProgram;
    use super::fixtures::{address, describe};
    use super::*;

    #[test]
    fn instructions_are_the_ones_of_the_typescript_libraries() {
        let file: Value = serde_json::from_str(include_str!("../../fixtures/solana/instructions.json")).unwrap();
        let cases = file["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 3);
        for case in cases {
            let key = |name: &str| address(&case[name]);
            let number = |name: &str| case[name].as_str().unwrap().parse::<u64>().unwrap();
            let program = key("program");
            let decimals = u8::try_from(case["decimals"].as_u64().unwrap()).unwrap();
            let transfer = TokenTransfer {
                token_program: program,
                mint: key("mint"),
                decimals,
                source: key("account"),
                authority: key("owner"),
                destination: key("destination"),
                amount: number("amount"),
            };
            let associated = TokenProgram::of(&program).unwrap().account_of(&key("owner"), &key("mint"));
            assert_eq!(associated, key("associated"));
            for (name, instruction) in [
                ("setLimit", set_compute_unit_limit(u32::try_from(case["units"].as_u64().unwrap()).unwrap())),
                ("setPrice", set_compute_unit_price(number("price"))),
                ("transferSol", transfer_sol(&key("owner"), &key("destination"), number("lamports"))),
                ("create", create_token_account(&key("payer"), &associated, &key("owner"), &key("mint"), &program)),
                ("transfer", transfer.instruction()),
                ("close", close_token_account(&program, &key("account"), &key("destination"), &key("owner"))),
            ] {
                assert_eq!(describe(&instruction), case[name], "{name}");
            }
        }
    }

    #[test]
    fn finds_the_compute_unit_limit() {
        assert!(sets_compute_unit_limit(&set_compute_unit_limit(5)));
        assert!(!sets_compute_unit_limit(&set_compute_unit_price(5)));
        let other = Instruction { program_id: Address([1; 32]), ..set_compute_unit_limit(5) };
        assert!(!sets_compute_unit_limit(&other));
        assert!(!sets_compute_unit_limit(&Instruction { data: Vec::new(), ..set_compute_unit_limit(5) }));
    }
}
