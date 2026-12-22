//! Swaps whose transaction the bot puts together: the instructions that Jupiter gives for them, and
//! a small chain that runs them.

use std::collections::HashMap;

use base64::Engine;
use serde_json::{json, Value};
use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::transaction::Transaction;
use timba_protocol::{AccountMeta, Address, Instruction};
use timba_runtime::solana::instructions::{
    close_token_account, set_compute_unit_limit, set_compute_unit_price, sync_native,
};
use timba_runtime::solana::message::MessageV0;
use timba_runtime::solana::rpc::AccountInfo;
use timba_runtime::solana::token::TokenAccount;

use super::{account_of, open, Jupiter, POOL_ACCOUNT, RENT, WAY_MINT};
use crate::tokens::registry::JUPITER_PROGRAM;
use crate::wallet::testing::{token_data, FakeChain};
use crate::wallet::{network_fee, route as route_v2};

/// The compute units of every such swap.
const UNITS: u64 = 200_000;
/// A wallet with less SOL cannot stay.
pub const LEAST_WALLET: u64 = 890_880;

fn written(instruction: &Instruction) -> Value {
    let meta = |meta: &AccountMeta| json!({ "pubkey": meta.address.to_base58(), "isSigner": meta.signer, "isWritable": meta.writable });
    let data = base64::engine::general_purpose::STANDARD.encode(&instruction.data);
    let accounts: Vec<Value> = instruction.accounts.iter().map(meta).collect();
    json!({ "programId": instruction.program_id.to_base58(), "accounts": accounts, "data": data })
}

impl Jupiter {
    /// The instructions of a swap to SOL. The taker pays for all accounts.
    pub(super) fn build(&mut self, taker: &Address, input: &Address, amount: u64, markets: u8) -> Value {
        let (sol, wrapped) = (WRAPPED_SOL_MINT, account_of(taker, &WRAPPED_SOL_MINT));
        self.price(amount);
        let mut swap = route_v2(taker, (*input, sol), amount, self.least_out);
        if self.opens > 0 {
            swap.accounts.push(AccountMeta::writable(POOL_ACCOUNT));
        }
        swap.accounts.extend((0..markets).map(|index| AccountMeta::readonly(Address([100 + index; 32]))));
        let mints = [sol].into_iter().chain(self.has_way.then_some(WAY_MINT));
        let setup: Vec<Value> = mints.map(|mint| written(&open(taker, taker, &mint))).collect();
        let mut build = json!({
            "inputMint": input.to_base58(), "outputMint": sol.to_base58(), "swapMode": "ExactIn",
            "inAmount": amount.to_string(), "outAmount": self.amount_out, "otherAmountThreshold": self.least_out,
            "priceImpactPct": "0.001",
            "computeBudgetInstructions": [written(&set_compute_unit_price(1_000)), written(&set_compute_unit_limit(77))],
            "setupInstructions": setup,
            "swapInstruction": written(&swap),
            "cleanupInstruction": written(&close_token_account(&TOKEN_PROGRAM_ID, &wrapped, taker, taker)),
            "otherInstructions": [written(&sync_native(&wrapped))],
        });
        self.change(&mut build);
        build
    }

    /// What a simulation of a swap that the bot put together says. `None` for other transactions.
    pub(super) fn simulate_built(&self, chain: &FakeChain, params: &Value) -> Option<Value> {
        let transaction = Transaction::from_base64(params[0].as_str()?).ok()?;
        let message = MessageV0::decode(&transaction.message_bytes).ok()?;
        let instructions = message.instructions(&[]).ok()?;
        let is_built = instructions.len() > 2 && instructions.iter().any(|it| it.program_id == JUPITER_PROGRAM);
        if !is_built {
            return None;
        }
        let mut run = Run { chain, accounts: HashMap::new() };
        let fee = network_fee(transaction.signatures.len(), &instructions);
        let gives = self.gives.unwrap_or(self.amount_out);
        let failure = run.take(&message.static_keys[0], fee).and_then(|()| run.all(&instructions, gives, self));
        let addresses = params[1]["accounts"]["addresses"].as_array()?;
        let accounts = addresses.iter().map(|address| run.read(&Address::parse(address.as_str().unwrap()).unwrap()));
        let accounts: Vec<Value> = accounts.collect();
        let value = json!({ "err": failure.err(), "logs": [], "unitsConsumed": UNITS, "accounts": accounts });
        Some(json!({ "context": { "slot": 1 }, "value": value }))
    }
}

/// The accounts that a transaction uses, as it leaves them.
struct Run<'a> {
    chain: &'a FakeChain,
    accounts: HashMap<Address, Option<AccountInfo>>,
}

impl Run<'_> {
    fn at(&mut self, address: &Address) -> &mut Option<AccountInfo> {
        self.accounts.entry(*address).or_insert_with(|| self.chain.account_info(address))
    }

    fn read(&mut self, address: &Address) -> Value {
        let Some(account) = self.at(address) else { return Value::Null };
        let data = base64::engine::general_purpose::STANDARD.encode(&account.data);
        json!({ "owner": account.owner.to_base58(), "lamports": account.lamports, "data": [data, "base64"] })
    }

    fn take(&mut self, from: &Address, lamports: u64) -> Result<(), Value> {
        let wallet = self.at(from).as_mut();
        let left = wallet.as_ref().and_then(|wallet| wallet.lamports.checked_sub(lamports));
        let (Some(wallet), Some(left)) = (wallet, left) else {
            return Err(json!({ "InstructionError": [0, { "Custom": 1 }] }));
        };
        wallet.lamports = left;
        Ok(())
    }

    fn give(&mut self, to: &Address, lamports: u64) {
        let empty = AccountInfo { lamports: 0, owner: SYSTEM_PROGRAM_ID, data: Vec::new(), executable: false };
        self.at(to).get_or_insert(empty).lamports += lamports;
    }

    /// Changes the amount of a token account by so much.
    fn trade(&mut self, address: &Address, change: i128) -> Result<(), Value> {
        let token = self.at(address).as_ref().and_then(|account| TokenAccount::decode(account).ok());
        let token = token.ok_or(json!({ "InstructionError": [1, "InvalidAccountData"] }))?;
        let amount = u64::try_from(i128::from(token.amount) + change);
        let amount = amount.map_err(|_| json!({ "InstructionError": [1, { "Custom": 1 }] }))?;
        let account = self.at(address).as_mut().unwrap();
        account.data = token_data(&token.mint, &token.owner, amount, token.rent_reserve);
        if token.rent_reserve.is_some() {
            account.lamports = RENT + amount;
        }
        Ok(())
    }

    fn all(&mut self, instructions: &[Instruction], gives: u64, jupiter: &Jupiter) -> Result<(), Value> {
        for instruction in instructions {
            let place = |index: usize| instruction.accounts[index].address;
            let number = || u64::from_le_bytes(instruction.data[instruction.data.len() - 8..].try_into().unwrap());
            match instruction.program_id {
                SYSTEM_PROGRAM_ID => {
                    self.take(&place(0), number())?;
                    self.give(&place(1), number());
                }
                ASSOCIATED_TOKEN_PROGRAM_ID => {
                    let is_there = |account: &AccountInfo| account.owner == TOKEN_PROGRAM_ID;
                    if self.at(&place(1)).as_ref().is_some_and(is_there) {
                        continue;
                    }
                    self.take(&place(0), RENT)?;
                    let rent = (place(3) == WRAPPED_SOL_MINT).then_some(RENT);
                    let data = token_data(&place(3), &place(2), 0, rent);
                    let account = AccountInfo { lamports: RENT, owner: TOKEN_PROGRAM_ID, data, executable: false };
                    *self.at(&place(1)) = Some(account);
                }
                JUPITER_PROGRAM => {
                    let amount = u64::from_le_bytes(instruction.data[8..16].try_into().unwrap());
                    self.trade(&place(1), -i128::from(amount))?;
                    self.trade(&place(2), gives.into())?;
                    if jupiter.leaves > 0 {
                        self.trade(&account_of(&place(0), &WAY_MINT), jupiter.leaves.into())?;
                    }
                    let lamports = jupiter.opens;
                    self.take(&place(0), lamports)?;
                    let data = Vec::new();
                    let account = AccountInfo { lamports, owner: TOKEN_PROGRAM_ID, data, executable: false };
                    self.accounts.insert(POOL_ACCOUNT, Some(account));
                }
                TOKEN_PROGRAM_ID if instruction.data == [9] => {
                    let account =
                        self.at(&place(0)).take().ok_or(json!({ "InstructionError": [2, "InvalidAccountData"] }))?;
                    let token = TokenAccount::decode(&account).unwrap();
                    if token.amount > 0 && token.rent_reserve.is_none() {
                        // It still holds tokens.
                        return Err(json!({ "InstructionError": [2, { "Custom": 11 }] }));
                    }
                    self.give(&place(1), account.lamports);
                }
                _ => {}
            }
        }
        let is_poor =
            |account: &AccountInfo| account.owner == SYSTEM_PROGRAM_ID && (1..LEAST_WALLET).contains(&account.lamports);
        if self.accounts.values().flatten().any(is_poor) {
            return Err(json!({ "InsufficientFundsForRent": { "account_index": 0 } }));
        }
        Ok(())
    }
}
