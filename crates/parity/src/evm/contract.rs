//! The balances of the chain, and what the contracts do.

use std::collections::HashMap;

use alloy_primitives::aliases::U48;
use alloy_primitives::{Address, Bytes, B256, U256};
use alloy_sol_types::{sol, SolCall, SolInterface};
use indexmap::IndexMap;
use timba_protocol::evm::abi::{CreateRequest, Game, TimbaCalls};
use timba_protocol::evm::client::{creation_digest, game_id_for, private_join_digest};

use super::Evm;

sol! {
    interface Erc20 {
        function balanceOf(address owner) returns (uint256);
        function allowance(address owner, address spender) returns (uint256);
        function approve(address spender, uint256 amount) returns (bool);
        function transfer(address to, uint256 amount) returns (bool);
    }
    interface Signer {
        function isValidSignature(bytes32 hash, bytes signature) returns (bytes4);
    }
}

pub const COINFLIP: u8 = 0;
pub const OPEN: u8 = 1;
pub const COMPLETED: u8 = 2;
pub const CLOSED: u8 = 3;

/// The settings of the contract.
const FEE_PERCENT: u8 = 5;
const BUFFER: u32 = 300;
const MIN_TIMEOUT: u32 = 300;
const MAX_TIMEOUT: u32 = 86_400;
const MAX_PLAYERS: u32 = 100;

/// A call of a contract, or a payment of coins without data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub from: Address,
    pub to: Address,
    pub value: U256,
    pub data: Bytes,
}

/// Why a contract stops a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Revert(pub &'static str);

#[derive(Debug, Clone, Default)]
pub struct State {
    pub coins: HashMap<Address, U256>,
    /// By token and owner.
    pub balances: HashMap<(Address, Address), U256>,
    /// What the Timba contract may take, by token and owner.
    pub allowances: HashMap<(Address, Address), U256>,
    pub nonces: HashMap<Address, u64>,
    pub creation_nonces: HashMap<Address, U256>,
    pub games: IndexMap<B256, Game>,
    /// The winner and the prize of each completed game.
    pub results: HashMap<B256, (Address, U256)>,
}

type Done = Result<(State, Bytes), Revert>;

fn known<K: std::hash::Hash + Eq, V: Copy + Default>(map: &HashMap<K, V>, key: &K) -> V {
    map.get(key).copied().unwrap_or_default()
}

impl State {
    pub fn coins(&self, owner: &Address) -> U256 {
        known(&self.coins, owner)
    }

    pub fn nonce(&self, owner: &Address) -> u64 {
        known(&self.nonces, owner)
    }

    pub fn balance(&self, token: Address, owner: Address) -> U256 {
        known(&self.balances, &(token, owner))
    }

    pub fn allowance(&self, token: Address, owner: Address) -> U256 {
        known(&self.allowances, &(token, owner))
    }

    pub fn give(&mut self, token: Address, owner: Address, amount: U256) {
        *self.balances.entry((token, owner)).or_default() += amount;
    }

    fn pay(&mut self, token: Address, from: Address, to: Address, amount: U256) -> Result<(), Revert> {
        let rest = self.balance(token, from).checked_sub(amount).ok_or(Revert("ERC20: balance too low"))?;
        self.balances.insert((token, from), rest);
        self.give(token, to, amount);
        Ok(())
    }

    /// The contract takes a stake.
    fn take(&mut self, token: Address, from: Address, contract: Address, amount: U256) -> Result<(), Revert> {
        let rest = self.allowance(token, from).checked_sub(amount).ok_or(Revert("ERC20: allowance too low"))?;
        self.allowances.insert((token, from), rest);
        self.pay(token, from, contract, amount)
    }

    fn game(&mut self, id: &B256) -> Result<&mut Game, Revert> {
        self.games.get_mut(id).filter(|game| game.status == OPEN).ok_or(Revert("GameUnavailable"))
    }
}

/// A game that does not exist.
fn no_game() -> Game {
    Game {
        creator: Address::ZERO,
        minPlayers: 0,
        maxPlayers: 0,
        gameType: 0,
        status: 0,
        isPrivate: false,
        token: Address::ZERO,
        expiresAt: U48::ZERO,
        lastEntryBlock: U48::ZERO,
        ticketAmount: U256::ZERO,
        totalAmount: U256::ZERO,
        commitment: B256::ZERO,
        participants: Vec::new(),
    }
}

impl Evm {
    /// Runs a call on the latest block. Returns the state after it and its answer.
    pub fn run(&self, call: &Call) -> Done {
        let mut state = self.state.clone();
        let Call { from, to, value, data } = call;
        let rest = state.coins(from).checked_sub(*value).ok_or(Revert("insufficient coins"))?;
        state.coins.insert(*from, rest);
        *state.coins.entry(*to).or_default() += *value;
        let answer = if *to == self.deployment.address {
            self.game_call(&mut state, *from, data)?
        } else if self.tokens.iter().any(|token| token.address == *to) {
            self.token_call(&mut state, *to, *from, data)?
        } else if self.operator_is_contract && *to == self.operator() {
            let call = Signer::isValidSignatureCall::abi_decode(data).map_err(|_| Revert("no such function"))?;
            let is_valid = self.is_from_operator(&call.hash, &call.signature);
            let answer = if is_valid { [0x16, 0x26, 0xba, 0x7e] } else { [0xff; 4] };
            Signer::isValidSignatureCall::abi_encode_returns(&answer.into()).into()
        } else {
            Bytes::new()
        };
        Ok((state, answer))
    }

    fn token_call(&self, state: &mut State, token: Address, from: Address, data: &[u8]) -> Result<Bytes, Revert> {
        use Erc20::{allowanceCall, approveCall, balanceOfCall, transferCall, Erc20Calls};
        let answer = match Erc20Calls::abi_decode(data).map_err(|_| Revert("no such function"))? {
            Erc20Calls::balanceOf(call) => balanceOfCall::abi_encode_returns(&state.balance(token, call.owner)),
            Erc20Calls::allowance(call) if call.spender == self.deployment.address => {
                allowanceCall::abi_encode_returns(&state.allowance(token, call.owner))
            }
            Erc20Calls::allowance(_) => allowanceCall::abi_encode_returns(&U256::ZERO),
            Erc20Calls::approve(call) => {
                // Some tokens only change an allowance that is zero.
                if !state.allowance(token, from).is_zero() && !call.amount.is_zero() {
                    return Err(Revert("ERC20: approve from non-zero allowance"));
                }
                if call.spender == self.deployment.address {
                    state.allowances.insert((token, from), call.amount);
                }
                approveCall::abi_encode_returns(&true)
            }
            Erc20Calls::transfer(call) => {
                state.pay(token, from, call.to, call.amount)?;
                transferCall::abi_encode_returns(&true)
            }
        };
        Ok(answer.into())
    }

    fn game_call(&self, state: &mut State, from: Address, data: &[u8]) -> Result<Bytes, Revert> {
        use timba_protocol::evm::abi::{configCall, configReturn, creationNoncesCall, getGameCall, ownerCall};
        let contract = self.deployment.address;
        let answer = match TimbaCalls::abi_decode(data).map_err(|_| Revert("no such function"))? {
            TimbaCalls::getGame(call) => {
                getGameCall::abi_encode_returns(state.games.get(&call.gameId).unwrap_or(&no_game()))
            }
            TimbaCalls::config(_) => configCall::abi_encode_returns(&configReturn {
                feePercentage: FEE_PERCENT,
                buffer: BUFFER,
                minTimeout: MIN_TIMEOUT,
                maxTimeout: MAX_TIMEOUT,
                maxPlayers: MAX_PLAYERS,
            }),
            TimbaCalls::owner(_) => ownerCall::abi_encode_returns(&self.operator()),
            TimbaCalls::creationNonces(call) => {
                creationNoncesCall::abi_encode_returns(&known(&state.creation_nonces, &call.creator))
            }
            TimbaCalls::createGame(call) => {
                self.create(state, from, &call.request, &call.signature, call.joinCreator)?;
                Vec::new()
            }
            TimbaCalls::joinGame(call) => {
                let (now, block) = (self.time, self.block);
                let digest = private_join_digest(&self.deployment, call.gameId, from, call.deadline);
                let is_invited = call.deadline >= U256::from(now)
                    && digest.is_ok_and(|digest| self.is_from_operator(&digest, &call.signature));
                let game = state.game(&call.gameId)?;
                let is_full = game.participants.len() >= game.maxPlayers as usize;
                if is_full || game.expiresAt <= U48::from(now) || game.participants.contains(&from) {
                    return Err(Revert("EntryUnavailable"));
                }
                if game.isPrivate && !is_invited {
                    return Err(Revert("InvalidAuthorization"));
                }
                game.participants.push(from);
                game.lastEntryBlock = U48::from(block);
                let (token, stake) = (game.token, game.ticketAmount);
                game.totalAmount += stake;
                state.take(token, from, contract, stake)?;
                Vec::new()
            }
            TimbaCalls::refundPlayer(call) => {
                let game = state.game(&call.gameId)?;
                self.can_recover(game)?;
                let index = game.participants.iter().position(|player| *player == call.player);
                game.participants.swap_remove(index.ok_or(Revert("InvalidGame"))?);
                let (token, stake) = (game.token, game.ticketAmount);
                game.totalAmount -= stake;
                state.pay(token, contract, call.player, stake)?;
                Vec::new()
            }
            TimbaCalls::closeGame(call) => {
                let game = state.game(&call.gameId)?;
                if game.creator != from {
                    return Err(Revert("GameUnavailable"));
                }
                if !game.participants.is_empty() {
                    if game.gameType == COINFLIP {
                        return Err(Revert("GameHasActivePlayers"));
                    }
                    self.can_recover(game)?;
                }
                game.status = CLOSED;
                let (token, rest) = (game.token, std::mem::take(&mut game.totalAmount));
                state.pay(token, contract, from, rest)?;
                Vec::new()
            }
            _ => return Err(Revert("the bot does not use this function")),
        };
        Ok(answer.into())
    }

    fn can_recover(&self, game: &Game) -> Result<(), Revert> {
        let expires_at = game.expiresAt.to::<u64>();
        if self.time < expires_at {
            return Err(Revert("GameNotExpired"));
        }
        let can_start = game.participants.len() >= game.minPlayers as usize;
        if can_start && self.time < expires_at + u64::from(BUFFER) {
            return Err(Revert("OracleBufferNotExpired"));
        }
        Ok(())
    }

    fn create(
        &self,
        state: &mut State,
        from: Address,
        request: &CreateRequest,
        signature: &[u8],
        creator_plays: bool,
    ) -> Result<(), Revert> {
        let nonce = known(&state.creation_nonces, &from);
        let digest = creation_digest(&self.deployment, request).map_err(|_| Revert("InvalidGame"))?;
        let is_allowed = request.creator == from
            && request.nonce == nonce
            && request.deadline >= U256::from(self.time)
            && self.is_from_operator(&digest, signature);
        if !is_allowed {
            return Err(Revert("InvalidAuthorization"));
        }
        let is_coinflip = request.gameType == COINFLIP;
        let is_valid = !request.amount.is_zero()
            && (1..=request.maxPlayers).contains(&request.minPlayers)
            && request.maxPlayers <= MAX_PLAYERS
            && (MIN_TIMEOUT..=MAX_TIMEOUT).contains(&request.timeout);
        if !is_valid || creator_plays != is_coinflip {
            return Err(Revert("InvalidGame"));
        }
        let id = game_id_for(&self.deployment, from, nonce).map_err(|_| Revert("InvalidGame"))?;
        state.creation_nonces.insert(from, nonce + U256::from(1));
        state.take(request.token, from, self.deployment.address, request.amount)?;
        let game = Game {
            creator: from,
            minPlayers: request.minPlayers,
            maxPlayers: request.maxPlayers,
            gameType: request.gameType,
            status: OPEN,
            isPrivate: request.isPrivate,
            token: request.token,
            expiresAt: U48::from(self.time + u64::from(request.timeout)),
            lastEntryBlock: U48::from(self.block),
            ticketAmount: if is_coinflip { request.amount } else { U256::ZERO },
            totalAmount: request.amount,
            commitment: request.commitment,
            participants: if creator_plays { vec![from] } else { Vec::new() },
        };
        state.games.insert(id, game);
        Ok(())
    }

    /// The oracle ends a game: the last player wins.
    pub fn complete(&mut self, id: &B256) -> Result<(), Revert> {
        let contract = self.deployment.address;
        let game = self.state.game(id)?;
        let winner = *game.participants.last().ok_or(Revert("GameUnavailable"))?;
        game.status = COMPLETED;
        let (token, total) = (game.token, game.totalAmount);
        let prize = total - total * U256::from(FEE_PERCENT) / U256::from(100);
        self.state.pay(token, contract, winner, prize)?;
        self.state.results.insert(*id, (winner, prize));
        Ok(())
    }
}
