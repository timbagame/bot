//! Version 0 messages with address lookup tables, compiled the way `@solana/web3.js`
//! compiles them, so that both bots build the same bytes from the same instructions.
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
        if accounts.len() > MAX_ACCOUNTS {
            return Err(MessageError::TooManyAccounts);
        }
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

    /// The instructions with their full accounts, for a new message with other instructions
    /// around them. Needs every lookup table that the message uses.
    pub fn instructions(&self, tables: &[LookupTable]) -> Result<Vec<Instruction>, MessageError> {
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
