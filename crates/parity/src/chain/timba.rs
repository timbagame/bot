//! The Timba program, contract versions 0.2.0 and 0.3.0. The rules, their order and the error codes
//! follow `programs/timba/src` in the contracts repository.

use sha2::{Digest, Sha256};
use timba_protocol::address::{find_associated_token_address, TOKEN_PROGRAM_ID};
use timba_protocol::contracts::{
    discriminators as ix, find_game_pda, find_game_token_pda, find_game_vault_pda, find_oracle_pda, CreateGameArgs,
    GameAccount, GameTokenAccount, GameType, OracleAccount, PROGRAM_ID,
};
use timba_protocol::events::discriminators as event;
use timba_protocol::randomness::calculate_winner;
use timba_protocol::{codec::Reader, Address, ContractVersion, Instruction};

use super::programs::{account, Machine, ProgramError};

/// The first 8 bytes of sha256("global:withdraw_token_fee"). The shared crate does not have it.
pub const WITHDRAW_TOKEN_FEE: [u8; 8] = [52, 183, 125, 234, 165, 30, 67, 19];
const GAME_BASE_SIZE: usize = 126;

type Outcome = Result<(), ProgramError>;

/// Error codes and texts of the program. A code can have another meaning in the other version.
const ERRORS: &[(u32, &str, &str)] = &[
    (1000, "UnauthorizedOperator", "Unauthorized access"),
    (1001, "UnauthorizedPlayer", "Unauthorized access"),
    (1002, "InvalidCreator", "Creator mismatch"),
    (1100, "GameFull", "Game full"),
    (1101, "GameWaitingForOracle", "Awaiting oracle"),
    (1102, "GameNotReadyForOracle", "Oracle not ready"),
    (1103, "GameHasActivePlayers", "Active players remain"),
    (1104, "GameExpired", "Game expired"),
    (1105, "GameNotExpired", "Game not expired"),
    (1106, "OracleBufferNotExpired", "Oracle buffer active"),
    (1108, "GameCleanupNotAvailable", "Game cleanup not available"),
    (1200, "AlreadyJoined", "Already joined"),
    (1201, "InsufficientBalance", "Insufficient balance"),
    (1202, "WinnerIndexMismatch", "Winner index mismatch"),
    (1203, "WinnerIndexOutOfRange", "Winner index out of range"),
    (1204, "WinnerPubkeyMismatch", "Winner mismatch"),
    (1205, "PrivateGameAccessDenied", "Private access denied"),
    (1206, "RandomnessGenerationFailed", "Randomness failed"),
    (1207, "ParticipantNotFound", "Participant not found"),
    (1300, "InvalidTicketsCount", "Invalid config value"),
    (1301, "InvalidTimeout", "Invalid config value"),
    (1302, "InvalidAmount", "Invalid config value"),
    (1303, "InvalidSecretKey", "Secret key mismatch"),
    (1305, "InvalidCommitment", "Invalid commitment"),
    (1400, "TokenNotEnabled", "Token disabled"),
    (1401, "InvalidTokenMint", "Token mint mismatch"),
    (2006, "ConstraintSeeds", "A seeds constraint was violated"),
    (2012, "ConstraintAddress", "An address constraint was violated"),
    (3010, "AccountNotSigner", "The given account did not sign"),
    (3012, "AccountNotInitialized", "The program expected this account to be already initialized"),
];

fn fail(machine: &mut Machine<'_>, code: u32) -> ProgramError {
    let (name, text) = ERRORS
        .iter()
        .find(|(known, ..)| *known == code)
        .map_or(("Unknown", "Unknown"), |(_, name, text)| (*name, *text));
    machine.log(format!("AnchorError occurred. Error Code: {name}. Error Number: {code}. Error Message: {text}."));
    ProgramError::Custom(code)
}

fn require(machine: &mut Machine<'_>, condition: bool, code: u32) -> Outcome {
    if condition {
        Ok(())
    } else {
        Err(fail(machine, code))
    }
}

pub fn is_expired(game: &GameAccount, now: u64) -> bool {
    now >= game.created_at.saturating_add(game.timeout)
}

fn buffer_expired(game: &GameAccount, oracle: &OracleAccount, now: u64) -> bool {
    now >= game.created_at.saturating_add(game.timeout).saturating_add(oracle.oracle_buffer_time)
}

pub fn waiting_for_oracle(game: &GameAccount, oracle: &OracleAccount, now: u64) -> bool {
    let ready =
        game.tickets_count == game.max_tickets || (game.tickets_count >= game.min_tickets && is_expired(game, now));
    game.total_amount > 0 && ready && !buffer_expired(game, oracle, now)
}

/// Accounts that every game instruction shares, in the order of the contract version.
struct TokenContext {
    mint: Address,
    vault_token: Address,
    /// Index of the first account after the shared ones.
    next: usize,
}

fn token_context(
    machine: &mut Machine<'_>,
    instruction: &Instruction,
    start: usize,
) -> Result<TokenContext, ProgramError> {
    let mint = account(instruction, start)?.address;
    let mut index = start + 1;
    if machine.version == ContractVersion::V0_2_0 {
        let game_token = account(instruction, index)?.address;
        require(machine, game_token == find_game_token_pda(&mint, &PROGRAM_ID), 2006)?;
        let exists = machine.accounts.contains_key(&game_token);
        require(machine, exists, 3012)?;
        index += 1;
    }
    let vault = account(instruction, index)?.address;
    require(machine, vault == find_game_vault_pda(&mint, &PROGRAM_ID), 2006)?;
    let vault_token = account(instruction, index + 1)?.address;
    require(machine, vault_token == find_associated_token_address(&vault, &mint, &TOKEN_PROGRAM_ID), 2006)?;
    let exists = machine.token_account(&vault_token).is_some();
    require(machine, exists, 3012)?;
    let next = index + if machine.version == ContractVersion::V0_2_0 { 4 } else { 3 };
    Ok(TokenContext { mint, vault_token, next })
}

fn owned_token_account(machine: &mut Machine<'_>, address: Address, owner: &Address, mint: &Address) -> Outcome {
    require(machine, address == find_associated_token_address(owner, mint, &TOKEN_PROGRAM_ID), 2006)?;
    let exists = machine.token_account(&address).is_some();
    require(machine, exists, 3012)
}

fn load_game(machine: &mut Machine<'_>, address: &Address) -> Result<GameAccount, ProgramError> {
    let game = machine
        .accounts
        .get(address)
        .filter(|account| account.owner == PROGRAM_ID)
        .and_then(|account| GameAccount::decode(&account.data).ok());
    match game {
        Some(game) => Ok(game),
        None => Err(fail(machine, 3012)),
    }
}

/// Keeps the allocated size: the account has room for every ticket from the start.
fn store_game(machine: &mut Machine<'_>, address: &Address, game: &GameAccount) {
    if let Some(account) = machine.accounts.get_mut(address) {
        let size = account.data.len();
        account.data = game.encode();
        account.data.resize(size, 0);
    }
}

fn load_oracle(machine: &mut Machine<'_>, address: Address) -> Result<OracleAccount, ProgramError> {
    require(machine, address == find_oracle_pda(&PROGRAM_ID), 2006)?;
    let oracle = machine.accounts.get(&address).and_then(|account| OracleAccount::decode(&account.data).ok());
    match oracle {
        Some(oracle) => Ok(oracle),
        None => Err(fail(machine, 3012)),
    }
}

fn load_game_token(machine: &mut Machine<'_>, mint: &Address) -> Result<GameTokenAccount, ProgramError> {
    let address = find_game_token_pda(mint, &PROGRAM_ID);
    let token = machine.accounts.get(&address).and_then(|account| GameTokenAccount::decode(&account.data).ok());
    match token {
        Some(token) => Ok(token),
        None => Err(fail(machine, 3012)),
    }
}

fn store_game_token(machine: &mut Machine<'_>, token: &GameTokenAccount) {
    if let Some(account) = machine.accounts.get_mut(&find_game_token_pda(&token.token_mint, &PROGRAM_ID)) {
        account.data = token.encode();
    }
}

pub fn run(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    let kind: [u8; 8] = instruction
        .data
        .get(..8)
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(ProgramError::Named("InvalidInstructionData"))?;
    let v2 = machine.version == ContractVersion::V0_2_0;
    match kind {
        ix::INITIALIZE_GAME if v2 => create(machine, instruction),
        ix::CREATE_GAME if !v2 => create(machine, instruction),
        ix::JOIN_GAME => join(machine, instruction),
        ix::UNJOIN_GAME if v2 => refund(machine, instruction),
        ix::REFUND_PLAYER if !v2 => refund(machine, instruction),
        ix::COMPLETE_GAME => complete(machine, instruction),
        ix::CLOSE_GAME => close(machine, instruction),
        ix::OPERATOR_CLOSE_GAME if !v2 => operator_close(machine, instruction),
        WITHDRAW_TOKEN_FEE if v2 => withdraw_fee(machine, instruction),
        _ => {
            machine.log("AnchorError occurred. Error Code: InstructionFallbackNotFound. Error Number: 101. Error Message: Fallback functions are not supported.");
            Err(ProgramError::Custom(101))
        }
    }
}

fn create(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    let v2 = machine.version == ContractVersion::V0_2_0;
    machine.log(if v2 { "Instruction: InitializeGame" } else { "Instruction: CreateGame" });
    let args = CreateGameArgs::decode(&instruction.data).map_err(|_| ProgramError::Named("InvalidInstructionData"))?;
    let (address, creator) = (account(instruction, 0)?.address, account(instruction, 1)?);
    let operator = account(instruction, 3)?;
    require(machine, address == find_game_pda(&args.random_hash, &PROGRAM_ID), 2006)?;
    require(machine, creator.signer && operator.signer, 3010)?;
    let oracle = load_oracle(machine, account(instruction, 2)?.address)?;
    let context = token_context(machine, instruction, 4)?;
    if v2 {
        let token = load_game_token(machine, &context.mint)?;
        require(machine, token.enabled, 1400)?;
        require(machine, args.amount > 0 && args.amount >= token.min_amount, 1302)?;
    } else {
        require(machine, args.random_hash != [0; 32], 1305)?;
        let stake =
            args.game_type == GameType::Giveaway || args.amount.checked_mul(u64::from(args.max_tickets)).is_some();
        require(machine, args.amount > 0 && stake, 1302)?;
    }
    require(machine, args.timeout >= oracle.min_timeout && args.timeout <= oracle.max_timeout, 1301)?;
    let least = if args.game_type == GameType::Giveaway { 1 } else { 2 };
    let tickets =
        args.max_tickets > 0 && args.max_tickets <= oracle.max_tickets && args.min_tickets <= args.max_tickets;
    require(machine, tickets && args.max_tickets >= least && args.min_tickets >= least, 1300)?;
    require(machine, oracle.operator == operator.address, 1000)?;
    let creator_token = account(instruction, context.next)?.address;
    owned_token_account(machine, creator_token, &creator.address, &context.mint)?;

    let giveaway = args.game_type == GameType::Giveaway;
    let game = GameAccount {
        creator: creator.address,
        game_type: args.game_type,
        ticket_amount: if giveaway { 0 } else { args.amount },
        max_tickets: args.max_tickets,
        min_tickets: args.min_tickets,
        tickets_count: 0,
        token_mint: context.mint,
        created_at: machine.now,
        timeout: args.timeout,
        last_slot: machine.slot,
        is_private: args.is_private,
        total_amount: if giveaway { args.amount } else { 0 },
        participants: Vec::new(),
    };
    let mut data = game.encode();
    data.resize(GAME_BASE_SIZE + 4 + args.max_tickets as usize * 32, 0);
    machine.create_account(&creator.address, &address, PROGRAM_ID, data)?;
    if giveaway {
        machine.transfer_tokens(&creator_token, &context.vault_token, args.amount)?;
    }
    let mut out = if v2 { event::GAME_INITIALIZED } else { event::GAME_CREATED }.to_vec();
    out.extend_from_slice(&address.0);
    out.extend_from_slice(&game.creator.0);
    out.push(game.game_type as u8);
    out.extend_from_slice(&game.ticket_amount.to_le_bytes());
    out.extend_from_slice(&game.total_amount.to_le_bytes());
    out.extend_from_slice(&game.max_tickets.to_le_bytes());
    out.extend_from_slice(&game.min_tickets.to_le_bytes());
    out.extend_from_slice(&game.token_mint.0);
    out.push(u8::from(game.is_private));
    out.extend_from_slice(&game.created_at.to_le_bytes());
    out.extend_from_slice(&game.timeout.to_le_bytes());
    machine.emit(&out);
    Ok(())
}

fn membership_event(kind: [u8; 8], address: &Address, player: &Address, game: &GameAccount, index: u32) -> Vec<u8> {
    let mut out = kind.to_vec();
    out.extend_from_slice(&address.0);
    out.extend_from_slice(&player.0);
    out.extend_from_slice(&game.total_amount.to_le_bytes());
    out.extend_from_slice(&game.tickets_count.to_le_bytes());
    out.extend_from_slice(&index.to_le_bytes());
    out
}

fn join(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    machine.log("Instruction: JoinGame");
    let (address, player) = (account(instruction, 0)?.address, account(instruction, 1)?);
    let operator = account(instruction, 2)?;
    let mut game = load_game(machine, &address)?;
    require(machine, player.signer, 3010)?;
    let context = token_context(machine, instruction, 3)?;
    let player_token = account(instruction, context.next)?.address;
    owned_token_account(machine, player_token, &player.address, &context.mint)?;
    let oracle = load_oracle(machine, account(instruction, context.next + 1)?.address)?;
    require(machine, game.tickets_count < game.max_tickets, 1100)?;
    let invited = operator.address != PROGRAM_ID && operator.signer && operator.address == oracle.operator;
    require(machine, !game.is_private || invited, 1205)?;
    let balance = machine.token_account(&player_token).map_or(0, |account| account.amount);
    require(machine, game.game_type == GameType::Giveaway || balance >= game.ticket_amount, 1201)?;
    if machine.version == ContractVersion::V0_2_0 {
        let enabled = load_game_token(machine, &context.mint)?.enabled;
        require(machine, enabled, 1400)?;
    }
    require(machine, game.token_mint == context.mint, 1401)?;
    let now = machine.now;
    require(machine, !is_expired(&game, now), 1104)?;
    require(machine, !game.participants.contains(&player.address), 1200)?;

    let index = game.tickets_count;
    game.participants.push(player.address);
    game.tickets_count += 1;
    game.total_amount = game.total_amount.saturating_add(game.ticket_amount);
    game.last_slot = machine.slot;
    if game.ticket_amount > 0 {
        machine.transfer_tokens(&player_token, &context.vault_token, game.ticket_amount)?;
    }
    store_game(machine, &address, &game);
    let mut out = membership_event(event::PLAYER_JOINED, &address, &player.address, &game, index);
    out.extend_from_slice(&machine.slot.to_le_bytes());
    out.extend_from_slice(&machine.now.to_le_bytes());
    machine.emit(&out);
    Ok(())
}

fn refund(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    let v2 = machine.version == ContractVersion::V0_2_0;
    machine.log(if v2 { "Instruction: UnjoinGame" } else { "Instruction: RefundPlayer" });
    let (address, player) = (account(instruction, 0)?.address, account(instruction, 1)?.address);
    let authority = account(instruction, 2)?;
    let mut game = load_game(machine, &address)?;
    require(machine, authority.signer, 3010)?;
    let oracle = load_oracle(machine, account(instruction, 3)?.address)?;
    let context = token_context(machine, instruction, 4)?;
    let player_token = account(instruction, context.next)?.address;
    owned_token_account(machine, player_token, &player, &context.mint)?;
    require(machine, game.token_mint == context.mint, 1401)?;
    require(machine, authority.address == game.creator || authority.address == player, 1001)?;
    let now = machine.now;
    require(machine, v2 || is_expired(&game, now), 1105)?;
    require(machine, buffer_expired(&game, &oracle, now) || !waiting_for_oracle(&game, &oracle, now), 1106)?;
    let Some(index) = game.participants.iter().position(|participant| *participant == player) else {
        return Err(fail(machine, 1207));
    };
    let moved = if index + 1 < game.participants.len() { game.participants.last().copied() } else { None };
    game.participants.swap_remove(index);
    game.tickets_count = game.tickets_count.saturating_sub(1);
    game.total_amount = game.total_amount.saturating_sub(game.ticket_amount);
    game.last_slot = machine.slot;
    if game.ticket_amount > 0 {
        machine.transfer_tokens(&context.vault_token, &player_token, game.ticket_amount)?;
    }
    store_game(machine, &address, &game);
    let kind = if v2 { event::PLAYER_UNJOINED } else { event::PLAYER_REFUNDED };
    let mut out = membership_event(kind, &address, &player, &game, u32::try_from(index).unwrap_or(u32::MAX));
    out.push(u8::from(moved.is_some()));
    if let Some(moved) = moved {
        out.extend_from_slice(&moved.0);
    }
    out.extend_from_slice(&machine.slot.to_le_bytes());
    out.extend_from_slice(&machine.now.to_le_bytes());
    machine.emit(&out);
    Ok(())
}

fn complete(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    machine.log("Instruction: CompleteGame");
    let mut data = Reader::new(instruction.data.get(8..).unwrap_or_default());
    let mut read =
        || Ok::<_, timba_protocol::codec::DecodeError>((data.array::<32>()?, data.array::<32>()?, data.u32()?));
    let (random_hash, secret, winner_index) = read().map_err(|_| ProgramError::Named("InvalidInstructionData"))?;
    let address = account(instruction, 0)?.address;
    let game = load_game(machine, &address)?;
    require(machine, address == find_game_pda(&random_hash, &PROGRAM_ID), 2006)?;
    let context = token_context(machine, instruction, 1)?;
    let oracle = load_oracle(machine, account(instruction, context.next)?.address)?;
    let operator = account(instruction, context.next + 1)?;
    let winner = account(instruction, context.next + 2)?.address;
    let creator = account(instruction, context.next + 3)?.address;
    let winner_token = account(instruction, context.next + 4)?.address;
    require(machine, operator.signer, 3010)?;
    require(machine, operator.address == oracle.operator, 1000)?;
    require(machine, creator == game.creator, 1002)?;
    require(machine, <[u8; 32]>::from(Sha256::digest(secret)) == random_hash, 1303)?;
    require(machine, game.token_mint == context.mint, 1401)?;
    owned_token_account(machine, winner_token, &winner, &context.mint)?;
    let now = machine.now;
    require(machine, waiting_for_oracle(&game, &oracle, now), 1102)?;
    let Ok(selection) = calculate_winner(&secret, game.last_slot, u64::from(game.tickets_count)) else {
        return Err(fail(machine, 1206));
    };
    require(machine, winner_index == selection.winner_index, 1202)?;
    let expected = game.participants.get(winner_index as usize).copied();
    require(machine, expected.is_some(), 1203)?;
    require(machine, expected == Some(winner), 1204)?;

    let fee =
        u64::try_from(u128::from(game.total_amount) * u128::from(oracle.fee_percentage) / 100).unwrap_or(u64::MAX);
    let prize = game.total_amount - fee;
    machine.transfer_tokens(&context.vault_token, &winner_token, prize)?;
    if machine.version == ContractVersion::V0_2_0 {
        let mut token = load_game_token(machine, &context.mint)?;
        token.fee_amount = token.fee_amount.saturating_add(fee);
        store_game_token(machine, &token);
    } else {
        let operator_token = account(instruction, context.next + 5)?.address;
        owned_token_account(machine, operator_token, &operator.address, &context.mint)?;
        machine.transfer_tokens(&context.vault_token, &operator_token, fee)?;
    }
    let mut out = event::GAME_COMPLETED.to_vec();
    out.extend_from_slice(&address.0);
    out.extend_from_slice(&winner.0);
    out.extend_from_slice(&game.tickets_count.to_le_bytes());
    out.extend_from_slice(&prize.to_le_bytes());
    out.extend_from_slice(&fee.to_le_bytes());
    out.extend_from_slice(&now.to_le_bytes());
    machine.emit(&out);
    machine.close_account(&address, &creator)
}

fn close(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    machine.log("Instruction: CloseGame");
    let (address, creator) = (account(instruction, 0)?.address, account(instruction, 1)?);
    let game = load_game(machine, &address)?;
    require(machine, creator.signer, 3010)?;
    let oracle = load_oracle(machine, account(instruction, 2)?.address)?;
    let context = token_context(machine, instruction, 3)?;
    let creator_token = account(instruction, context.next)?.address;
    owned_token_account(machine, creator_token, &creator.address, &context.mint)?;
    require(machine, game.creator == creator.address, 1002)?;
    require(machine, game.ticket_amount == 0 || game.tickets_count == 0, 1103)?;
    require(machine, game.token_mint == context.mint, 1401)?;
    let now = machine.now;
    if machine.version == ContractVersion::V0_2_0 {
        require(machine, !waiting_for_oracle(&game, &oracle, now), 1101)?;
    } else if game.tickets_count > 0 {
        require(machine, is_expired(&game, now), 1105)?;
        require(machine, !waiting_for_oracle(&game, &oracle, now), 1101)?;
    }
    if game.ticket_amount == 0 && game.total_amount > 0 {
        machine.transfer_tokens(&context.vault_token, &creator_token, game.total_amount)?;
    }
    let mut out = event::GAME_CLOSED.to_vec();
    out.extend_from_slice(&address.0);
    out.extend_from_slice(&now.to_le_bytes());
    machine.emit(&out);
    machine.close_account(&address, &creator.address)
}

fn operator_close(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    machine.log("Instruction: OperatorCloseGame");
    let (address, operator) = (account(instruction, 0)?.address, account(instruction, 1)?);
    let game = load_game(machine, &address)?;
    require(machine, operator.signer, 3010)?;
    let oracle = load_oracle(machine, account(instruction, 2)?.address)?;
    let context = token_context(machine, instruction, 3)?;
    let creator = account(instruction, context.next)?.address;
    let creator_token = account(instruction, context.next + 1)?.address;
    owned_token_account(machine, creator_token, &creator, &context.mint)?;
    require(machine, game.tickets_count == 0, 1103)?;
    require(machine, oracle.operator == operator.address, 1000)?;
    require(machine, game.creator == creator, 1002)?;
    let now = machine.now;
    require(machine, buffer_expired(&game, &oracle, now), 1108)?;
    let refunded = if game.ticket_amount == 0 { game.total_amount } else { 0 };
    if refunded > 0 {
        machine.transfer_tokens(&context.vault_token, &creator_token, refunded)?;
    }
    let recovered = machine.accounts.get(&address).map_or(0, |account| account.lamports);
    let mut out = event::OPERATOR_GAME_CLOSED.to_vec();
    for key in [&address, &creator, &operator.address] {
        out.extend_from_slice(&key.0);
    }
    for value in [refunded, recovered, now] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    machine.emit(&out);
    machine.close_account(&address, &operator.address)
}

fn withdraw_fee(machine: &mut Machine<'_>, instruction: &Instruction) -> Outcome {
    machine.log("Instruction: WithdrawTokenFee");
    let context = token_context(machine, instruction, 0)?;
    let oracle = load_oracle(machine, account(instruction, context.next)?.address)?;
    let operator = account(instruction, context.next + 1)?;
    require(machine, operator.signer, 3010)?;
    require(machine, oracle.operator == operator.address, 1000)?;
    let operator_token = account(instruction, context.next + 2)?.address;
    owned_token_account(machine, operator_token, &operator.address, &context.mint)?;
    let mut token = load_game_token(machine, &context.mint)?;
    let amount = std::mem::take(&mut token.fee_amount);
    store_game_token(machine, &token);
    if amount > 0 {
        machine.transfer_tokens(&context.vault_token, &operator_token, amount)?;
    }
    let mut out = event::TOKEN_FEE_WITHDRAWN.to_vec();
    out.extend_from_slice(&operator.address.0);
    out.extend_from_slice(&context.mint.0);
    out.extend_from_slice(&amount.to_le_bytes());
    machine.emit(&out);
    Ok(())
}
