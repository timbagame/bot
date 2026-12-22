//! Turns instructions and program events into readable JSON for the transcript.

use serde_json::{json, Map, Value};
use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use timba_protocol::contracts::{discriminators as ix, CreateGameArgs, PROGRAM_ID};
use timba_protocol::events::{decode_program_event, get_trusted_program_data, PlayerMembership, ProgramEvent};
use timba_protocol::{codec::Reader, Address, ContractVersion, Instruction};

use super::programs::{EXCHANGE_PROGRAM_ID, MEMO_PROGRAM_ID};
use super::timba::WITHDRAW_TOKEN_FEE;
use super::token::is_token_program;

fn unknown(instruction: &Instruction) -> Value {
    json!({ "program": instruction.program_id.to_base58(), "data": hex::encode(&instruction.data) })
}

pub fn instruction(instruction: &Instruction, version: ContractVersion) -> Value {
    let address = |index: usize| instruction.accounts.get(index).map(|meta| meta.address.to_base58());
    let mut data = Reader::new(&instruction.data);
    let program = instruction.program_id;
    let known = if program == SYSTEM_PROGRAM_ID {
        match data.u32() {
            Ok(2) => data.u64().ok().map(
                |lamports| json!({ "sol transfer": { "from": address(0), "to": address(1), "lamports": lamports } }),
            ),
            _ => None,
        }
    } else if program == COMPUTE_BUDGET_PROGRAM_ID {
        match data.u8() {
            Ok(2) => data.u32().ok().map(|units| json!({ "compute unit limit": units })),
            Ok(3) => data.u64().ok().map(|price| json!({ "compute unit price": price })),
            _ => None,
        }
    } else if program == MEMO_PROGRAM_ID {
        Some(json!({ "memo": String::from_utf8_lossy(&instruction.data) }))
    } else if program == ASSOCIATED_TOKEN_PROGRAM_ID {
        let name = if data.u8().is_ok_and(|kind| kind == 1) {
            "create token account if missing"
        } else {
            "create token account"
        };
        Some(json!({ name: { "payer": address(0), "account": address(1), "owner": address(2), "mint": address(3) } }))
    } else if is_token_program(&program) {
        match data.u8() {
            Ok(3) => data.u64().ok().map(|amount| {
                json!({ "token transfer": { "from": address(0), "to": address(1), "authority": address(2), "amount": amount } })
            }),
            Ok(9) => Some(json!({ "close token account": { "account": address(0), "rent to": address(1), "authority": address(2) } })),
            Ok(12) => data.u64().ok().map(|amount| {
                json!({ "token transfer checked": {
                    "from": address(0), "mint": address(1), "to": address(2), "authority": address(3), "amount": amount,
                    "decimals": data.u8().ok(),
                }})
            }),
            Ok(17) => Some(json!({ "sync wrapped sol": address(0) })),
            _ => None,
        }
    } else if program == PROGRAM_ID {
        game_instruction(instruction, version)
    } else if program == EXCHANGE_PROGRAM_ID {
        data.bytes(8).ok().and_then(|_| Some((data.u64().ok()?, data.u64().ok()?))).map(|(amount_in, amount_out)| {
            json!({ "swap": { "owner": address(0), "from": address(1), "to": address(2), "in": amount_in, "out": amount_out } })
        })
    } else {
        None
    };
    known.unwrap_or_else(|| unknown(instruction))
}

fn game_instruction(instruction: &Instruction, version: ContractVersion) -> Option<Value> {
    let kind: [u8; 8] = instruction.data.get(..8)?.try_into().ok()?;
    let meta = |index: usize| instruction.accounts.get(index);
    let address = |index: usize| meta(index).map(|meta| meta.address.to_base58());
    let shared = if version == ContractVersion::V0_2_0 { 6 } else { 4 };
    let value = match kind {
        ix::CREATE_GAME | ix::INITIALIZE_GAME => {
            let args = CreateGameArgs::decode(&instruction.data).ok()?;
            json!({ "create game": {
                "game": address(0), "creator": address(1), "operator": address(3), "mint": address(4),
                "type": args.game_type.name(), "amount": args.amount, "max players": args.max_tickets,
                "min players": args.min_tickets, "timeout": args.timeout, "private": args.is_private,
                "creator account": address(4 + shared),
            }})
        }
        ix::JOIN_GAME => {
            let operator = meta(2).filter(|meta| meta.address != PROGRAM_ID).map(|meta| meta.address.to_base58());
            json!({ "join game": {
                "game": address(0), "player": address(1), "operator": operator, "mint": address(3),
                "player account": address(3 + shared),
            }})
        }
        ix::REFUND_PLAYER | ix::UNJOIN_GAME => json!({ "refund player": {
            "game": address(0), "player": address(1), "authority": address(2), "mint": address(4),
            "player account": address(4 + shared),
        }}),
        ix::CLOSE_GAME => json!({ "close game": {
            "game": address(0), "creator": address(1), "mint": address(3), "creator account": address(3 + shared),
        }}),
        ix::OPERATOR_CLOSE_GAME => json!({ "operator close game": {
            "game": address(0), "operator": address(1), "mint": address(3), "creator": address(3 + shared),
        }}),
        ix::COMPLETE_GAME => json!({ "complete game": {
            "game": address(0), "mint": address(1), "operator": address(2 + shared), "winner": address(3 + shared),
        }}),
        WITHDRAW_TOKEN_FEE => json!({ "withdraw fee": { "mint": address(0), "operator": address(1 + shared) } }),
        _ => return None,
    };
    Some(value)
}

fn membership(event: &PlayerMembership) -> Value {
    json!({
        "game": event.game_key.to_base58(), "player": event.player.to_base58(), "pot": event.total_amount,
        "players": event.tickets_count, "index": event.ticket_index,
        "moved": event.moved_participant.map(|address| address.to_base58()),
    })
}

/// The events of the Timba program in the logs of one transaction.
pub fn events(logs: &[String]) -> Vec<Value> {
    get_trusted_program_data(logs, &PROGRAM_ID.to_base58())
        .iter()
        .filter_map(|data| decode_program_event(data).ok().flatten())
        .map(|event| {
            let body = match &event {
                ProgramEvent::GameCreated(e) => json!({
                    "game": e.game_key.to_base58(), "creator": e.creator.to_base58(), "stake": e.ticket_amount,
                    "pot": e.total_amount, "private": e.is_private,
                }),
                ProgramEvent::GameCompleted(e) => json!({
                    "game": e.game_key.to_base58(), "winner": e.winner.to_base58(), "players": e.tickets_count,
                    "prize": e.winner_amount, "fee": e.fee_amount,
                }),
                ProgramEvent::GameClosed(e) => json!({ "game": e.game_key.to_base58() }),
                ProgramEvent::PlayerJoined(e) | ProgramEvent::PlayerRefunded(e) => membership(e),
                ProgramEvent::TokenFeeWithdrawn(e) => json!({ "mint": e.token_mint.to_base58(), "amount": e.amount }),
                ProgramEvent::OperatorGameClosed(e) => {
                    json!({ "game": e.game_key.to_base58(), "refunded": e.refunded_amount })
                }
            };
            let mut out = Map::new();
            out.insert(event.name().to_owned(), body);
            Value::Object(out)
        })
        .collect()
}

/// Money that left or entered every account of a transaction, per account address.
pub fn balance_changes(execution: &super::ledger::Execution) -> Value {
    let mut out = Map::new();
    for (address, before) in &execution.before {
        let Some(after) = execution.after.get(address) else { continue };
        let mut change = Map::new();
        let difference = |new: u64, old: u64| json!(i128::from(new) - i128::from(old));
        if after.lamports != before.lamports {
            change.insert("lamports".into(), difference(after.lamports, before.lamports));
        }
        let amount = |holding: &super::ledger::Holding| holding.token.as_ref().map_or(0, |token| token.amount);
        if amount(after) != amount(before) {
            change.insert("tokens".into(), difference(amount(after), amount(before)));
        }
        if !change.is_empty() {
            out.insert(address.to_base58(), Value::Object(change));
        }
    }
    Value::Object(out)
}

/// Address of a game created by this instruction, if it is one.
pub fn created_game(instruction: &Instruction) -> Option<Address> {
    let kind: [u8; 8] = instruction.data.get(..8)?.try_into().ok()?;
    let creates = instruction.program_id == PROGRAM_ID && matches!(kind, ix::CREATE_GAME | ix::INITIALIZE_GAME);
    creates.then(|| instruction.accounts.first().map(|meta| meta.address)).flatten()
}
