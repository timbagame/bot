//! Names and symbols from the Metaplex token metadata program.

use timba_protocol::codec::{DecodeError, Reader};
use timba_protocol::{Address, AddressError};

use super::rpc::AccountInfo;
use crate::env::js_trim;

pub const METAPLEX_PROGRAM_ID: Address = Address::from_static("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// Account type byte, update authority and mint come before the name.
const NAME_OFFSET: usize = 65;
/// The program stores at most 32 bytes. More means that this is not a metadata account.
const MAX_TEXT_BYTES: u32 = 1000;

/// The account that holds the metadata of a mint.
pub fn metadata_address(mint: &Address) -> Result<Address, AddressError> {
    let seeds: [&[u8]; 3] = [b"metadata", &METAPLEX_PROGRAM_ID.0, &mint.0];
    Address::find_program_address(&seeds, &METAPLEX_PROGRAM_ID).map(|(address, _)| address)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenName {
    pub name: String,
    pub symbol: String,
}

impl TokenName {
    /// The program pads both texts with zero bytes, which are not part of them.
    pub fn decode(account: &AccountInfo) -> Result<Self, DecodeError> {
        if account.owner != METAPLEX_PROGRAM_ID {
            return Err(DecodeError::new("Not a Metaplex metadata account"));
        }
        let mut reader = Reader::new(&account.data);
        reader.bytes(NAME_OFFSET)?;
        let mut text = || {
            let length = reader.u32()?;
            if length > MAX_TEXT_BYTES {
                return Err(DecodeError::new("Metaplex text is too long"));
            }
            let bytes = reader.bytes(length as usize)?;
            Ok(js_trim(&String::from_utf8_lossy(bytes).replace('\0', "")).to_string())
        };
        Ok(Self { name: text()?, symbol: text()? })
    }
}
