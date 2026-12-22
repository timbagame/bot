//! Address lookup table accounts.

use timba_protocol::codec::{DecodeError, Reader};
use timba_protocol::Address;

use super::rpc::AccountInfo;

pub const LOOKUP_TABLE_PROGRAM_ID: Address = Address::from_static("AddressLookupTab1e1111111111111111111111111");
/// The account state with addresses, after the state without any.
const INITIALIZED: u32 = 1;
/// The addresses start here, whatever the authority field takes.
const HEADER_BYTES: usize = 56;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LookupTable {
    pub address: Address,
    pub addresses: Vec<Address>,
}

impl LookupTable {
    pub fn decode(address: Address, account: &AccountInfo) -> Result<Self, DecodeError> {
        if account.owner != LOOKUP_TABLE_PROGRAM_ID {
            return Err(DecodeError::new(format!("{address} is not a lookup table")));
        }
        let mut reader = Reader::new(&account.data);
        if reader.u32()? != INITIALIZED {
            return Err(DecodeError::new(format!("Lookup table {address} is not initialized")));
        }
        reader.bytes(HEADER_BYTES - 4)?;
        if reader.remaining() % 32 != 0 {
            return Err(DecodeError::new(format!("Lookup table {address} has an invalid size")));
        }
        let addresses = (0..reader.remaining() / 32).map(|_| reader.address()).collect::<Result<_, _>>()?;
        Ok(Self { address, addresses })
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    const TABLE: Address = Address([5; 32]);

    fn account(owner: Address, data: Vec<u8>) -> AccountInfo {
        AccountInfo { lamports: 1, owner, data, executable: false }
    }

    fn table(kind: u32, addresses: &[Address]) -> Vec<u8> {
        let mut data = kind.to_le_bytes().to_vec();
        data.resize(HEADER_BYTES, 0xff);
        data.extend(addresses.iter().flat_map(|address| address.0));
        data
    }

    #[test]
    fn decodes_the_addresses_of_a_table() {
        let addresses = vec![Address([1; 32]), Address([2; 32])];
        for addresses in [addresses, Vec::new()] {
            let account = account(LOOKUP_TABLE_PROGRAM_ID, table(1, &addresses));
            assert_eq!(LookupTable::decode(TABLE, &account), Ok(LookupTable { address: TABLE, addresses }));
        }
    }

    #[test]
    fn refuses_what_is_not_a_table() {
        let good = table(1, &[Address([1; 32])]);
        for (account, error) in [
            (account(Address([9; 32]), good.clone()), "is not a lookup table"),
            (account(LOOKUP_TABLE_PROGRAM_ID, table(0, &[])), "is not initialized"),
            (account(LOOKUP_TABLE_PROGRAM_ID, table(2, &[])), "is not initialized"),
            (account(LOOKUP_TABLE_PROGRAM_ID, good[..good.len() - 1].to_vec()), "has an invalid size"),
        ] {
            let text = LookupTable::decode(TABLE, &account).unwrap_err().to_string();
            assert!(text.contains(error), "{text}");
        }
        for length in [0, 3, 4, HEADER_BYTES - 1] {
            assert!(LookupTable::decode(TABLE, &account(LOOKUP_TABLE_PROGRAM_ID, good[..length].to_vec())).is_err());
        }
    }

    proptest! {
        #[test]
        fn any_bytes_are_safe(mut data in proptest::collection::vec(any::<u8>(), 0..300), initialized: bool) {
            if initialized && data.len() >= 4 {
                data[..4].copy_from_slice(&INITIALIZED.to_le_bytes());
            }
            let _ = LookupTable::decode(TABLE, &account(LOOKUP_TABLE_PROGRAM_ID, data));
        }
    }
}
