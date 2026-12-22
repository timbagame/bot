//! Byte layouts of SPL Token and Token-2022 accounts and mints.

use timba_protocol::address::TOKEN_PROGRAM_ID;
use timba_protocol::Address;

pub const TOKEN_2022_PROGRAM_ID: Address = Address::from_static("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const TOKEN_ACCOUNT_LEN: usize = 165;
const MINT_LEN: usize = 82;
const TYPE_MINT: u8 = 1;
const TYPE_ACCOUNT: u8 = 2;
const EXTENSION_TRANSFER_FEE_CONFIG: u16 = 1;
const EXTENSION_TRANSFER_FEE_AMOUNT: u16 = 2;
const EXTENSION_IMMUTABLE_OWNER: u16 = 7;
const EXTENSION_NON_TRANSFERABLE: u16 = 9;
const EXTENSION_PERMANENT_DELEGATE: u16 = 12;
const EXTENSION_TRANSFER_HOOK: u16 = 14;
const EXTENSION_METADATA_POINTER: u16 = 18;
const EXTENSION_TOKEN_METADATA: u16 = 19;

pub fn is_token_program(address: &Address) -> bool {
    *address == TOKEN_PROGRAM_ID || *address == TOKEN_2022_PROGRAM_ID
}

/// What a scenario says about a mint.
#[derive(Debug, Clone, Default)]
pub struct MintSpec {
    pub decimals: u8,
    pub token_2022: bool,
    pub transfer_fee_bps: u16,
    pub non_transferable: bool,
    pub permanent_delegate: bool,
    pub transfer_hook: bool,
    /// Name and symbol inside the mint (Token-2022 metadata extension).
    pub metadata: Option<(String, String)>,
}

fn option_key(present: Option<Address>) -> Vec<u8> {
    let mut out = u32::from(present.is_some()).to_le_bytes().to_vec();
    out.extend_from_slice(&present.unwrap_or(Address([0; 32])).0);
    out
}

fn extension(out: &mut Vec<u8>, kind: u16, body: &[u8]) {
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&u16::try_from(body.len()).unwrap_or(u16::MAX).to_le_bytes());
    out.extend_from_slice(body);
}

fn metadata_string(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&u32::try_from(value.len()).unwrap_or(u32::MAX).to_le_bytes());
    out.extend_from_slice(value.as_bytes());
}

pub fn encode_mint(address: &Address, spec: &MintSpec, supply: u64) -> Vec<u8> {
    let mut out = option_key(None);
    out.extend_from_slice(&supply.to_le_bytes());
    out.push(spec.decimals);
    out.push(1);
    out.extend_from_slice(&option_key(None));
    if !spec.token_2022 {
        return out;
    }
    let mut extensions = Vec::new();
    // A delegate, hook or fee authority only has to be some address that is not empty.
    let authority = Address([7; 32]);
    if spec.transfer_fee_bps > 0 {
        let mut body = [authority.0, authority.0].concat();
        body.extend_from_slice(&0u64.to_le_bytes());
        for _ in 0..2 {
            body.extend_from_slice(&0u64.to_le_bytes());
            body.extend_from_slice(&u64::MAX.to_le_bytes());
            body.extend_from_slice(&spec.transfer_fee_bps.to_le_bytes());
        }
        extension(&mut extensions, EXTENSION_TRANSFER_FEE_CONFIG, &body);
    }
    if spec.non_transferable {
        extension(&mut extensions, EXTENSION_NON_TRANSFERABLE, &[]);
    }
    if spec.permanent_delegate {
        extension(&mut extensions, EXTENSION_PERMANENT_DELEGATE, &authority.0);
    }
    if spec.transfer_hook {
        extension(&mut extensions, EXTENSION_TRANSFER_HOOK, &[authority.0, authority.0].concat());
    }
    if let Some((name, symbol)) = &spec.metadata {
        extension(&mut extensions, EXTENSION_METADATA_POINTER, &[[0; 32], address.0].concat());
        let mut body = [[0; 32], address.0].concat();
        metadata_string(&mut body, name);
        metadata_string(&mut body, symbol);
        metadata_string(&mut body, "");
        body.extend_from_slice(&0u32.to_le_bytes());
        extension(&mut extensions, EXTENSION_TOKEN_METADATA, &body);
    }
    if !extensions.is_empty() {
        out.resize(TOKEN_ACCOUNT_LEN, 0);
        out.push(TYPE_MINT);
        out.extend_from_slice(&extensions);
    }
    out
}

fn u64_at(data: &[u8], offset: usize) -> Option<u64> {
    data.get(offset..offset + 8)?.try_into().ok().map(u64::from_le_bytes)
}

fn address_at(data: &[u8], offset: usize) -> Option<Address> {
    data.get(offset..offset + 32)?.try_into().ok().map(Address)
}

fn find_extension(data: &[u8], wanted: u16) -> Option<(usize, usize)> {
    let mut offset = TOKEN_ACCOUNT_LEN + 1;
    loop {
        let kind = u16::from_le_bytes(data.get(offset..offset + 2)?.try_into().ok()?);
        let len = usize::from(u16::from_le_bytes(data.get(offset + 2..offset + 4)?.try_into().ok()?));
        if kind == 0 {
            return None;
        }
        if kind == wanted {
            return Some((offset + 4, len));
        }
        offset += 4 + len;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mint {
    pub decimals: u8,
    pub supply: u64,
    pub transfer_fee_bps: u16,
    pub non_transferable: bool,
    pub has_transfer_hook: bool,
}

pub fn decode_mint(data: &[u8]) -> Option<Mint> {
    let extended = data.len() > TOKEN_ACCOUNT_LEN && data.get(TOKEN_ACCOUNT_LEN) == Some(&TYPE_MINT);
    if (data.len() != MINT_LEN && !extended) || data.get(45) != Some(&1) {
        return None;
    }
    let transfer_fee_bps = find_extension(data, EXTENSION_TRANSFER_FEE_CONFIG)
        .and_then(|(start, len)| data.get(start + len - 2..start + len)?.try_into().ok())
        .map(u16::from_le_bytes)
        .unwrap_or(0);
    Some(Mint {
        supply: u64_at(data, 36)?,
        decimals: *data.get(44)?,
        transfer_fee_bps,
        non_transferable: find_extension(data, EXTENSION_NON_TRANSFERABLE).is_some(),
        has_transfer_hook: find_extension(data, EXTENSION_TRANSFER_HOOK).is_some(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenAccount {
    pub mint: Address,
    pub owner: Address,
    pub amount: u64,
    /// Rent reserve of a wrapped SOL account.
    pub native_reserve: Option<u64>,
}

pub fn encode_token_account(account: &TokenAccount, extended: bool, has_transfer_fee: bool) -> Vec<u8> {
    let mut out = [account.mint.0, account.owner.0].concat();
    out.extend_from_slice(&account.amount.to_le_bytes());
    out.extend_from_slice(&option_key(None));
    out.push(1);
    out.extend_from_slice(&u32::from(account.native_reserve.is_some()).to_le_bytes());
    out.extend_from_slice(&account.native_reserve.unwrap_or(0).to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&option_key(None));
    if extended {
        out.push(TYPE_ACCOUNT);
        extension(&mut out, EXTENSION_IMMUTABLE_OWNER, &[]);
        if has_transfer_fee {
            extension(&mut out, EXTENSION_TRANSFER_FEE_AMOUNT, &0u64.to_le_bytes());
        }
    }
    out
}

pub fn decode_token_account(data: &[u8]) -> Option<TokenAccount> {
    let extended = data.len() > TOKEN_ACCOUNT_LEN && data.get(TOKEN_ACCOUNT_LEN) == Some(&TYPE_ACCOUNT);
    if data.len() != TOKEN_ACCOUNT_LEN && !extended {
        return None;
    }
    let native = data.get(109..113)? == 1u32.to_le_bytes();
    Some(TokenAccount {
        mint: address_at(data, 0)?,
        owner: address_at(data, 32)?,
        amount: u64_at(data, 64)?,
        native_reserve: if native { u64_at(data, 113) } else { None },
    })
}

pub fn set_token_amount(data: &mut [u8], amount: u64) {
    if let Some(slice) = data.get_mut(64..72) {
        slice.copy_from_slice(&amount.to_le_bytes());
    }
}

/// Adds the withheld transfer fee to the receiving account.
pub fn add_withheld_fee(data: &mut [u8], fee: u64) {
    let Some((start, _)) = find_extension(data, EXTENSION_TRANSFER_FEE_AMOUNT) else { return };
    let withheld = u64_at(data, start).unwrap_or(0).saturating_add(fee);
    if let Some(slice) = data.get_mut(start..start + 8) {
        slice.copy_from_slice(&withheld.to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_classic_mint_and_account_survive_a_round_trip() {
        let mint = Address([3; 32]);
        let data = encode_mint(&mint, &MintSpec { decimals: 6, ..Default::default() }, 42);
        assert_eq!(data.len(), 82);
        assert_eq!(
            decode_mint(&data),
            Some(Mint {
                decimals: 6,
                supply: 42,
                transfer_fee_bps: 0,
                non_transferable: false,
                has_transfer_hook: false
            })
        );
        let account = TokenAccount { mint, owner: Address([4; 32]), amount: 9, native_reserve: Some(5) };
        let mut data = encode_token_account(&account, false, false);
        assert_eq!(data.len(), 165);
        assert_eq!(decode_token_account(&data), Some(account));
        set_token_amount(&mut data, 11);
        assert_eq!(decode_token_account(&data).map(|account| account.amount), Some(11));
        assert_eq!(decode_mint(&data), None);
    }

    #[test]
    fn token_2022_extensions_are_found() {
        let mint = Address([3; 32]);
        let spec = MintSpec {
            decimals: 9,
            token_2022: true,
            transfer_fee_bps: 150,
            non_transferable: true,
            permanent_delegate: true,
            transfer_hook: true,
            metadata: Some(("Name".into(), "SYM".into())),
        };
        let decoded = decode_mint(&encode_mint(&mint, &spec, 1)).unwrap();
        assert_eq!((decoded.transfer_fee_bps, decoded.decimals), (150, 9));
        assert!(decoded.non_transferable && decoded.has_transfer_hook);
        let account = TokenAccount { mint, owner: mint, amount: 1, native_reserve: None };
        let mut data = encode_token_account(&account, true, true);
        assert_eq!(data.len(), 182);
        add_withheld_fee(&mut data, 7);
        assert_eq!(u64_at(&data, 174), Some(7));
        assert_eq!(decode_token_account(&data), Some(account));
    }
}
