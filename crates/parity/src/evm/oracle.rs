//! The routes of the oracle for games on this chain.

use alloy_primitives::{keccak256, B256, U256};
use serde_json::{json, Value};
use timba_protocol::evm::abi::CreateRequest;
use timba_protocol::evm::client::{creation_digest, game_id_for, private_join_digest};
use timba_protocol::evm::schema::{parse_bytes32, parse_intent, parse_private_join, parse_uint, EvmIntent};

use super::contract::OPEN;
use super::{signer_of, Evm};

type Answer = (u16, Value);

fn refused(status: u16, reason: &str) -> Answer {
    (status, json!({ "error": reason }))
}

impl Evm {
    /// Answers `/evm/...`. `None` for a route that does not exist.
    pub fn oracle(&self, method: &str, path: &str, body: &Value) -> Option<Answer> {
        Some(match (method, path) {
            ("GET", "/evm/config") => (200, self.metadata()),
            ("POST", "/evm/authorize") => self.authorize(body).unwrap_or_else(|reason| refused(400, reason)),
            ("POST", "/evm/private-join") => self.invite(body).unwrap_or_else(|reason| refused(400, reason)),
            ("GET", path) => self.game_events(&parse_bytes32(path.strip_prefix("/evm/games/")?)?),
            _ => return None,
        })
    }

    fn metadata(&self) -> Value {
        let token = |token: &super::Token| {
            json!({
                "address": token.address.to_string(), "symbol": token.symbol, "decimals": token.decimals,
                "minimumAmount": token.minimum.to_string(),
            })
        };
        json!({
            "chainId": self.deployment.chain_id, "address": self.deployment.address.to_string(),
            "version": self.deployment.version, "confirmations": 2, "buffer": 300,
            "tokens": self.tokens.iter().map(token).collect::<Vec<_>>(),
        })
    }

    /// Whether this address signed the hash.
    fn is_proof(hash: &B256, proof: &[u8], signer: alloy_primitives::Address) -> bool {
        let signature = alloy_primitives::Signature::from_raw(proof).ok();
        signature.and_then(|signature| signer_of(hash, &signature)) == Some(signer)
    }

    fn authorize(&self, body: &Value) -> Result<Answer, &'static str> {
        let intent = parse_intent(body).map_err(|_| "Invalid request")?;
        let EvmIntent { creator, token, nonce, .. } = intent;
        let game = game_id_for(&self.deployment, creator, nonce).map_err(|_| "Invalid game")?;
        let mut request = CreateRequest {
            creator,
            token,
            gameType: intent.game_type,
            amount: intent.amount,
            minPlayers: intent.min_players,
            maxPlayers: intent.max_players,
            timeout: intent.timeout,
            isPrivate: intent.is_private,
            commitment: B256::ZERO,
            nonce,
            deadline: intent.deadline,
        };
        let digest = creation_digest(&self.deployment, &request).map_err(|_| "Invalid request")?;
        if !Self::is_proof(&digest, &intent.proof, creator) {
            return Err("Invalid proof");
        }
        let minimum = self.tokens.iter().find(|listed| listed.address == token).map(|listed| listed.minimum);
        if minimum.is_none_or(|minimum| intent.amount < minimum) {
            return Err("Amount below minimum");
        }
        request.commitment = keccak256([&b"made-up secret of "[..], game.as_slice()].concat());
        let digest = creation_digest(&self.deployment, &request).map_err(|_| "Invalid request")?;
        let mut terms = body.clone();
        if let Some(terms) = terms.as_object_mut() {
            terms.remove("proof");
            terms.insert("commitment".into(), json!(request.commitment));
        }
        let signature = json!(alloy_primitives::Bytes::from(self.sign(&digest).as_bytes()));
        Ok((200, json!({ "gameId": game, "request": terms, "signature": signature })))
    }

    fn invite(&self, body: &Value) -> Result<Answer, &'static str> {
        let join = parse_private_join(body).map_err(|_| "Invalid request")?;
        let deadline: U256 = parse_uint(&join.deadline).ok_or("Invalid request")?;
        let digest = private_join_digest(&self.deployment, join.game_id, join.player, deadline);
        let digest = digest.map_err(|_| "Invalid request")?;
        let game = self.state.games.get(&join.game_id).ok_or("Unknown game")?;
        if game.status != OPEN || !game.isPrivate {
            return Err("Not an open private game");
        }
        if !Self::is_proof(&digest, &join.proof, game.creator) {
            return Err("Invalid proof");
        }
        let signature = json!(alloy_primitives::Bytes::from(self.sign(&digest).as_bytes()));
        Ok((200, json!({ "deadline": join.deadline, "signature": signature })))
    }

    fn game_events(&self, id: &B256) -> Answer {
        if !self.state.games.contains_key(id) {
            return refused(404, "Unknown game");
        }
        let hash = keccak256(id);
        let mut events = vec![json!({ "transactionHash": hash, "event": { "kind": "created" } })];
        if let Some((winner, prize)) = self.state.results.get(id).filter(|_| !self.results_are_late) {
            let event = json!({ "kind": "completed", "winner": winner.to_string(), "prize": prize.to_string() });
            events.push(json!({ "transactionHash": hash, "event": event }));
        }
        (200, json!({ "events": events }))
    }
}
