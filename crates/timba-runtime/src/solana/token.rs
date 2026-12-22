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

/// The extensions of a Token-2022 account, as their kind and their value.
fn read_extensions(data: &[u8]) -> Result<Vec<(u16, &[u8])>, DecodeError> {
    let mut extensions = Vec::new();
    let mut reader = Reader::new(data);
    // The program leaves less than one header, or a zero type, after the last extension.
    while reader.remaining() >= 4 {
        let kind = u16::from_le_bytes(reader.array()?);
        let length = u16::from_le_bytes(reader.array()?);
        if kind == 0 {
            break;
        }
        extensions.push((kind, reader.bytes(usize::from(length))?));
    }
    Ok(extensions)
}

/// Whether its owner can close a token account: it holds no tokens, and no fees of transfers wait
/// in it.
pub fn is_empty(account: &AccountInfo) -> bool {
    let read = |account| {
        let token = TokenAccount::decode(account)?;
        let extensions = split(token.program, &account.data, TOKEN_ACCOUNT_BYTES, TYPE_ACCOUNT)?;
        let has_fees =
            |(kind, value): &(u16, &[u8])| *kind == TRANSFER_FEE_AMOUNT && value.iter().any(|byte| *byte != 0);
        Ok::<_, DecodeError>(token.amount == 0 && !read_extensions(extensions)?.iter().any(has_fees))
    };
    read(account).unwrap_or(false)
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
    /// Transfers call another program, which needs accounts of its own. False for a mint that
    /// only reserves room for a hook, as many popular tokens do. Those transfer normally.
    pub transfer_hook: bool,
    /// The fee that applies from the next change on, in hundredths of a percent.
    pub transfer_fee_bps: Option<u16>,
    pub non_transferable: bool,
    /// The state of a new token account.
    pub default_state: Option<AccountState>,
}

const TRANSFER_FEE_CONFIG: u16 = 1;
const TRANSFER_FEE_AMOUNT: u16 = 2;
const DEFAULT_ACCOUNT_STATE: u16 = 6;
const NON_TRANSFERABLE: u16 = 9;
const PERMANENT_DELEGATE: u16 = 12;
const TRANSFER_HOOK: u16 = 14;
/// How extensions write that an address is not set.
const NO_ADDRESS: Address = Address([0; 32]);
/// The basis points of the newer fee end the fee configuration.
const NEWER_FEE_BPS_OFFSET: usize = 106;

impl MintExtensions {
    fn decode(data: &[u8]) -> Result<Self, DecodeError> {
        let mut extensions = Self::default();
        for (kind, value) in read_extensions(data)? {
            let mut value = Reader::new(value);
            match kind {
                TRANSFER_FEE_CONFIG => {
                    value.bytes(NEWER_FEE_BPS_OFFSET)?;
                    extensions.transfer_fee_bps = Some(u16::from_le_bytes(value.array()?));
                }
                DEFAULT_ACCOUNT_STATE => extensions.default_state = Some(AccountState::decode(value.u8()?)?),
                NON_TRANSFERABLE => extensions.non_transferable = true,
                PERMANENT_DELEGATE => extensions.permanent_delegate = true,
                TRANSFER_HOOK => {
                    let _authority = value.address()?;
                    extensions.transfer_hook = value.address()? != NO_ADDRESS;
                }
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

#[cfg(test)]
mod tests {
    use base64::Engine;
    use proptest::prelude::*;
    use serde_json::{json, Value};

    use super::super::rpc::testing::mainnet;
    use super::*;

    fn account(program: Address, data: Vec<u8>) -> AccountInfo {
        AccountInfo { lamports: 1, owner: program, data, executable: false }
    }

    fn text(address: Option<Address>) -> Option<String> {
        address.map(|address| address.to_base58())
    }

    fn state(state: AccountState) -> u8 {
        match state {
            AccountState::Uninitialized => 0,
            AccountState::Initialized => 1,
            AccountState::Frozen => 2,
        }
    }

    fn describe_mint(mint: &Mint) -> Value {
        json!({
            "mintAuthority": text(mint.mint_authority),
            "supply": mint.supply.to_string(),
            "decimals": mint.decimals,
            "initialized": mint.initialized,
            "freezeAuthority": text(mint.freeze_authority),
            "permanentDelegate": mint.extensions.permanent_delegate,
            "transferHook": mint.extensions.transfer_hook,
            "transferFee": mint.extensions.transfer_fee_bps,
            "nonTransferable": mint.extensions.non_transferable,
            "defaultState": mint.extensions.default_state.map(state),
        })
    }

    fn describe_balance(account: &TokenAccount) -> Value {
        json!({
            "mint": account.mint.to_base58(),
            "owner": account.owner.to_base58(),
            "amount": account.amount.to_string(),
            "delegate": text(account.delegate),
            "state": state(account.state),
            "rentReserve": account.rent_reserve.map(|reserve| reserve.to_string()),
            "delegatedAmount": account.delegated_amount.to_string(),
            "closeAuthority": text(account.close_authority),
        })
    }

    /// The accounts of one list of `token-accounts.json` with what TypeScript read in them.
    fn recorded(list: &str) -> Vec<(AccountInfo, Value)> {
        let file: Value = serde_json::from_str(include_str!("../../fixtures/solana/token-accounts.json")).unwrap();
        let read = |case: &Value| {
            let data = base64::engine::general_purpose::STANDARD.decode(case["data"].as_str().unwrap()).unwrap();
            (account(Address::parse(case["program"].as_str().unwrap()).unwrap(), data), case["expected"].clone())
        };
        file[list].as_array().unwrap().iter().map(read).collect()
    }

    #[test]
    fn mints_read_the_same_as_in_typescript() {
        let cases = recorded("mints");
        assert_eq!(cases.len(), 26);
        for (account, expected) in cases {
            let mint = Mint::decode(&account).unwrap();
            assert_eq!(describe_mint(&mint), expected);
            assert_eq!(mint.program.id(), account.owner);
            assert!(TokenAccount::decode(&account).is_err(), "a mint is not a balance");
        }
    }

    #[test]
    fn balances_read_the_same_as_in_typescript() {
        let cases = recorded("balances");
        assert_eq!(cases.len(), 21);
        for (account, expected) in cases {
            let balance = TokenAccount::decode(&account).unwrap();
            assert_eq!(describe_balance(&balance), expected);
            assert_eq!(balance.program.id(), account.owner);
            // TypeScript reads a balance as a mint with wrong numbers.
            assert!(Mint::decode(&account).is_err(), "a balance is not a mint");
        }
    }

    #[test]
    fn real_accounts_read_the_same_as_in_typescript() {
        let mints: Vec<_> = mainnet("mint").collect();
        let balances: Vec<_> = mainnet("balance").collect();
        assert_eq!((mints.len(), balances.len()), (5, 3));
        for (sample, account, expected) in mints {
            assert_eq!(describe_mint(&Mint::decode(&account).unwrap()), expected, "{}", sample["name"]);
        }
        for (sample, account, expected) in balances {
            assert_eq!(describe_balance(&TokenAccount::decode(&account).unwrap()), expected, "{}", sample["name"]);
        }
    }

    #[test]
    fn programs_are_known_by_their_address() {
        for program in [TokenProgram::Token, TokenProgram::Token2022] {
            assert_eq!(TokenProgram::of(&program.id()), Some(program));
        }
        assert_eq!(TokenProgram::of(&Address([1; 32])), None);
        let stranger = account(Address([1; 32]), vec![0; MINT_BYTES]);
        assert!(Mint::decode(&stranger).unwrap_err().to_string().contains("not by a token program"));
        assert!(TokenAccount::decode(&stranger).is_err());
    }

    fn extended(kind: u8, extensions: &[u8]) -> Vec<u8> {
        let mut data = vec![0; ACCOUNT_TYPE_OFFSET];
        data.push(kind);
        data.extend(extensions);
        data
    }

    #[test]
    fn sizes_and_markers_tell_accounts_apart() {
        let mint = |program, data| Mint::decode(&account(program, data));
        let balance = |program, data| TokenAccount::decode(&account(program, data));
        assert!(mint(TOKEN_2022_PROGRAM_ID, extended(TYPE_MINT, &[])).is_ok());
        assert!(balance(TOKEN_2022_PROGRAM_ID, extended(TYPE_ACCOUNT, &[])).is_ok());
        // Only Token-2022 has extensions.
        assert!(mint(TOKEN_PROGRAM_ID, extended(TYPE_MINT, &[])).is_err());
        for (data, name) in [
            (extended(TYPE_ACCOUNT, &[]), "a balance"),
            (vec![1; MULTISIG_BYTES], "a multisig"),
            (vec![0; MINT_BYTES - 1], "too short"),
            (vec![0; MINT_BYTES + 1], "between the sizes"),
            (Vec::new(), "empty"),
        ] {
            let error = mint(TOKEN_2022_PROGRAM_ID, data).unwrap_err();
            assert!(error.to_string().contains("Not a token mint account"), "{name}: {error}");
        }
        let error = balance(TOKEN_2022_PROGRAM_ID, vec![2; MULTISIG_BYTES]).unwrap_err();
        assert!(error.to_string().contains("Not a token balance account"), "{error}");
        let mut unknown = vec![0; TOKEN_ACCOUNT_BYTES];
        unknown[108] = 3;
        assert!(balance(TOKEN_PROGRAM_ID, unknown).unwrap_err().to_string().contains("Unknown token account state 3"));
    }

    #[test]
    fn an_empty_account_holds_no_tokens_and_no_fees() {
        let extended = |extensions: &[u8]| account(TOKEN_2022_PROGRAM_ID, extended(TYPE_ACCOUNT, extensions));
        for (account, expected) in [
            (account(TOKEN_PROGRAM_ID, vec![0; TOKEN_ACCOUNT_BYTES]), true),
            (extended(&[]), true),
            // Its owner cannot change, and it never got a fee.
            (extended(&[7, 0, 0, 0, 2, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]), true),
            (extended(&[7, 0, 0, 0, 2, 0, 8, 0, 0, 1, 0, 0, 0, 0, 0, 0]), false),
            (extended(&[3, 0, 1, 0, 1]), true),
            (extended(&[2, 0, 8, 0, 0]), false),
            (account(Address([1; 32]), vec![0; TOKEN_ACCOUNT_BYTES]), false),
        ] {
            assert_eq!(is_empty(&account), expected, "{account:?}");
        }
        let mut data = vec![0; TOKEN_ACCOUNT_BYTES];
        data[64] = 1;
        assert!(!is_empty(&account(TOKEN_PROGRAM_ID, data)));
    }

    #[test]
    fn extensions_end_where_the_program_stops_writing() {
        let decode = |bytes: &[u8]| {
            Mint::decode(&account(TOKEN_2022_PROGRAM_ID, extended(TYPE_MINT, bytes))).map(|mint| mint.extensions)
        };
        let stuck = MintExtensions { non_transferable: true, ..MintExtensions::default() };
        for bytes in [
            &[9, 0, 0, 0][..],
            // An extension that this bot does not know, before the one it knows.
            &[0xff, 1, 1, 0, 7, 9, 0, 0, 0],
            // Room for less than one more header.
            &[9, 0, 0, 0, 12, 0, 0],
            // Room that was never written.
            &[9, 0, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0],
        ] {
            assert_eq!(decode(bytes), Ok(stuck.clone()), "{bytes:?}");
        }
        for bytes in [&[9, 0, 1, 0][..], &[6, 0, 0, 0], &[6, 0, 1, 0, 3], &[14, 0, 2, 0, 1, 1], &[1, 0, 1, 0, 1]] {
            assert!(decode(bytes).is_err(), "{bytes:?}");
        }
    }

    proptest! {
        #[test]
        fn any_bytes_are_safe(data in proptest::collection::vec(any::<u8>(), 0..400), kind in 0u8..3) {
            for program in [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] {
                let _ = Mint::decode(&account(program, extended(kind, &data)));
                let _ = TokenAccount::decode(&account(program, extended(kind, &data)));
                let _ = is_empty(&account(program, extended(kind, &data)));
                let _ = Mint::decode(&account(program, data.clone()));
                let _ = TokenAccount::decode(&account(program, data.clone()));
            }
            let _ = MintExtensions::decode(&data);
        }

        #[test]
        fn changed_and_cut_accounts_are_safe(case in 0usize..47, at in any::<prop::sample::Index>(), value: u8, cut: bool) {
            let (mut account, _) = [recorded("mints"), recorded("balances")].concat().swap_remove(case);
            let at = at.index(account.data.len());
            if cut { account.data.truncate(at) } else { account.data[at] = value }
            let _ = Mint::decode(&account);
            let _ = TokenAccount::decode(&account);
        }
    }
}
