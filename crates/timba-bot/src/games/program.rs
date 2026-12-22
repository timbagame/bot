//! The Timba program on Solana: its accounts and instructions, for contract versions 0.2.0 and
//! 0.3.0.
//!
//! An account counts only when the program owns it. Reads of a game say `None` when the account
//! does not exist, which means that the game ended, and give an error when nobody knows.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID};
use timba_protocol::contracts::{
    self, ata, discriminators, find_game_token_pda, find_game_vault_pda, find_oracle_pda, ContractVersion,
    CreateGameAccounts, CreateGameArgs, GameAccount, GameTokenAccount, GameType, JoinGameAccounts, OracleAccount,
    PROGRAM_ID,
};
use timba_protocol::plans::{create_associated_token_account_idempotent_instruction, ContractAdapter};
use timba_protocol::plans::{GameInstructionInput, PlanError};
use timba_protocol::{AccountMeta, Address, Instruction};
use timba_runtime::solana::pool::RpcPool;
use timba_runtime::solana::rpc::{AccountInfo, RpcError};

use super::oracle::Commitment;
use crate::cache::Cache;

/// The first 8 bytes of sha256("global:withdraw_token_fee"), which only contract 0.2.0 has.
const WITHDRAW_TOKEN_FEE: [u8; 8] = [52, 183, 125, 234, 165, 30, 67, 19];
/// A game account without the list of its players.
const GAME_SIZE: usize = 126;
/// The contract keeps the rules of the oracle account for a long time.
const RULES_LIFE: Duration = Duration::from_secs(10 * 60);

/// The rules of the oracle account until the first read.
const DEFAULT_MAX_PLAYERS: u32 = 100;
const DEFAULT_BUFFER_SECONDS: u64 = 86_400;

/// The bytes of a game account with room for `max_players`. The creator pays its rent.
pub fn game_size(max_players: u32) -> usize {
    GAME_SIZE + 4 + 32 * max_players as usize
}

/// What the creator of a game chooses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GameTerms {
    pub kind: GameType,
    pub mint: Address,
    /// The stake of each player, or the prize of a giveaway, in base units.
    pub amount: u64,
    pub min_players: u32,
    pub max_players: u32,
    pub timeout_seconds: u64,
    /// Only players that the operator approves can join.
    pub is_private: bool,
}

pub struct Program {
    rpc: Arc<RpcPool>,
    version: ContractVersion,
    rules: Cache<(), OracleAccount>,
}

/// Decodes an account of the program. `None` for an address without one.
fn read<T>(
    account: Option<AccountInfo>,
    decode: fn(&[u8]) -> Result<T, timba_protocol::codec::DecodeError>,
) -> Result<Option<T>, RpcError> {
    // Anyone can send lamports to the address of a game, which then belongs to the system program.
    let Some(account) = account.filter(|account| account.owner == PROGRAM_ID) else { return Ok(None) };
    decode(&account.data).map(Some).map_err(|error| RpcError::decode(error.to_string()))
}

impl Program {
    pub fn new(rpc: Arc<RpcPool>, version: ContractVersion) -> Self {
        Self { rpc, version, rules: Cache::new(1) }
    }

    pub fn version(&self) -> ContractVersion {
        self.version
    }

    /// The address of the oracle account.
    pub fn oracle_address(&self) -> Address {
        find_oracle_pda(&PROGRAM_ID)
    }

    // -- accounts -------------------------------------------------------------

    /// The oracle account, read now: the operator, the fee and the limits of new games.
    pub async fn oracle(&self) -> Result<OracleAccount, RpcError> {
        let account = read(self.rpc.get_account_info(&self.oracle_address()).await?, OracleAccount::decode)?;
        let rules = account.ok_or_else(|| RpcError::decode("the program has no oracle account"))?;
        self.rules.put((), rules.clone(), RULES_LIFE);
        Ok(rules)
    }

    /// The oracle account, at most 10 minutes old.
    pub async fn rules(&self) -> Result<OracleAccount, RpcError> {
        match self.rules.get(&()) {
            Some(rules) => Ok(rules),
            None => self.oracle().await,
        }
    }

    /// The most players of a game, from the last read of the oracle account. For menus that
    /// cannot wait.
    pub fn max_players(&self) -> u32 {
        let known = self.rules.stale(&()).map(|rules| rules.max_tickets);
        known.filter(|players| *players > 0).unwrap_or(DEFAULT_MAX_PLAYERS)
    }

    /// The seconds after the end of a game in which only the oracle can finish it, from the last
    /// read of the oracle account.
    pub fn buffer_seconds(&self) -> u64 {
        self.rules.stale(&()).map_or(DEFAULT_BUFFER_SECONDS, |rules| rules.oracle_buffer_time)
    }

    /// A game, or `None` when it ended: the winner got the pot, or its creator closed it.
    pub async fn game(&self, address: &Address) -> Result<Option<GameAccount>, RpcError> {
        read(self.rpc.get_account_info(address).await?, GameAccount::decode)
    }

    /// The games in the order of `addresses`, in requests of up to 100. An account that cannot be
    /// decoded is an error of that game only.
    pub async fn games(&self, addresses: &[Address]) -> Result<Vec<Result<Option<GameAccount>, RpcError>>, RpcError> {
        let accounts = self.rpc.get_multiple_accounts(addresses).await?;
        Ok(accounts.into_iter().map(|account| read(account, GameAccount::decode)).collect())
    }

    /// Every game that is not finished, also those that other apps created.
    pub async fn all_games(&self) -> Result<Vec<(Address, GameAccount)>, RpcError> {
        self.all(&discriminators::GAME_ACCOUNT, GameAccount::decode).await
    }

    /// The minimum and the collected fees of a token. Only contract 0.2.0 has these accounts.
    pub async fn game_token(&self, mint: &Address) -> Result<Option<GameTokenAccount>, RpcError> {
        read(self.rpc.get_account_info(&find_game_token_pda(mint, &PROGRAM_ID)).await?, GameTokenAccount::decode)
    }

    pub async fn game_tokens(&self) -> Result<Vec<(Address, GameTokenAccount)>, RpcError> {
        self.all(&discriminators::GAME_TOKEN_ACCOUNT, GameTokenAccount::decode).await
    }

    async fn all<T>(
        &self,
        discriminator: &[u8],
        decode: fn(&[u8]) -> Result<T, timba_protocol::codec::DecodeError>,
    ) -> Result<Vec<(Address, T)>, RpcError> {
        let accounts = self.rpc.get_program_accounts(&PROGRAM_ID, discriminator).await?;
        let found = accounts.into_iter().filter_map(|(address, account)| match read(Some(account), decode) {
            Ok(value) => Some((address, value?)),
            Err(error) => {
                timba_runtime::warn!("The account {address} of the program is not readable: {error}");
                None
            }
        });
        Ok(found.collect())
    }

    /// The SOL that a creator puts in the account of a new game. It comes back with the end.
    pub async fn game_deposit(&self, max_players: u32) -> Result<u64, RpcError> {
        self.rpc.get_minimum_balance_for_rent_exemption(game_size(max_players)).await
    }

    // -- instructions ---------------------------------------------------------

    fn adapter(&self) -> ContractAdapter {
        ContractAdapter::new(self.version, PROGRAM_ID)
    }

    /// Creates a game. The creator of a coinflip joins it in the same transaction. The oracle
    /// signs too.
    pub fn create(
        &self,
        creator: &Address,
        terms: &GameTerms,
        commitment: &Commitment,
    ) -> Result<Vec<Instruction>, PlanError> {
        let (mint, vault) = (terms.mint, find_game_vault_pda(&terms.mint, &PROGRAM_ID));
        let accounts = CreateGameAccounts {
            game: commitment.game,
            creator: *creator,
            oracle_operator: commitment.operator,
            token_mint: mint,
            creator_token_account: ata(creator, &mint),
        };
        let args = CreateGameArgs {
            game_type: terms.kind,
            amount: terms.amount,
            max_tickets: terms.max_players,
            min_tickets: terms.min_players,
            timeout: terms.timeout_seconds,
            is_private: terms.is_private,
            random_hash: commitment.random_hash,
        };
        let mut instructions = Vec::new();
        if !self.version.capabilities().game_token_account {
            // Contract 0.2.0 has a vault for each token that it takes. Newer ones need it here.
            instructions.push(create_associated_token_account_idempotent_instruction(
                creator,
                &ata(&vault, &mint),
                &vault,
                &mint,
                &TOKEN_PROGRAM_ID,
            ));
        }
        instructions.push(contracts::create_game_instruction(self.version, &accounts, &args, &PROGRAM_ID));
        if terms.kind == GameType::Coinflip {
            let operator = terms.is_private.then_some(commitment.operator);
            instructions.extend(self.join(&commitment.game, creator, &mint, operator));
        }
        Ok(instructions)
    }

    /// Joins a game. A private game also needs the signature of the operator.
    pub fn join(
        &self,
        game: &Address,
        player: &Address,
        mint: &Address,
        operator: Option<Address>,
    ) -> [Instruction; 2] {
        let player_token_account = ata(player, mint);
        let accounts = JoinGameAccounts {
            game: *game,
            player: *player,
            oracle_operator: operator,
            token_mint: *mint,
            player_token_account,
        };
        [
            create_associated_token_account_idempotent_instruction(
                player,
                &player_token_account,
                player,
                mint,
                &TOKEN_PROGRAM_ID,
            ),
            contracts::join_game_instruction(self.version, &accounts, &PROGRAM_ID),
        ]
    }

    /// Gives a player the stake back. The player or the creator of the game approves it.
    pub fn refund(
        &self,
        game: &Address,
        player: &Address,
        mint: &Address,
        authority: &Address,
    ) -> Result<Vec<Instruction>, PlanError> {
        let input = GameInstructionInput {
            game: *game,
            player: *player,
            token_mint: *mint,
            token_amount: None,
            authority: Some(*authority),
        };
        Ok(self.adapter().build_refund_plan(&input)?.instructions)
    }

    /// Ends a game without players, and a giveaway without a winner. The creator gets the prize
    /// of the giveaway and the deposit back.
    pub fn close(&self, game: &Address, creator: &Address, mint: &Address) -> Result<Vec<Instruction>, PlanError> {
        Ok(self.adapter().build_close_plan(game, creator, mint)?.instructions)
    }

    /// Moves the collected fees of a token to an account of the operator. Only for contract
    /// 0.2.0: newer ones pay the fee when a game ends.
    pub fn withdraw_fee(&self, mint: &Address, operator: &Address, to: &Address) -> Instruction {
        let vault = find_game_vault_pda(mint, &PROGRAM_ID);
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::readonly(*mint),
                AccountMeta::writable(find_game_token_pda(mint, &PROGRAM_ID)),
                AccountMeta::readonly(vault),
                AccountMeta::writable(ata(&vault, mint)),
                AccountMeta::readonly(TOKEN_PROGRAM_ID),
                AccountMeta::readonly(ASSOCIATED_TOKEN_PROGRAM_ID),
                AccountMeta::readonly(self.oracle_address()),
                AccountMeta::readonly_signer(*operator),
                AccountMeta::writable(*to),
            ],
            data: WITHDRAW_TOKEN_FEE.to_vec(),
        }
    }
}
