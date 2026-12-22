//! Token accounts and mints of both token programs, with the Token-2022 extensions that
//! decide whether a transfer is safe.

use timba_protocol::codec::{DecodeError, Reader};
use timba_protocol::{address, Address};

use super::rpc::AccountInfo;

pub use timba_protocol::address::{find_associated_token_address, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};

pub const TOKEN_2022_PROGRAM_ID: Address = Address::from_static("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

pub const TOKEN_ACCOUNT_BYTES: usize = 165;
const MINT_BYTES: usize = 82;
/// Token-2022 writes the account type after the size of a plain token account, also in mints.
const ACCOUNT_TYPE_OFFSET: usize = TOKEN_ACCOUNT_BYTES;
const TYPE_MINT: u8 = 1;
const TYPE_ACCOUNT: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenProgram {
    Token,
    Token2022,
}

impl TokenProgram {
    /// The program that owns a mint or a token account, or `None` for any other owner.
    pub fn of(owner: &Address) -> Option<Self> {
        match *owner {
            TOKEN_PROGRAM_ID => Some(Self::Token),
            TOKEN_2022_PROGRAM_ID => Some(Self::Token2022),
            _ => None,
        }
    }

    pub fn id(self) -> Address {
        match self {
            Self::Token => TOKEN_PROGRAM_ID,
            Self::Token2022 => TOKEN_2022_PROGRAM_ID,
        }
    }

    /// The account that holds the tokens of `mint` for a wallet.
    pub fn account_of(self, owner: &Address, mint: &Address) -> Address {
        address::find_associated_token_address(owner, mint, &self.id())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountState {
    Uninitialized,
    Initialized,
    Frozen,
}

impl AccountState {
    fn decode(value: u8) -> Result<Self, DecodeError> {
        match value {
            0 => Ok(Self::Uninitialized),
            1 => Ok(Self::Initialized),
            2 => Ok(Self::Frozen),
            _ => Err(DecodeError::new(format!("Unknown token account state {value}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenAccount {
    pub program: TokenProgram,
    pub mint: Address,
    pub owner: Address,
    pub amount: u64,
    pub delegate: Option<Address>,
    pub state: AccountState,
    /// For wrapped SOL, the lamports that pay for the account and are not part of `amount`.
    pub rent_reserve: Option<u64>,
    pub delegated_amount: u64,
    pub close_authority: Option<Address>,
}

/// A multisig of the token programs has this size, and its keys can look like any marker.
const MULTISIG_BYTES: usize = 355;

/// Checks that the data is of this kind, and returns its extensions. A mint and a balance
/// can have the same size, so only the program's own marker tells them apart.
fn split(program: TokenProgram, data: &[u8], base: usize, kind: u8) -> Result<&[u8], DecodeError> {
    if data.len() == base {
        return Ok(&[]);
    }
    let extended = program == TokenProgram::Token2022 && data.len() != MULTISIG_BYTES;
    if extended && data.get(ACCOUNT_TYPE_OFFSET) == Some(&kind) {
        return Ok(data.get(ACCOUNT_TYPE_OFFSET + 1..).unwrap_or_default());
    }
    Err(DecodeError::new(format!("Not a token {} account", if kind == TYPE_MINT { "mint" } else { "balance" })))
}

fn program_of(account: &AccountInfo) -> Result<TokenProgram, DecodeError> {
    TokenProgram::of(&account.owner)
        .ok_or_else(|| DecodeError::new(format!("Owned by {}, not by a token program", account.owner)))
}

/// A value that both programs store as a 4-byte flag and room for the value.
fn optional<'a, T>(
    reader: &mut Reader<'a>,
    read: impl FnOnce(&mut Reader<'a>) -> Result<T, DecodeError>,
) -> Result<Option<T>, DecodeError> {
    let present = reader.u32()? != 0;
    let value = read(reader)?;
    Ok(present.then_some(value))
}

impl TokenAccount {
    pub fn decode(account: &AccountInfo) -> Result<Self, DecodeError> {
        let program = program_of(account)?;
        split(program, &account.data, TOKEN_ACCOUNT_BYTES, TYPE_ACCOUNT)?;
        let mut reader = Reader::new(&account.data);
        Ok(Self {
            program,
            mint: reader.address()?,
            owner: reader.address()?,
            amount: reader.u64()?,
            delegate: optional(&mut reader, Reader::address)?,
            state: AccountState::decode(reader.u8()?)?,
            rent_reserve: optional(&mut reader, Reader::u64)?,
            delegated_amount: reader.u64()?,
            close_authority: optional(&mut reader, Reader::address)?,
        })
    }
}

/// The extensions of a Token-2022 mint that change what a transfer does.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MintExtensions {
    /// Can move or burn the tokens of everyone.
    pub permanent_delegate: bool,
    /// Transfers call another program, which needs accounts of its own.
    pub transfer_hook: bool,
    /// The fee that applies from the next change on, in hundredths of a percent.
    pub transfer_fee_bps: Option<u16>,
    pub non_transferable: bool,
    /// The state of a new token account.
    pub default_state: Option<AccountState>,
}

const TRANSFER_FEE_CONFIG: u16 = 1;
const DEFAULT_ACCOUNT_STATE: u16 = 6;
const NON_TRANSFERABLE: u16 = 9;
const PERMANENT_DELEGATE: u16 = 12;
const TRANSFER_HOOK: u16 = 14;
/// The basis points of the newer fee end the fee configuration.
const NEWER_FEE_BPS_OFFSET: usize = 106;

impl MintExtensions {
    fn decode(data: &[u8]) -> Result<Self, DecodeError> {
        let mut extensions = Self::default();
        let mut reader = Reader::new(data);
        // The program leaves less than one header, or a zero type, after the last extension.
        while reader.remaining() >= 4 {
            let kind = u16::from_le_bytes(reader.array()?);
            let length = u16::from_le_bytes(reader.array()?);
            if kind == 0 {
                break;
            }
            let mut value = Reader::new(reader.bytes(usize::from(length))?);
            match kind {
                TRANSFER_FEE_CONFIG => {
                    value.bytes(NEWER_FEE_BPS_OFFSET)?;
                    extensions.transfer_fee_bps = Some(u16::from_le_bytes(value.array()?));
                }
                DEFAULT_ACCOUNT_STATE => extensions.default_state = Some(AccountState::decode(value.u8()?)?),
                NON_TRANSFERABLE => extensions.non_transferable = true,
                PERMANENT_DELEGATE => extensions.permanent_delegate = true,
                TRANSFER_HOOK => extensions.transfer_hook = true,
                _ => {}
            }
        }
        Ok(extensions)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mint {
    pub program: TokenProgram,
    pub mint_authority: Option<Address>,
    pub supply: u64,
    pub decimals: u8,
    pub initialized: bool,
    pub freeze_authority: Option<Address>,
    pub extensions: MintExtensions,
}

impl Mint {
    pub fn decode(account: &AccountInfo) -> Result<Self, DecodeError> {
        let program = program_of(account)?;
        let extensions = split(program, &account.data, MINT_BYTES, TYPE_MINT)?;
        let mut reader = Reader::new(&account.data);
        Ok(Self {
            program,
            mint_authority: optional(&mut reader, Reader::address)?,
            supply: reader.u64()?,
            decimals: reader.u8()?,
            initialized: reader.bool()?,
            freeze_authority: optional(&mut reader, Reader::address)?,
            extensions: MintExtensions::decode(extensions)?,
        })
    }
}
