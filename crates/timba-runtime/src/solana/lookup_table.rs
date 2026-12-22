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
