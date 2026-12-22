//! The SOL that pays for the accounts of the contract. It comes back when they close.

use timba_protocol::contracts::{find_game_vault_pda, ContractVersion, PROGRAM_ID};
use timba_protocol::Address;
use timba_runtime::solana::rpc::AccountInfo;
use timba_runtime::solana::token::{TokenAccount, TokenProgram, TOKEN_PROGRAM_ID};
use timba_runtime::warn;

use crate::app::App;

const LOADER_ID: Address = Address::from_static("BPFLoaderUpgradeab1e11111111111111111111111");
/// The first bytes of an account of the loader that is a program.
const PROGRAM_TAG: [u8; 4] = [2, 0, 0, 0];
/// What the accounts held on mainnet, for when nobody can read them.
const LAST_KNOWN: u64 = 2_437_788_720;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Deposits {
    pub lamports: u64,
    pub estimated: bool,
}

pub async fn deposits(app: &App) -> Deposits {
    match read(app).await {
        Ok(lamports) => Deposits { lamports, estimated: false },
        Err(error) => {
            warn!("Unable to load live contract capital; using fallback: {error:#}");
            Deposits { lamports: LAST_KNOWN, estimated: true }
        }
    }
}

struct Expected {
    address: Address,
    owner: Address,
    /// Only a vault that no game used yet can be missing.
    required: bool,
}

async fn read(app: &App) -> anyhow::Result<u64> {
    let (rpc, contract) = (app.wallet.rpc(), &app.games.program);
    let program = rpc.get_account_info(&PROGRAM_ID).await?;
    let code = program.as_ref().and_then(code_address);
    let code = code.ok_or_else(|| anyhow::anyhow!("The program account has another layout"))?;
    let required = |address, owner| Expected { address, owner, required: true };
    let mut expected = vec![
        required(PROGRAM_ID, LOADER_ID),
        required(code, LOADER_ID),
        required(contract.oracle_address(), PROGRAM_ID),
    ];
    let has_token_accounts = contract.version() == ContractVersion::V0_2_0;
    let mints: Vec<Address> = if has_token_accounts {
        let tokens = contract.game_tokens().await?;
        expected.extend(tokens.iter().map(|(address, _)| required(*address, PROGRAM_ID)));
        tokens.into_iter().map(|(_, token)| token.token_mint).collect()
    } else {
        let policies = app.games.oracle.token_policies().await.map_err(|problem| anyhow::anyhow!(problem.text()))?;
        policies.iter().map(|policy| policy.mint.parse()).collect::<Result<_, _>>()?
    };
    expected.extend(mints.iter().map(|mint| Expected {
        address: TokenProgram::Token.account_of(&find_game_vault_pda(mint, &PROGRAM_ID), mint),
        owner: TOKEN_PROGRAM_ID,
        required: has_token_accounts,
    }));

    let addresses: Vec<Address> = expected.iter().map(|expected| expected.address).collect();
    let accounts = rpc.get_multiple_accounts(&addresses).await?;
    let mut total: u64 = 0;
    for (expected, account) in expected.iter().zip(accounts) {
        match account {
            None if !expected.required => {}
            Some(account) if account.owner == expected.owner => {
                let deposit = deposit(&account);
                total = total.checked_add(deposit).ok_or_else(|| anyhow::anyhow!("The deposits are too large"))?;
            }
            _ => anyhow::bail!("Unable to verify contract account {}", expected.address),
        }
    }
    Ok(total)
}

/// Where the loader keeps the code of a program.
fn code_address(program: &AccountInfo) -> Option<Address> {
    let address = program.data.strip_prefix(&PROGRAM_TAG).filter(|_| program.owner == LOADER_ID)?;
    Some(Address::new(*address.first_chunk()?))
}

/// The lamports that pay for the account. A vault of wrapped SOL also holds the stakes of players.
fn deposit(account: &AccountInfo) -> u64 {
    let wrapped = TokenAccount::decode(account).ok().and_then(|token| token.rent_reserve);
    wrapped.unwrap_or(account.lamports)
}
