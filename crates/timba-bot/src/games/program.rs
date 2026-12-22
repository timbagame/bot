//! The Timba program on Solana: its accounts and instructions, for contract versions 0.2.0 and
//! 0.3.0.
//!
//! An account counts only when the program owns it. Reads of a game say `None` when the account
//! does not exist, which means that the game ended, and give an error when nobody knows.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID};
use timba_protocol::contracts::{
    self, ata, discriminators, find_game_token_pda, find_game_vault_pda, find_oracle_pda, CloseGameAccounts,
    ContractVersion, CreateGameAccounts, CreateGameArgs, GameAccount, GameTokenAccount, GameType, JoinGameAccounts,
    OracleAccount, RefundPlayerAccounts, PROGRAM_ID,
};
use timba_protocol::plans::create_associated_token_account_idempotent_instruction;
use timba_protocol::{AccountMeta, Address, Instruction};
use timba_runtime::solana::pool::RpcPool;
use timba_runtime::solana::rpc::{AccountInfo, RpcError};

use super::oracle::Commitment;
use crate::cache::Cache;
use crate::wallet::WalletError;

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

/// Why the program refuses a transaction, as far as its user has to know.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Full,
    Expired,
    AlreadyJoined,
    NotEnoughTokens,
}

impl Refusal {
    pub fn of(error: &WalletError) -> Option<Self> {
        // The numbers of the program start at 6000 on the wire.
        match error.program_error()? % 6_000 {
            1100 => Some(Self::Full),
            1104 => Some(Self::Expired),
            1200 => Some(Self::AlreadyJoined),
            1201 => Some(Self::NotEnoughTokens),
            _ => None,
        }
    }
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

    /// The SOL that has to stay in a wallet, so that the network keeps it.
    pub async fn wallet_reserve(&self) -> Result<u64, RpcError> {
        self.rpc.get_minimum_balance_for_rent_exemption(0).await
    }

    // -- instructions ---------------------------------------------------------

    /// Creates a game. The oracle signs too. Contract 0.2.0 has a vault for each token that it
    /// takes, and newer ones need [`open_vault`](Self::open_vault) first.
    pub fn create(&self, creator: &Address, terms: &GameTerms, commitment: &Commitment) -> Instruction {
        let accounts = CreateGameAccounts {
            game: commitment.game,
            creator: *creator,
            oracle_operator: commitment.operator,
            token_mint: terms.mint,
            creator_token_account: ata(creator, &terms.mint),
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
        contracts::create_game_instruction(self.version, &accounts, &args, &PROGRAM_ID)
    }

    /// Opens the account that holds the stakes of a token, when the contract does not have one
    /// for each token already.
    pub fn open_vault(&self, payer: &Address, mint: &Address) -> Option<Instruction> {
        let vault = find_game_vault_pda(mint, &PROGRAM_ID);
        let open = || {
            create_associated_token_account_idempotent_instruction(
                payer,
                &ata(&vault, mint),
                &vault,
                mint,
                &TOKEN_PROGRAM_ID,
            )
        };
        (!self.version.capabilities().game_token_account).then(open)
    }

    /// Joins a game. A private game also needs the signature of the operator.
    pub fn join(&self, game: &Address, player: &Address, mint: &Address, operator: Option<Address>) -> Instruction {
        let accounts = JoinGameAccounts {
            game: *game,
            player: *player,
            oracle_operator: operator,
            token_mint: *mint,
            player_token_account: ata(player, mint),
        };
        contracts::join_game_instruction(self.version, &accounts, &PROGRAM_ID)
    }

    /// Gives a player the stake back. The player or the creator of the game approves it.
    pub fn refund(&self, game: &Address, player: &Address, mint: &Address, authority: &Address) -> Instruction {
        let accounts = RefundPlayerAccounts {
            game: *game,
            player: *player,
            authority: *authority,
            token_mint: *mint,
            player_token_account: ata(player, mint),
        };
        contracts::refund_player_instruction(self.version, &accounts, &PROGRAM_ID)
    }

    /// Ends a coinflip without players or a giveaway without a winner. The creator gets the prize
    /// of the giveaway and the deposit back.
    pub fn close(&self, game: &Address, creator: &Address, mint: &Address) -> Instruction {
        let accounts = CloseGameAccounts {
            game: *game,
            creator: *creator,
            token_mint: *mint,
            creator_token_account: ata(creator, mint),
        };
        contracts::close_game_instruction(self.version, &accounts, &PROGRAM_ID)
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

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use timba_runtime::solana::Keypair;

    use super::super::testing::{table_with, Table, BUFFER, ONE, SOL, TIMBA};
    use super::*;
    use crate::wallet::{GameTransaction, Payment, WalletError};

    const BOTH: [ContractVersion; 2] = [ContractVersion::V0_2_0, ContractVersion::V0_3_0];

    fn terms(kind: GameType) -> GameTerms {
        GameTerms {
            kind,
            mint: TIMBA,
            amount: 5 * ONE,
            min_players: 2,
            max_players: 3,
            timeout_seconds: 600,
            is_private: false,
        }
    }

    /// Creates a game that the oracle signs, with the wallet of user 7.
    async fn create(table: &Table, terms: GameTerms) -> Address {
        let app = &table.test.app;
        let (games, creator) = (&app.games, app.wallet.signer(7).unwrap());
        let commitment = games.oracle.commit().await.unwrap();
        let mut instructions: Vec<_> = games.program.open_vault(&creator.address(), &TIMBA).into_iter().collect();
        instructions.push(games.program.create(&creator.address(), &terms, &commitment));
        let lifetime = app.wallet.blockhash().await.unwrap();
        let unsigned = GameTransaction::new(&creator, &instructions, lifetime).unwrap();
        let signed = games.oracle.sign_creation(&unsigned.wire()).await.unwrap();
        app.wallet.submit(&unsigned.finalize(&creator, &signed).unwrap()).await.unwrap();
        commitment.game
    }

    async fn pay(table: &Table, payer: &Arc<Keypair>, instruction: Instruction) -> Result<String, WalletError> {
        table.test.app.wallet.pay(&Payment::new("test", payer, vec![instruction])).await
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_goes_from_its_creation_to_a_refund_in_both_versions() {
        for version in BOTH {
            let table = table_with(version, |_| ());
            let (app, program) = (&table.test.app, &table.test.app.games.program);
            assert_eq!(program.version(), version);
            let (creator, player) = (table.user(7, SOL, 9 * ONE), table.user(8, SOL, 9 * ONE));
            assert_eq!(program.open_vault(&creator, &TIMBA).is_none(), version == ContractVersion::V0_2_0);
            let address = create(&table, terms(GameType::Coinflip)).await;
            let game = program.game(&address).await.unwrap().unwrap();
            assert_eq!((game.creator, game.ticket_amount, game.token_mint), (creator, 5 * ONE, TIMBA));
            assert_eq!((game.min_tickets, game.max_tickets, game.timeout, game.is_private), (2, 3, 600, false));
            assert_eq!(program.game_deposit(3).await.unwrap(), table.sol(&address));
            assert_eq!(program.wallet_reserve().await.unwrap(), parity::chain::programs::rent(0));

            let (owner, other) = (app.wallet.signer(7).unwrap(), app.wallet.signer(8).unwrap());
            pay(&table, &other, program.join(&address, &player, &TIMBA, None)).await.unwrap();
            assert_eq!(table.tokens(&player, &TIMBA), 4 * ONE);
            assert_eq!(program.game(&address).await.unwrap().unwrap().participants, [player]);

            table.wait(Duration::from_secs(600)).await;
            // The creator approves the refund of somebody else.
            pay(&table, &owner, program.refund(&address, &player, &TIMBA, &creator)).await.unwrap();
            assert_eq!(table.tokens(&player, &TIMBA), 9 * ONE);
            pay(&table, &owner, program.close(&address, &creator, &TIMBA)).await.unwrap();
            assert_eq!(program.game(&address).await.unwrap(), None);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_private_game_needs_the_operator_and_a_giveaway_closes_with_players() {
        for version in BOTH {
            let table = table_with(version, |_| ());
            let (app, program) = (&table.test.app, &table.test.app.games.program);
            let (creator, player) = (table.user(7, SOL, 9 * ONE), table.user(8, SOL, 0));
            let address = create(&table, GameTerms { is_private: true, ..terms(GameType::Giveaway) }).await;
            assert_eq!(table.tokens(&creator, &TIMBA), 4 * ONE, "the prize is in the game");

            let signer = app.wallet.signer(8).unwrap();
            let alone = pay(&table, &signer, program.join(&address, &player, &TIMBA, None)).await.unwrap_err();
            assert_eq!(alone.program_error(), Some(1205));
            let operator = app.wallet.oracle_operator().unwrap();
            let join = program.join(&address, &player, &TIMBA, Some(operator.address()));
            let join = Payment::new("test", &signer, vec![join]).cosigned_by(&operator);
            app.wallet.pay(&join).await.unwrap();
            assert_eq!(program.game(&address).await.unwrap().unwrap().participants, [player]);

            table.wait(Duration::from_secs(600)).await;
            let owner = app.wallet.signer(7).unwrap();
            pay(&table, &owner, program.close(&address, &creator, &TIMBA)).await.unwrap();
            assert_eq!(table.tokens(&creator, &TIMBA), 9 * ONE);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_collects_the_fee_of_the_first_version() {
        let table = table_with(ContractVersion::V0_2_0, |_| ());
        let (app, program) = (&table.test.app, &table.test.app.games.program);
        table.user(7, SOL, 9 * ONE);
        let address = create(&table, GameTerms { min_players: 2, max_players: 2, ..terms(GameType::Coinflip) }).await;
        for id in [8, 9] {
            let player = table.user(id, SOL, 9 * ONE);
            pay(&table, &app.wallet.signer(id).unwrap(), program.join(&address, &player, &TIMBA, None)).await.unwrap();
        }
        table.chain().settle(&address).unwrap();
        let token = program.game_token(&TIMBA).await.unwrap().unwrap();
        assert_eq!((token.min_amount, token.fee_amount, token.enabled), (ONE, ONE / 5, true));
        let operator = app.wallet.oracle_operator().unwrap();
        let seat = ata(&operator.address(), &TIMBA);
        pay(&table, &operator, program.withdraw_fee(&TIMBA, &operator.address(), &seat)).await.unwrap();
        assert_eq!(table.tokens(&operator.address(), &TIMBA), ONE / 5);
        assert_eq!(program.game_tokens().await.unwrap().len(), 2);
        assert_eq!(program.game_token(&Address([9; 32])).await.unwrap(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn lists_every_game_that_it_can_read() {
        let table = table_with(ContractVersion::V0_2_0, |_| ());
        let program = &table.test.app.games.program;
        table.user(7, SOL, 90 * ONE);
        let (first, second) =
            (create(&table, terms(GameType::Coinflip)).await, create(&table, terms(GameType::Giveaway)).await);
        let missing = Address([9; 32]);
        // Lamports at the address of a game that ended.
        table.chain().ledger.put_wallet(missing, 5);
        assert_eq!(program.game(&missing).await.unwrap(), None);
        table.chain().ledger.accounts.get_mut(&second).unwrap().data.truncate(60);

        let games = program.all_games().await.unwrap();
        assert_eq!(games.iter().map(|(address, _)| *address).collect::<Vec<_>>(), [first]);
        let games = program.games(&[first, missing, second]).await.unwrap();
        assert_eq!(games[0].as_ref().unwrap().as_ref().unwrap().game_type, GameType::Coinflip);
        assert_eq!(games[1], Ok(None));
        assert!(games[2].is_err(), "a broken account is not a missing one");
        assert!(program.game(&second).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn remembers_the_rules_of_the_oracle() {
        let table = table_with(ContractVersion::V0_2_0, |_| ());
        let program = &table.test.app.games.program;
        assert_eq!((program.max_players(), program.buffer_seconds()), (100, 86_400), "before the first read");
        assert_eq!(program.rules().await.unwrap().max_tickets, 40);
        assert_eq!((program.max_players(), program.buffer_seconds()), (40, BUFFER));

        let changed = OracleAccount { max_tickets: 0, fee_percentage: 3, ..table.chain().settings.clone() };
        table.chain().ledger.put_oracle(&changed);
        assert_eq!(program.rules().await.unwrap().fee_percentage, 2);
        assert_eq!(program.oracle().await.unwrap().fee_percentage, 3);
        assert_eq!(program.rules().await.unwrap().fee_percentage, 3);
        assert_eq!(program.max_players(), 100, "0 is no limit");
        table.chain().ledger.accounts.remove(&program.oracle_address());
        assert!(program.oracle().await.is_err());
        table.wait(Duration::from_secs(590)).await;
        assert_eq!(program.rules().await.unwrap().fee_percentage, 3, "known for 10 minutes");
        table.wait(Duration::from_secs(10)).await;
        assert!(program.rules().await.is_err());
        assert_eq!(program.buffer_seconds(), BUFFER, "the last known value");
    }
}
