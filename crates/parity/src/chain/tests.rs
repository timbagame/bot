//! The money rules of the fake chain: what lands, what fails, and who has the money after it.

use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use timba_protocol::contracts::{
    ata, close_game_instruction, complete_game_instruction, create_game_instruction, find_game_pda,
    find_game_vault_pda, join_game_instruction, refund_player_instruction, CloseGameAccounts, CompleteGameInput,
    CreateGameAccounts, CreateGameArgs, GameAccount, GameType, JoinGameAccounts, OracleAccount, RefundPlayerAccounts,
    PROGRAM_ID,
};
use timba_protocol::plans::transfer_sol_instruction;
use timba_protocol::randomness::calculate_winner;
use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::{Address, ContractVersion, Instruction};

use super::ledger::{Ledger, TransactionError};
use super::message::ParsedTransaction;
use super::programs::{rent, ProgramError};
use super::token::{decode_token_account, MintSpec};
use crate::cast::{address_of, made_up_key};

const START_MS: u64 = 1_800_000_000_000;
const SOL: u64 = 1_000_000_000;
const COIN: u64 = 1_000_000;
const STAKE: u64 = 10 * COIN;
const SECRET: [u8; 32] = [42; 32];
const BOTH: [ContractVersion; 2] = [ContractVersion::V0_2_0, ContractVersion::V0_3_0];

struct Table {
    ledger: Ledger,
    now_ms: u64,
    mint: Address,
    ana: SigningKey,
    beto: SigningKey,
    operator: SigningKey,
    game: Address,
}

impl Table {
    fn new(version: ContractVersion) -> Self {
        let [ana, beto, operator] = ["ana", "beto", "operator"].map(made_up_key);
        let mut ledger = Ledger::new(version, START_MS).unwrap();
        let mint = Address([5; 32]);
        ledger.put_oracle(&OracleAccount {
            operator: address_of(&operator),
            fee_percentage: 2,
            oracle_buffer_time: 3_600,
            max_tickets: 100,
            max_timeout: 86_400,
            min_timeout: 60,
        });
        ledger.put_mint(mint, &MintSpec { decimals: 6, ..Default::default() });
        for key in [&ana, &beto, &operator] {
            ledger.put_wallet(address_of(key), SOL);
            ledger.put_tokens(&address_of(key), &mint, 100 * COIN).unwrap();
        }
        ledger.put_game_token(&mint, COIN, true).unwrap();
        let hash: [u8; 32] = Sha256::digest(SECRET).into();
        Self { ledger, now_ms: START_MS, mint, ana, beto, operator, game: find_game_pda(&hash, &PROGRAM_ID) }
    }

    fn signed(&mut self, signers: &[&SigningKey], instructions: &[Instruction]) -> ParsedTransaction {
        let (blockhash, _) = self.ledger.latest_blockhash(self.now_ms);
        let message = LegacyMessage::compile(&address_of(signers[0]), &Address(blockhash), instructions).unwrap();
        let mut transaction = Transaction::from_message(&message);
        for key in signers {
            let signature = key.sign(&transaction.message_bytes).to_bytes();
            transaction.set_signature(&address_of(key), signature).unwrap();
        }
        ParsedTransaction::parse(&transaction.encode()).unwrap()
    }

    /// Lands a transaction and returns its error.
    fn send(&mut self, signers: &[&SigningKey], instruction: Instruction) -> Option<TransactionError> {
        let transaction = self.signed(signers, &[instruction]);
        self.ledger.land(&transaction, self.now_ms, None).unwrap().execution.error.clone()
    }

    fn tokens(&self, owner: &Address) -> u64 {
        self.ledger
            .accounts
            .get(&ata(owner, &self.mint))
            .and_then(|account| decode_token_account(&account.data))
            .map_or(0, |account| account.amount)
    }

    fn lamports(&self, key: &SigningKey) -> u64 {
        self.ledger.accounts.get(&address_of(key)).map_or(0, |account| account.lamports)
    }

    fn vault(&self) -> u64 {
        self.tokens(&find_game_vault_pda(&self.mint, &PROGRAM_ID))
    }

    fn create(&mut self, amount: u64) -> Option<TransactionError> {
        let (ana, operator) = (self.ana.clone(), self.operator.clone());
        let creator = address_of(&ana);
        let accounts = CreateGameAccounts {
            game: self.game,
            creator,
            oracle_operator: address_of(&operator),
            token_mint: self.mint,
            creator_token_account: ata(&creator, &self.mint),
        };
        let args = CreateGameArgs {
            game_type: GameType::Coinflip,
            amount,
            max_tickets: 2,
            min_tickets: 2,
            timeout: 3_600,
            is_private: false,
            random_hash: Sha256::digest(SECRET).into(),
        };
        let instruction = create_game_instruction(self.ledger.version, &accounts, &args, &PROGRAM_ID);
        self.send(&[&ana, &operator], instruction)
    }

    fn join(&mut self, key: &SigningKey) -> Option<TransactionError> {
        let player = address_of(key);
        let accounts = JoinGameAccounts {
            game: self.game,
            player,
            oracle_operator: None,
            token_mint: self.mint,
            player_token_account: ata(&player, &self.mint),
        };
        self.send(&[key], join_game_instruction(self.ledger.version, &accounts, &PROGRAM_ID))
    }

    fn refund(&mut self, key: &SigningKey) -> Option<TransactionError> {
        let player = address_of(key);
        let accounts = RefundPlayerAccounts {
            game: self.game,
            player,
            authority: player,
            token_mint: self.mint,
            player_token_account: ata(&player, &self.mint),
        };
        self.send(&[key], refund_player_instruction(self.ledger.version, &accounts, &PROGRAM_ID))
    }

    fn close(&mut self) -> Option<TransactionError> {
        let ana = self.ana.clone();
        let creator = address_of(&ana);
        let accounts = CloseGameAccounts {
            game: self.game,
            creator,
            token_mint: self.mint,
            creator_token_account: ata(&creator, &self.mint),
        };
        self.send(&[&ana], close_game_instruction(self.ledger.version, &accounts, &PROGRAM_ID))
    }

    fn state(&self) -> GameAccount {
        GameAccount::decode(&self.ledger.accounts.get(&self.game).unwrap().data).unwrap()
    }

    fn complete(&mut self, right_winner: bool) -> (Address, Option<TransactionError>) {
        let state = self.state();
        let chosen = calculate_winner(&SECRET, state.last_slot, u64::from(state.tickets_count)).unwrap().winner_index;
        let index = if right_winner { chosen } else { 1 - chosen };
        let winner = state.participants[index as usize];
        let operator = self.operator.clone();
        let input = CompleteGameInput {
            game: self.game,
            token_mint: self.mint,
            oracle_operator: address_of(&operator),
            winner,
            creator: state.creator,
            random_hash: Sha256::digest(SECRET).into(),
            secret_key: SECRET,
            winner_index: index,
        };
        let instruction = complete_game_instruction(self.ledger.version, &input, &PROGRAM_ID);
        (winner, self.send(&[&operator], instruction))
    }
}

fn custom(code: u32) -> Option<TransactionError> {
    Some(TransactionError::Instruction(0, ProgramError::Custom(code)))
}

#[test]
fn a_full_game_pays_the_winner_and_the_fee() {
    for version in BOTH {
        let mut table = Table::new(version);
        let (ana, beto) = (table.ana.clone(), table.beto.clone());
        assert_eq!(table.create(STAKE), None);
        assert_eq!(table.join(&ana), None);
        assert_eq!(table.join(&ana), custom(1200), "nobody joins twice");
        assert_eq!(table.join(&beto), None);
        assert_eq!(table.vault(), 2 * STAKE);
        let operator = table.operator.clone();
        assert_eq!(table.join(&operator), custom(1100), "the game is full");
        // Version 0.3.0 has no refund before the end at all.
        let refused = if version == ContractVersion::V0_2_0 { 1106 } else { 1105 };
        assert_eq!(table.refund(&beto), custom(refused), "a full game waits for the oracle");
        assert_eq!(table.complete(false).1, custom(1202), "only the drawn player wins");

        let (winner, error) = table.complete(true);
        assert_eq!(error, None);
        assert_eq!(table.tokens(&winner), 90 * COIN + 2 * STAKE * 98 / 100);
        assert!(!table.ledger.accounts.contains_key(&table.game));
        let fee = 2 * STAKE * 2 / 100;
        // Version 0.2.0 keeps the fee in the vault, 0.3.0 pays it at once.
        let expected = if version == ContractVersion::V0_2_0 { (fee, 100 * COIN) } else { (0, 100 * COIN + fee) };
        assert_eq!((table.vault(), table.tokens(&address_of(&operator))), expected);
    }
}

#[test]
fn an_expired_game_gives_the_money_back() {
    for version in BOTH {
        let mut table = Table::new(version);
        let (ana, beto) = (table.ana.clone(), table.beto.clone());
        assert_eq!(table.create(STAKE), None);
        assert_eq!(table.join(&ana), None);
        assert_eq!(table.close(), custom(1103), "a player is still in the game");
        table.now_ms += 3_600_000;
        assert_eq!(table.join(&beto), custom(1104), "the game is over");
        assert_eq!(table.refund(&beto), custom(1207), "beto never joined");
        assert_eq!(table.refund(&ana), None);
        assert_eq!(table.close(), None);
        assert_eq!((table.tokens(&address_of(&ana)), table.vault()), (100 * COIN, 0));
        assert!(!table.ledger.accounts.contains_key(&table.game));
    }
}

#[test]
fn a_game_with_too_small_a_stake_or_a_disabled_token_is_refused() {
    let mut table = Table::new(ContractVersion::V0_2_0);
    assert_eq!(table.create(COIN - 1), custom(1302));
    table.ledger.put_game_token(&table.mint.clone(), COIN, false).unwrap();
    assert_eq!(table.create(STAKE), custom(1400));
    assert_eq!(table.tokens(&address_of(&table.ana)), 100 * COIN);
}

#[test]
fn a_failed_transaction_costs_only_its_fee() {
    let mut table = Table::new(ContractVersion::V0_2_0);
    let (ana, target) = (table.ana.clone(), Address([8; 32]));
    let too_much = transfer_sol_instruction(&address_of(&ana), &target, 2 * SOL);
    assert_eq!(table.send(&[&ana], too_much), custom(1));
    assert_eq!(table.lamports(&ana), SOL - 5_000);
    // A new account needs the rent of an empty account.
    let too_little = transfer_sol_instruction(&address_of(&ana), &target, rent(0) - 1);
    assert_eq!(table.send(&[&ana], too_little), Some(TransactionError::InsufficientFundsForRent(1)));
    let enough = transfer_sol_instruction(&address_of(&ana), &target, rent(0));
    assert_eq!(table.send(&[&ana], enough), None);
    assert_eq!(table.lamports(&ana), SOL - 3 * 5_000 - rent(0));
}

#[test]
fn a_forced_failure_moves_no_money() {
    let mut table = Table::new(ContractVersion::V0_2_0);
    let ana = table.ana.clone();
    let transfer = transfer_sol_instruction(&address_of(&ana), &Address([8; 32]), SOL / 2);
    let transaction = table.signed(&[&ana], &[transfer]);
    let forced = TransactionError::Instruction(0, ProgramError::Custom(1));
    let landed = table.ledger.land(&transaction, START_MS, Some(forced.clone())).unwrap();
    assert_eq!(landed.execution.error, Some(forced));
    assert_eq!(table.lamports(&ana), SOL - 5_000);
    assert!(!table.ledger.accounts.contains_key(&Address([8; 32])));
}

#[test]
fn a_blockhash_lives_for_150_blocks() {
    let mut table = Table::new(ContractVersion::V0_2_0);
    let (hash, last_valid) = table.ledger.latest_blockhash(START_MS);
    assert_eq!(last_valid, table.ledger.block_height(START_MS) + 150);
    assert!(table.ledger.blockhash_is_valid(&hash, START_MS + 150 * 400));
    assert!(!table.ledger.blockhash_is_valid(&hash, START_MS + 151 * 400));
    assert!(!table.ledger.blockhash_is_valid(&[1; 32], START_MS));
}

#[test]
fn the_name_of_the_fee_instruction_is_right() {
    // The shared crate does not have this instruction, so the interface file of the contract is the source.
    let idl: serde_json::Value = serde_json::from_str(ContractVersion::V0_2_0.idl_json()).unwrap();
    let instructions = idl["instructions"].as_array().unwrap();
    let withdraw =
        instructions.iter().find(|entry| entry["discriminator"] == serde_json::json!(super::timba::WITHDRAW_TOKEN_FEE));
    let name = withdraw.and_then(|entry| entry["name"].as_str()).unwrap_or_default();
    assert_eq!(name.replace('_', "").to_lowercase(), "withdrawtokenfee");
}
