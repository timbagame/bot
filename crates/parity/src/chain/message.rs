//! Reads legacy and version 0 transactions as they arrive at `sendTransaction`.

use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use timba_protocol::{codec::Reader, AccountMeta, Address, Instruction};

/// Solana refuses a larger packet.
const MAX_TRANSACTION_BYTES: usize = 1232;

#[derive(Debug, Clone)]
pub struct AddressLookup {
    pub table: Address,
    pub writable: Vec<u8>,
    pub readonly: Vec<u8>,
}

#[derive(Debug, Clone)]
struct RawInstruction {
    program: u8,
    accounts: Vec<u8>,
    data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ParsedTransaction {
    pub bytes: Vec<u8>,
    pub signatures: Vec<[u8; 64]>,
    pub versioned: bool,
    required_signatures: u8,
    readonly_signed: u8,
    readonly_unsigned: u8,
    pub static_keys: Vec<Address>,
    pub blockhash: [u8; 32],
    raw: Vec<RawInstruction>,
    pub lookups: Vec<AddressLookup>,
    message_offset: usize,
}

fn short_u16(reader: &mut Reader<'_>) -> Result<usize> {
    let mut value = 0usize;
    for shift in [0, 7, 14] {
        let byte = reader.u8()?;
        value |= usize::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Ok(value);
        }
    }
    bail!("compact length is too long")
}

fn byte_list(reader: &mut Reader<'_>) -> Result<Vec<u8>> {
    let len = short_u16(reader)?;
    Ok(reader.bytes(len)?.to_vec())
}

impl ParsedTransaction {
    pub fn from_base64(value: &str) -> Result<Self> {
        Self::parse(&STANDARD.decode(value).context("transaction is not base64")?)
    }

    pub fn parse(bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() <= MAX_TRANSACTION_BYTES, "transaction too large: {} bytes", bytes.len());
        let mut reader = Reader::new(bytes);
        let signature_count = short_u16(&mut reader)?;
        let signatures = (0..signature_count).map(|_| Ok(reader.array::<64>()?)).collect::<Result<Vec<_>>>()?;
        let message_offset = bytes.len() - reader.remaining();
        let first = reader.u8()?;
        let versioned = first & 0x80 != 0;
        ensure!(!versioned || first == 0x80, "unsupported message version");
        let required_signatures = if versioned { reader.u8()? } else { first };
        let readonly_signed = reader.u8()?;
        let readonly_unsigned = reader.u8()?;
        let key_count = short_u16(&mut reader)?;
        let static_keys = (0..key_count).map(|_| Ok(reader.address()?)).collect::<Result<Vec<_>>>()?;
        let blockhash = reader.array::<32>()?;
        let instruction_count = short_u16(&mut reader)?;
        let raw = (0..instruction_count)
            .map(|_| {
                Ok(RawInstruction {
                    program: reader.u8()?,
                    accounts: byte_list(&mut reader)?,
                    data: byte_list(&mut reader)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let lookups = if versioned {
            let count = short_u16(&mut reader)?;
            (0..count)
                .map(|_| {
                    Ok(AddressLookup {
                        table: reader.address()?,
                        writable: byte_list(&mut reader)?,
                        readonly: byte_list(&mut reader)?,
                    })
                })
                .collect::<Result<Vec<_>>>()?
        } else {
            Vec::new()
        };
        ensure!(reader.remaining() == 0, "transaction has trailing bytes");
        ensure!(signature_count == usize::from(required_signatures), "signature count does not match the header");
        ensure!(static_keys.len() >= signature_count && signature_count > 0, "transaction has no fee payer");
        Ok(Self {
            bytes: bytes.to_vec(),
            signatures,
            versioned,
            required_signatures,
            readonly_signed,
            readonly_unsigned,
            static_keys,
            blockhash,
            raw,
            lookups,
            message_offset,
        })
    }

    pub fn message_bytes(&self) -> &[u8] {
        self.bytes.get(self.message_offset..).unwrap_or_default()
    }

    /// The first signature identifies the transaction.
    pub fn id(&self) -> String {
        self.signatures.first().map(|signature| bs58::encode(signature).into_string()).unwrap_or_default()
    }

    pub fn fee_payer(&self) -> Address {
        self.static_keys.first().copied().unwrap_or(Address([0; 32]))
    }

    pub fn signers(&self) -> &[Address] {
        self.static_keys.get(..usize::from(self.required_signatures)).unwrap_or_default()
    }

    pub fn signatures_are_valid(&self) -> bool {
        self.signers().iter().zip(&self.signatures).all(|(address, signature)| {
            VerifyingKey::from_bytes(&address.0)
                .and_then(|key| key.verify_strict(self.message_bytes(), &Signature::from_bytes(signature)))
                .is_ok()
        })
    }

    /// Every account of the message with its role. `resolve` returns the content of a lookup table.
    pub fn accounts(&self, resolve: impl Fn(&Address) -> Option<Vec<Address>>) -> Result<Vec<AccountMeta>> {
        let signed = usize::from(self.required_signatures);
        let writable_signed = signed.saturating_sub(usize::from(self.readonly_signed));
        let writable_end = self.static_keys.len().saturating_sub(usize::from(self.readonly_unsigned));
        let mut metas: Vec<AccountMeta> = self
            .static_keys
            .iter()
            .enumerate()
            .map(|(index, address)| AccountMeta {
                address: *address,
                signer: index < signed,
                writable: if index < signed { index < writable_signed } else { index < writable_end },
            })
            .collect();
        for writable in [true, false] {
            for lookup in &self.lookups {
                let table = resolve(&lookup.table).context("unknown address lookup table")?;
                let indexes = if writable { &lookup.writable } else { &lookup.readonly };
                for index in indexes {
                    let address = *table.get(usize::from(*index)).context("lookup index out of range")?;
                    metas.push(AccountMeta { address, signer: false, writable });
                }
            }
        }
        Ok(metas)
    }

    pub fn instructions(&self, accounts: &[AccountMeta]) -> Result<Vec<Instruction>> {
        let meta = |index: &u8| accounts.get(usize::from(*index)).cloned().context("account index out of range");
        self.raw
            .iter()
            .map(|raw| {
                Ok(Instruction {
                    program_id: meta(&raw.program)?.address,
                    accounts: raw.accounts.iter().map(meta).collect::<Result<_>>()?,
                    data: raw.data.clone(),
                })
            })
            .collect()
    }
}
