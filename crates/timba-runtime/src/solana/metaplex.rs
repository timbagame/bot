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

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::super::instructions::fixtures::address;
    use super::super::rpc::testing::mainnet;
    use super::*;

    fn account(data: Vec<u8>) -> AccountInfo {
        AccountInfo { lamports: 1, owner: METAPLEX_PROGRAM_ID, data, executable: false }
    }

    fn metadata(name: &[u8], symbol: &[u8]) -> Vec<u8> {
        let mut data = vec![4; NAME_OFFSET];
        for text in [name, symbol] {
            data.extend(u32::try_from(text.len()).unwrap().to_le_bytes());
            data.extend(text);
        }
        data
    }

    #[test]
    fn reads_the_names_of_real_tokens() {
        let mut seen = 0;
        for (sample, account, expected) in mainnet("metadata") {
            assert_eq!(metadata_address(&address(&sample["mint"])).unwrap(), address(&sample["address"]));
            let name = TokenName::decode(&account).unwrap();
            assert_eq!(
                (name.name.as_str(), name.symbol.as_str()),
                (expected["name"].as_str().unwrap(), expected["symbol"].as_str().unwrap())
            );
            seen += 1;
        }
        assert_eq!(seen, 3);
    }

    #[test]
    fn removes_padding_and_refuses_other_accounts() {
        let decode = |data| TokenName::decode(&account(data));
        let name = |name: &str, symbol: &str| TokenName { name: name.into(), symbol: symbol.into() };
        assert_eq!(decode(metadata(b" Timba \0\0", b"TMB\0")), Ok(name("Timba", "TMB")));
        assert_eq!(decode(metadata(b"\0\0", b"")), Ok(name("", "")));
        assert_eq!(decode(metadata(b"a\xffb", b"x")), Ok(name("a\u{fffd}b", "x")));
        assert_eq!(decode(metadata(&[b'n'; 1000], b"x")).unwrap().name.len(), 1000);
        assert_eq!(
            decode(metadata(&[b'n'; 1001], b"x")).unwrap_err().to_string(),
            DecodeError::new("Metaplex text is too long").to_string()
        );
        let good = metadata(b"Timba", b"TMB");
        for length in 0..good.len() {
            assert!(decode(good[..length].to_vec()).is_err(), "{length}");
        }
        assert!(TokenName::decode(&AccountInfo { owner: Address([1; 32]), ..account(good) }).is_err());
    }

    proptest! {
        #[test]
        fn any_bytes_are_safe(data in proptest::collection::vec(any::<u8>(), 0..200), first in 0u32..40) {
            let _ = TokenName::decode(&account(data.clone()));
            let mut close = vec![4; NAME_OFFSET];
            close.extend(first.to_le_bytes());
            close.extend(data);
            let _ = TokenName::decode(&account(close));
        }
    }
}
