//! Version 0 messages with address lookup tables, compiled the way `@solana/web3.js`
//! compiles them, so that every program builds the same bytes from the same instructions.
//!
//! [`timba_protocol::transaction::Transaction`] carries the signatures of a message of any
//! version. Bytes that another service built (Jupiter) are signed as they arrived.

use timba_protocol::codec::{DecodeError, Reader};
use timba_protocol::transaction::{encode_short_u16, CompiledInstruction, MessageHeader, Transaction};
use timba_protocol::{AccountMeta, Address, Instruction};

use super::keypair::Keypair;
use super::lookup_table::LookupTable;

/// The largest transaction that fits in one network packet.
pub const MAX_TRANSACTION_BYTES: usize = 1232;
/// The most accounts that one transaction can use, with the ones from lookup tables.
const MAX_TRANSACTION_ACCOUNTS: usize = 64;
/// Instructions name an account with one byte.
const MAX_ACCOUNTS: usize = 256;
const VERSION_0: u8 = 0x80;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum MessageError {
    #[error("Invalid message: {0}")]
    Decode(#[from] DecodeError),
    #[error("Only version 0 messages are supported here")]
    UnsupportedVersion,
    #[error("The message has more than {MAX_ACCOUNTS} accounts")]
    TooManyAccounts,
    #[error("The message uses lookup table {0}, which was not given or is too short")]
    MissingLookupTable(Address),
    #[error("{0} is not a signer of this transaction")]
    CannotSign(Address),
    #[error("The transaction has {0} bytes, and the network accepts {MAX_TRANSACTION_BYTES}")]
    TooLarge(usize),
}

/// The accounts a message reads from one lookup table, as positions in that table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableLookup {
    pub table: Address,
    pub writable: Vec<u8>,
    pub readonly: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageV0 {
    pub header: MessageHeader,
    /// The accounts written in the message itself: the fee payer first, then the other
    /// signers. Lookup tables add the rest.
    pub static_keys: Vec<Address>,
    pub recent_blockhash: Address,
    pub instructions: Vec<CompiledInstruction>,
    pub lookups: Vec<TableLookup>,
}

#[derive(Clone, Copy)]
struct Key {
    address: Address,
    signer: bool,
    writable: bool,
    invoked: bool,
}

/// Adds a use of an account. Keys keep the order in which they first appear.
fn note(keys: &mut Vec<Key>, meta: AccountMeta, invoked: bool) {
    match keys.iter_mut().find(|key| key.address == meta.address) {
        Some(key) => {
            key.signer |= meta.signer;
            key.writable |= meta.writable;
            key.invoked |= invoked;
        }
        None => keys.push(Key { address: meta.address, signer: meta.signer, writable: meta.writable, invoked }),
    }
}

/// Moves the accounts that a table holds out of `keys`. Signers and programs must stay in
/// the message, because the network reads them before it loads a table.
fn drain(keys: &mut Vec<Key>, table: &LookupTable, writable: bool, found: &mut Vec<Address>) -> Vec<u8> {
    let mut positions = Vec::new();
    keys.retain(|key| {
        if key.signer || key.invoked || key.writable != writable {
            return true;
        }
        let position = table.addresses.iter().position(|address| *address == key.address);
        match position.and_then(|position| u8::try_from(position).ok()) {
            Some(position) => {
                positions.push(position);
                found.push(key.address);
                false
            }
            None => true,
        }
    });
    positions
}

fn count(keys: &[Key], matches: impl Fn(&&Key) -> bool) -> Result<u8, MessageError> {
    u8::try_from(keys.iter().filter(matches).count()).map_err(|_| MessageError::TooManyAccounts)
}

/// Fails for the first account after the 256th. Instructions use every account but the fee
/// payer, which is the first one, so no message with too many accounts gets through.
fn index_of(accounts: &[Address], address: &Address) -> Result<u8, MessageError> {
    let position = accounts.iter().position(|account| account == address);
    position.and_then(|position| u8::try_from(position).ok()).ok_or(MessageError::TooManyAccounts)
}

fn short_u16(reader: &mut Reader) -> Result<usize, DecodeError> {
    let mut value = 0usize;
    for shift in [0, 7, 14] {
        let byte = reader.u8()?;
        value |= usize::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return if value > usize::from(u16::MAX) {
                Err(DecodeError::new("a length is too large"))
            } else {
                Ok(value)
            };
        }
    }
    Err(DecodeError::new("a length has too many bytes"))
}

fn short_bytes(reader: &mut Reader) -> Result<Vec<u8>, DecodeError> {
    let length = short_u16(reader)?;
    Ok(reader.bytes(length)?.to_vec())
}

impl MessageV0 {
    /// Whether the network takes a transaction with this message.
    pub fn fits(&self) -> bool {
        let from_tables = self.lookups.iter().map(|lookup| lookup.writable.len() + lookup.readonly.len());
        let accounts = self.static_keys.len() + from_tables.sum::<usize>();
        let size = self.clone().into_transaction().encode().len();
        accounts <= MAX_TRANSACTION_ACCOUNTS && size <= MAX_TRANSACTION_BYTES
    }

    /// Accounts that `tables` hold are read from there, the first table first.
    pub fn compile(
        fee_payer: &Address,
        recent_blockhash: &Address,
        instructions: &[Instruction],
        tables: &[LookupTable],
    ) -> Result<Self, MessageError> {
        let mut keys = Vec::new();
        note(&mut keys, AccountMeta::writable_signer(*fee_payer), false);
        for instruction in instructions {
            note(&mut keys, AccountMeta::readonly(instruction.program_id), true);
            for meta in &instruction.accounts {
                note(&mut keys, *meta, false);
            }
        }

        let (mut lookups, mut loaded_writable, mut loaded_readonly) = (Vec::new(), Vec::new(), Vec::new());
        for table in tables {
            let writable = drain(&mut keys, table, true, &mut loaded_writable);
            let readonly = drain(&mut keys, table, false, &mut loaded_readonly);
            if !writable.is_empty() || !readonly.is_empty() {
                lookups.push(TableLookup { table: table.address, writable, readonly });
            }
        }

        // Stable, so accounts of one kind keep the order in which they first appear.
        keys.sort_by_key(|key| (!key.signer, !key.writable));
        let header = MessageHeader {
            num_required_signatures: count(&keys, |key| key.signer)?,
            num_readonly_signed_accounts: count(&keys, |key| key.signer && !key.writable)?,
            num_readonly_unsigned_accounts: count(&keys, |key| !key.signer && !key.writable)?,
        };
        let static_keys: Vec<Address> = keys.iter().map(|key| key.address).collect();
        let accounts: Vec<Address> =
            static_keys.iter().chain(&loaded_writable).chain(&loaded_readonly).copied().collect();
        let instructions = instructions
            .iter()
            .map(|instruction| {
                let metas = instruction.accounts.iter();
                Ok(CompiledInstruction {
                    program_id_index: index_of(&accounts, &instruction.program_id)?,
                    account_indices: metas
                        .map(|meta| index_of(&accounts, &meta.address))
                        .collect::<Result<_, MessageError>>()?,
                    data: instruction.data.clone(),
                })
            })
            .collect::<Result<_, MessageError>>()?;
        Ok(Self { header, static_keys, recent_blockhash: *recent_blockhash, instructions, lookups })
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = vec![
            VERSION_0,
            self.header.num_required_signatures,
            self.header.num_readonly_signed_accounts,
            self.header.num_readonly_unsigned_accounts,
        ];
        encode_short_u16(&mut out, self.static_keys.len());
        for key in &self.static_keys {
            out.extend_from_slice(&key.0);
        }
        out.extend_from_slice(&self.recent_blockhash.0);
        encode_short_u16(&mut out, self.instructions.len());
        for instruction in &self.instructions {
            out.push(instruction.program_id_index);
            for bytes in [&instruction.account_indices, &instruction.data] {
                encode_short_u16(&mut out, bytes.len());
                out.extend_from_slice(bytes);
            }
        }
        encode_short_u16(&mut out, self.lookups.len());
        for lookup in &self.lookups {
            out.extend_from_slice(&lookup.table.0);
            for positions in [&lookup.writable, &lookup.readonly] {
                encode_short_u16(&mut out, positions.len());
                out.extend_from_slice(positions);
            }
        }
        out
    }

    /// Refuses what the network refuses: a header or an instruction that names accounts
    /// the message does not have.
    pub fn decode(bytes: &[u8]) -> Result<Self, MessageError> {
        let mut reader = Reader::new(bytes);
        if reader.u8()? != VERSION_0 {
            return Err(MessageError::UnsupportedVersion);
        }
        let header = MessageHeader {
            num_required_signatures: reader.u8()?,
            num_readonly_signed_accounts: reader.u8()?,
            num_readonly_unsigned_accounts: reader.u8()?,
        };
        let static_keys = (0..short_u16(&mut reader)?).map(|_| reader.address()).collect::<Result<Vec<_>, _>>()?;
        let recent_blockhash = reader.address()?;
        let instructions = (0..short_u16(&mut reader)?)
            .map(|_| {
                Ok(CompiledInstruction {
                    program_id_index: reader.u8()?,
                    account_indices: short_bytes(&mut reader)?,
                    data: short_bytes(&mut reader)?,
                })
            })
            .collect::<Result<Vec<_>, DecodeError>>()?;
        let lookups = (0..short_u16(&mut reader)?)
            .map(|_| {
                Ok(TableLookup {
                    table: reader.address()?,
                    writable: short_bytes(&mut reader)?,
                    readonly: short_bytes(&mut reader)?,
                })
            })
            .collect::<Result<Vec<_>, DecodeError>>()?;
        if reader.remaining() > 0 {
            return Err(DecodeError::new("bytes after the end").into());
        }

        let (signers, keys) = (usize::from(header.num_required_signatures), static_keys.len());
        let (readonly_signers, readonly_others) =
            (usize::from(header.num_readonly_signed_accounts), usize::from(header.num_readonly_unsigned_accounts));
        if readonly_signers >= signers || signers + readonly_others > keys {
            return Err(DecodeError::new("the header does not match the accounts").into());
        }
        let loaded: usize = lookups.iter().map(|lookup| lookup.writable.len() + lookup.readonly.len()).sum();
        if keys + loaded > MAX_ACCOUNTS {
            return Err(MessageError::TooManyAccounts);
        }
        let exists = |index: &u8| usize::from(*index) < keys + loaded;
        let valid = instructions.iter().all(|instruction| {
            usize::from(instruction.program_id_index) < keys && instruction.account_indices.iter().all(exists)
        });
        if !valid {
            return Err(DecodeError::new("an instruction names an account that is not there").into());
        }
        Ok(Self { header, static_keys, recent_blockhash, instructions, lookups })
    }

    /// All accounts, also the ones that no instruction names. Needs every lookup table that the
    /// message uses.
    pub fn accounts(&self, tables: &[LookupTable]) -> Result<Vec<AccountMeta>, MessageError> {
        let signers = usize::from(self.header.num_required_signatures);
        let writable_signers = signers.saturating_sub(usize::from(self.header.num_readonly_signed_accounts));
        let writable_keys =
            self.static_keys.len().saturating_sub(usize::from(self.header.num_readonly_unsigned_accounts));
        let mut accounts: Vec<AccountMeta> = Vec::new();
        for (index, address) in self.static_keys.iter().enumerate() {
            let signer = index < signers;
            let writable = if signer { index < writable_signers } else { index < writable_keys };
            accounts.push(AccountMeta { address: *address, signer, writable });
        }
        for writable in [true, false] {
            for lookup in &self.lookups {
                let table = tables.iter().find(|table| table.address == lookup.table);
                for position in if writable { &lookup.writable } else { &lookup.readonly } {
                    let address = table
                        .and_then(|table| table.addresses.get(usize::from(*position)))
                        .ok_or(MessageError::MissingLookupTable(lookup.table))?;
                    accounts.push(AccountMeta { address: *address, signer: false, writable });
                }
            }
        }
        Ok(accounts)
    }

    /// The instructions with their full accounts, for a new message with other instructions
    /// around them. Needs every lookup table that the message uses.
    pub fn instructions(&self, tables: &[LookupTable]) -> Result<Vec<Instruction>, MessageError> {
        let accounts = self.accounts(tables)?;
        let account = |index: u8| {
            accounts.get(usize::from(index)).copied().ok_or_else(|| {
                MessageError::from(DecodeError::new("an instruction names an account that is not there"))
            })
        };
        let restore = |instruction: &CompiledInstruction| {
            Ok(Instruction {
                program_id: account(instruction.program_id_index)?.address,
                accounts: instruction.account_indices.iter().map(|index| account(*index)).collect::<Result<_, _>>()?,
                data: instruction.data.clone(),
            })
        };
        self.instructions.iter().map(restore).collect()
    }

    /// The transaction of this message, without signatures yet.
    pub fn into_transaction(self) -> Transaction {
        let signers = usize::from(self.header.num_required_signatures);
        Transaction {
            message_bytes: self.encode(),
            signatures: self.static_keys.iter().take(signers).map(|address| (*address, None)).collect(),
        }
    }
}

/// Adds the signature of each keypair. Fails when one of them is not a signer.
pub fn sign(transaction: &mut Transaction, signers: &[&Keypair]) -> Result<(), MessageError> {
    for signer in signers {
        let signature = signer.sign(&transaction.message_bytes);
        let address = signer.address();
        transaction.set_signature(&address, signature).map_err(|_| MessageError::CannotSign(address))?;
    }
    Ok(())
}

/// The signature that names the transaction, once its fee payer has signed.
pub fn transaction_signature(transaction: &Transaction) -> Option<String> {
    let (_, signature) = transaction.signatures.first()?;
    signature.map(|signature| bs58::encode(signature).into_string())
}

/// The transaction as RPC methods take it. Fails when the network would drop it for its size.
pub fn wire(transaction: &Transaction) -> Result<String, MessageError> {
    let size = transaction.encode().len();
    if size > MAX_TRANSACTION_BYTES {
        return Err(MessageError::TooLarge(size));
    }
    Ok(transaction.to_base64())
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use proptest::prelude::*;
    use serde_json::Value;

    use super::super::instructions::fixtures::{address, describe, from_hex};
    use super::super::instructions::{set_compute_unit_limit, transfer_sol};
    use super::super::lookup_table::LOOKUP_TABLE_PROGRAM_ID;
    use super::super::rpc::AccountInfo;
    use super::*;

    const HASH: Address = Address([8; 32]);
    const PROGRAM: Address = Address([7; 32]);

    fn bytes(value: &Value) -> Vec<u8> {
        STANDARD.decode(value.as_str().unwrap()).unwrap()
    }

    fn call(accounts: Vec<AccountMeta>, data: Vec<u8>) -> Instruction {
        Instruction { program_id: PROGRAM, accounts, data }
    }

    /// `count` different addresses, none of them used elsewhere in these tests.
    fn addresses(count: usize) -> Vec<Address> {
        let address = |index: usize| {
            let mut address = Address([99; 32]);
            address.0[..8].copy_from_slice(&index.to_le_bytes());
            address
        };
        (0..count).map(address).collect()
    }

    /// What the network runs: the accounts of each instruction, with the rights that the whole
    /// message gives them.
    fn effective(payer: &Address, instructions: &[Instruction]) -> Vec<Instruction> {
        let mut keys = Vec::new();
        note(&mut keys, AccountMeta::writable_signer(*payer), false);
        for meta in instructions.iter().flat_map(|instruction| &instruction.accounts) {
            note(&mut keys, *meta, false);
        }
        let rights = |meta: &AccountMeta| {
            let key = keys.iter().find(|key| key.address == meta.address).unwrap();
            AccountMeta { address: key.address, signer: key.signer, writable: key.writable }
        };
        let grant = |instruction: &Instruction| Instruction {
            accounts: instruction.accounts.iter().map(rights).collect(),
            ..instruction.clone()
        };
        instructions.iter().map(grant).collect()
    }

    #[test]
    fn messages_are_the_ones_of_the_typescript_library() {
        let file: Value = serde_json::from_str(include_str!("../../fixtures/solana/messages.json")).unwrap();
        let blockhash = address(&file["blockhash"]);
        let key = |index: &Value| address(&file["keys"][usize::try_from(index.as_u64().unwrap()).unwrap()]);
        let list = |value: &Value| value.as_array().unwrap().clone();
        let cases = list(&file["cases"]);
        assert_eq!(cases.len(), 69);
        for case in cases {
            let instructions: Vec<Instruction> = list(&case["instructions"])
                .iter()
                .map(|instruction| Instruction {
                    program_id: key(&instruction[0]),
                    accounts: list(&instruction[1])
                        .iter()
                        .map(|meta| AccountMeta {
                            address: key(&meta[0]),
                            signer: meta[1].as_str().unwrap().contains('s'),
                            writable: meta[1].as_str().unwrap().contains('w'),
                        })
                        .collect(),
                    data: from_hex(&instruction[2]),
                })
                .collect();
            let tables: Vec<LookupTable> = list(&case["tables"])
                .iter()
                .map(|table| LookupTable {
                    address: key(&table[0]),
                    addresses: list(&table[1]).iter().map(key).collect(),
                })
                .collect();
            let payer = key(&case["payer"]);
            let message = MessageV0::compile(&payer, &blockhash, &instructions, &tables).unwrap();
            let expected = bytes(&case["message"]);
            assert_eq!(message.encode(), expected, "{}", case["name"]);
            assert_eq!(MessageV0::decode(&expected).unwrap(), message, "{}", case["name"]);
            assert_eq!(message.instructions(&tables).unwrap(), effective(&payer, &instructions), "{}", case["name"]);
        }
    }

    /// Real swaps with their lookup tables: `(sample, transaction, tables, expected)`.
    fn swaps() -> Vec<(Value, Transaction, Vec<LookupTable>, Value)> {
        let samples: Value = serde_json::from_str(include_str!("../../fixtures/solana/mainnet.json")).unwrap();
        let expected: Value =
            serde_json::from_str(include_str!("../../fixtures/solana/mainnet-expected.json")).unwrap();
        let samples = samples["transactions"].as_array().unwrap().clone();
        let read = |(index, sample): (usize, Value)| {
            let transaction = Transaction::from_base64(sample["wire"].as_str().unwrap()).unwrap();
            let tables = sample["tables"].as_object().unwrap().iter();
            let tables = tables
                .map(|(key, data)| {
                    let account = AccountInfo {
                        lamports: 1,
                        owner: LOOKUP_TABLE_PROGRAM_ID,
                        data: bytes(data),
                        executable: false,
                    };
                    LookupTable::decode(Address::parse(key).unwrap(), &account).unwrap()
                })
                .collect();
            (sample, transaction, tables, expected["transactions"][index].clone())
        };
        samples.into_iter().enumerate().map(read).collect()
    }

    #[test]
    fn a_real_swap_can_be_taken_apart_and_built_again() {
        let swaps = swaps();
        assert_eq!(swaps.len(), 2);
        for (sample, transaction, tables, expected) in swaps {
            assert_eq!(transaction_signature(&transaction).as_deref(), sample["signature"].as_str());
            assert_eq!(wire(&transaction).unwrap(), sample["wire"].as_str().unwrap());
            let message = MessageV0::decode(&transaction.message_bytes).unwrap();
            assert_eq!(message.encode(), transaction.message_bytes);

            let mut instructions = message.instructions(&tables).unwrap();
            let described: Vec<Value> = instructions.iter().map(describe).collect();
            assert_eq!(Value::from(described), expected["instructions"]);

            // The swap manager puts a compute budget before a swap and a payment after it.
            let payer = message.static_keys[0];
            instructions.insert(0, set_compute_unit_limit(1_000_000));
            instructions.push(transfer_sol(&payer, &Address([9; 32]), 5_000));
            let rebuilt = MessageV0::compile(&payer, &message.recent_blockhash, &instructions, &tables).unwrap();
            assert_eq!(rebuilt.encode(), bytes(&expected["rebuilt"]));
        }
    }

    #[test]
    fn a_table_that_is_missing_or_too_short_is_named() {
        let (_, transaction, mut tables, _) = swaps().swap_remove(0);
        let message = MessageV0::decode(&transaction.message_bytes).unwrap();
        let last = message.lookups[1].table;
        assert_eq!(message.instructions(&[]), Err(MessageError::MissingLookupTable(message.lookups[0].table)));
        tables.iter_mut().find(|table| table.address == last).unwrap().addresses.truncate(1);
        assert_eq!(message.instructions(&tables), Err(MessageError::MissingLookupTable(last)));
    }

    #[test]
    fn a_message_has_room_for_256_accounts() {
        let payer = Address([1; 32]);
        let accounts = addresses(255);
        let table = LookupTable { address: Address([6; 32]), addresses: accounts.clone() };
        let compile = |count: usize, tables: &[LookupTable]| {
            let metas = accounts[..count].iter().map(|address| AccountMeta::readonly(*address)).collect();
            MessageV0::compile(&payer, &HASH, &[call(metas, Vec::new())], tables)
        };
        for tables in [&[][..], &[table]] {
            let full = compile(254, tables).unwrap();
            assert_eq!(full.instructions[0].account_indices.iter().max(), Some(&255));
            assert_eq!(MessageV0::decode(&full.encode()).unwrap(), full);
            assert_eq!(compile(255, tables), Err(MessageError::TooManyAccounts));
        }
        // The header does not count writable accounts, so here the program is one too many.
        let writable = addresses(256).into_iter().map(AccountMeta::writable).collect();
        let message = MessageV0::compile(&payer, &HASH, &[call(writable, Vec::new())], &[]);
        assert_eq!(message, Err(MessageError::TooManyAccounts));
    }

    #[test]
    fn positions_after_255_of_a_table_are_not_used() {
        let accounts = addresses(257);
        let table = LookupTable { address: Address([6; 32]), addresses: accounts.clone() };
        let metas = vec![AccountMeta::readonly(accounts[255]), AccountMeta::readonly(accounts[256])];
        let message = MessageV0::compile(&Address([1; 32]), &HASH, &[call(metas, Vec::new())], &[table]).unwrap();
        assert_eq!(message.lookups[0].readonly, [255]);
        assert_eq!(message.static_keys[2], accounts[256]);
    }

    /// One signer, one program and one read-only account from a table.
    fn small() -> MessageV0 {
        let table = LookupTable { address: Address([6; 32]), addresses: vec![Address([5; 32])] };
        let instruction = call(vec![AccountMeta::readonly(Address([5; 32]))], vec![1, 2]);
        MessageV0::compile(&Address([1; 32]), &HASH, &[instruction], &[table]).unwrap()
    }

    #[test]
    fn refuses_messages_that_the_network_refuses() {
        let good = small();
        assert_eq!(MessageV0::decode(&good.encode()), Ok(good.clone()));
        let header = "the header does not match the accounts";
        let missing = "an instruction names an account that is not there";
        type Change = fn(&mut MessageV0);
        let cases: [(Change, &str); 8] = [
            (|message| message.header.num_required_signatures = 0, header),
            (|message| message.header.num_readonly_signed_accounts = 1, header),
            (|message| message.header.num_readonly_unsigned_accounts = 2, header),
            (|message| message.header.num_required_signatures = 2, header),
            (|message| message.instructions[0].program_id_index = 2, missing),
            (|message| message.instructions[0].account_indices = vec![3], missing),
            (|message| message.lookups.clear(), missing),
            (|message| message.lookups[0].writable = vec![0; 254], "more than 256 accounts"),
        ];
        for (change, reason) in cases {
            let mut message = good.clone();
            change(&mut message);
            let error = MessageV0::decode(&message.encode()).unwrap_err().to_string();
            assert!(error.contains(reason), "{error}");
        }
        let mut full = good.clone();
        full.lookups[0].writable = vec![0; 253];
        assert_eq!(MessageV0::decode(&full.encode()), Ok(full));
        // These accounts cannot come from `decode`, but the fields are public.
        let mut broken = good.clone();
        broken.instructions[0].account_indices = vec![3];
        let table = LookupTable { address: Address([6; 32]), addresses: vec![Address([5; 32])] };
        assert!(broken.instructions(&[table]).unwrap_err().to_string().contains(missing));
    }

    #[test]
    fn refuses_other_versions_and_cut_messages() {
        let good = small().encode();
        for version in [0, 1, 0x7f, 0x81, 0xff] {
            let other = [&[version], &good[1..]].concat();
            assert_eq!(MessageV0::decode(&other), Err(MessageError::UnsupportedVersion));
        }
        for length in 0..good.len() {
            assert!(MessageV0::decode(&good[..length]).is_err(), "{length}");
        }
        let long = [&good[..], &[0]].concat();
        assert!(MessageV0::decode(&long).unwrap_err().to_string().contains("bytes after the end"));
    }

    #[test]
    fn lengths_take_up_to_three_bytes() {
        let read = |bytes: &[u8]| {
            let mut reader = Reader::new(bytes);
            short_u16(&mut reader).map(|value| (value, reader.remaining()))
        };
        for value in [0, 1, 127, 128, 16_383, 16_384, 65_535] {
            let mut bytes = Vec::new();
            encode_short_u16(&mut bytes, value);
            assert_eq!(read(&bytes), Ok((value, 0)));
        }
        assert_eq!(read(&[0x80, 0x01, 0xff]), Ok((128, 1)));
        assert!(read(&[0x80, 0x80, 0x04]).unwrap_err().to_string().contains("too large"));
        assert!(read(&[0x80, 0x80, 0x80, 0x00]).unwrap_err().to_string().contains("too many bytes"));
        assert!(read(&[0x80]).is_err());
    }

    #[test]
    fn signs_for_its_signers_only() {
        let (payer, other, stranger) = (Keypair::generate(), Keypair::generate(), Keypair::generate());
        let instruction = call(vec![AccountMeta::readonly_signer(other.address())], Vec::new());
        let message = MessageV0::compile(&payer.address(), &HASH, &[instruction], &[]).unwrap();
        let bytes = message.encode();
        let mut transaction = message.into_transaction();
        assert_eq!(transaction.message_bytes, bytes);
        assert_eq!(transaction.signatures, [(payer.address(), None), (other.address(), None)]);
        assert_eq!(transaction_signature(&transaction), None);
        sign(&mut transaction, &[&other]).unwrap();
        assert_eq!(transaction_signature(&transaction), None, "the fee payer names the transaction");
        assert!(!transaction.is_fully_signed());
        sign(&mut transaction, &[&payer]).unwrap();
        assert!(transaction.is_fully_signed());
        assert_eq!(transaction.signatures[0].1, Some(payer.sign(&bytes)));
        assert_eq!(transaction.signatures[1].1, Some(other.sign(&bytes)));
        assert_eq!(transaction_signature(&transaction), Some(bs58::encode(payer.sign(&bytes)).into_string()));
        assert_eq!(sign(&mut transaction, &[&stranger]), Err(MessageError::CannotSign(stranger.address())));
        let nobody = Transaction { message_bytes: Vec::new(), signatures: Vec::new() };
        assert_eq!(transaction_signature(&nobody), None);
    }

    #[test]
    fn a_transaction_must_fit_in_a_packet() {
        let of_size = |size: usize| {
            let build = |data: usize| {
                MessageV0::compile(&Address([1; 32]), &HASH, &[call(Vec::new(), vec![0; data])], &[])
                    .unwrap()
                    .into_transaction()
            };
            // Two bytes hold the length of this much data.
            let empty = build(200).encode().len() - 200;
            build(size - empty)
        };
        let largest = of_size(MAX_TRANSACTION_BYTES);
        assert_eq!(largest.encode().len(), 1232);
        assert_eq!(wire(&largest).unwrap(), largest.to_base64());
        assert_eq!(wire(&of_size(1233)), Err(MessageError::TooLarge(1233)));
        let fits = |transaction: Transaction| MessageV0::decode(&transaction.message_bytes).unwrap().fits();
        assert!(fits(largest) && !fits(of_size(1233)));
    }

    #[test]
    fn a_transaction_can_use_64_accounts() {
        let addresses: Vec<Address> = (100..200).map(|index| Address([index; 32])).collect();
        let uses = |count: usize| {
            let used = addresses.iter().take(count).enumerate();
            let accounts = used.map(|(index, address)| match index % 3 {
                0 => AccountMeta::writable(*address),
                _ => AccountMeta::readonly(*address),
            });
            let table = LookupTable { address: Address([9; 32]), addresses: addresses.clone() };
            MessageV0::compile(&Address([1; 32]), &HASH, &[call(accounts.collect(), vec![])], &[table]).unwrap()
        };
        // The payer and the program are not in the table.
        assert_eq!(uses(62).static_keys.len(), 2);
        assert!(uses(62).fits() && !uses(63).fits());
    }

    fn any_meta() -> impl Strategy<Value = AccountMeta> {
        (0u8..12, any::<bool>(), any::<bool>()).prop_map(|(key, signer, writable)| AccountMeta {
            address: Address([key; 32]),
            signer,
            writable,
        })
    }

    fn any_instruction() -> impl Strategy<Value = Instruction> {
        let data = proptest::collection::vec(any::<u8>(), 0..200);
        (0u8..12, proptest::collection::vec(any_meta(), 0..8), data).prop_map(|(program, accounts, data)| Instruction {
            program_id: Address([program; 32]),
            accounts,
            data,
        })
    }

    fn any_table() -> impl Strategy<Value = LookupTable> {
        proptest::collection::vec((0u8..14).prop_map(|key| Address([key; 32])), 0..10)
            .prop_map(|addresses| LookupTable { address: Address([200; 32]), addresses })
    }

    proptest! {
        #[test]
        fn messages_survive_a_round_trip(
            payer in 0u8..12,
            instructions in proptest::collection::vec(any_instruction(), 0..5),
            table in any_table(),
        ) {
            let (payer, tables) = (Address([payer; 32]), [table]);
            let message = MessageV0::compile(&payer, &HASH, &instructions, &tables).unwrap();
            prop_assert_eq!(&MessageV0::decode(&message.encode()).unwrap(), &message);
            prop_assert_eq!(message.instructions(&tables).unwrap(), effective(&payer, &instructions));
            prop_assert_eq!(message.static_keys[0], payer);
        }

        #[test]
        fn any_bytes_are_safe(mut data in proptest::collection::vec(any::<u8>(), 0..300), version_0: bool) {
            if let (true, Some(first)) = (version_0, data.first_mut()) {
                *first = VERSION_0;
            }
            if let Ok(message) = MessageV0::decode(&data) {
                prop_assert!(MessageV0::decode(&message.encode()).is_ok());
            }
            let _ = Transaction::decode(&data);
        }

        #[test]
        fn changed_and_cut_swaps_are_safe(swap in 0usize..2, at in any::<prop::sample::Index>(), value: u8, cut: bool) {
            let (_, transaction, tables, _) = swaps().swap_remove(swap);
            let mut data = transaction.message_bytes;
            let at = at.index(data.len());
            if cut { data.truncate(at) } else { data[at] = value }
            if let Ok(message) = MessageV0::decode(&data) {
                let _ = message.instructions(&tables);
                let _ = message.into_transaction().encode();
            }
        }
    }
}
