//! The part of the oracle for EVM games: the tokens, and the signatures that the contract asks for.

use std::time::Duration;

use alloy_primitives::{Address, Bytes, Signature, B256, U256};
use anyhow::{ensure, Context};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use timba_protocol::evm::abi::ownerCall;
use timba_protocol::evm::client::{creation_digest, game_id_for, private_join_digest, EvmDeployment};
use timba_protocol::evm::schema::{address, integer, parse_address, required, string, tokens, MAX_SAFE_INTEGER};
use timba_protocol::evm::schema::{hex_signature, parse_bytes32};
use url::Url;

use super::body::Creation;
use super::chain::{isValidSignatureCall, Chain};
use super::token::{Decimal, Token};
use crate::http::{Http, Request};
use crate::wallet::{evm_signer_of, EvmSigner};

const TIMEOUT: Duration = Duration::from_secs(12);
/// What a contract answers for a signature of its own, see ERC-1271.
const VALID_SIGNATURE: [u8; 4] = [0x16, 0x26, 0xba, 0x7e];

pub struct Oracle {
    pub http: Http,
    pub url: Url,
    pub token: String,
}

/// The permission of the creator to join a private game, which the oracle signed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Invitation {
    /// In Unix seconds of the chain.
    pub deadline: Decimal,
    pub signature: Bytes,
}

/// The end of a game.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Win {
    pub winner: String,
    pub prize: U256,
}

/// A game that the oracle allows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authorization {
    pub game: B256,
    /// The terms with their commitment.
    pub creation: Creation,
    pub signature: Bytes,
}

fn sign(signer: &EvmSigner, digest: &B256) -> Bytes {
    signer.sign_hash(digest).as_bytes().into()
}

impl Oracle {
    async fn request(&self, path: &str, body: Option<Value>) -> anyhow::Result<Value> {
        let url = self.url.join(path).context("the path of an oracle request")?;
        let request = match body {
            Some(body) => Request::post_json(url, &body, TIMEOUT),
            None => Request::get(url, TIMEOUT),
        };
        let answer = self.http.send(request.header("authorization", format!("Bearer {}", self.token))).await?;
        ensure!(answer.is_success(), "the oracle answers {} to {path}", answer.status);
        Ok(answer.json()?)
    }

    /// The tokens of games, when the oracle works for this deployment.
    pub async fn tokens(&self, deployment: &EvmDeployment) -> anyhow::Result<Vec<Token>> {
        let metadata = self.request("/evm/config", None).await?;
        let object = metadata.as_object().context("the configuration of the oracle is not an object")?;
        let get = |field: &str| required(object, "", field);
        let theirs = EvmDeployment {
            chain_id: integer(get("chainId")?, "chainId", 1, MAX_SAFE_INTEGER)?.unsigned_abs(),
            address: address(get("address")?, "address")?,
            version: string(get("version")?, "version")?.into(),
        };
        ensure!(theirs == *deployment, "the oracle works for another deployment");
        tokens(get("tokens")?, "tokens")?.into_iter().map(Token::try_from).collect()
    }

    /// Asks for the creation of a game. The answer adds the commitment and must not change any of
    /// the terms.
    pub async fn authorize(
        &self,
        chain: &Chain,
        deployment: &EvmDeployment,
        signer: &EvmSigner,
        terms: &Creation,
    ) -> anyhow::Result<Authorization> {
        let mut body = json!(terms);
        if let Some(fields) = body.as_object_mut() {
            fields.shift_remove("commitment");
            fields.insert("proof".into(), json!(sign(signer, &creation_digest(deployment, &terms.request())?)));
        }
        let answer = self.request("/evm/authorize", Some(body)).await?;
        let creation: Creation =
            serde_json::from_value(answer["request"].clone()).context("the terms in the answer of the oracle")?;
        ensure!(!creation.commitment.is_zero(), "the oracle has no commitment for a game");
        let expected = Creation { commitment: creation.commitment, ..terms.clone() };
        ensure!(creation == expected, "the oracle changed the terms of a game");
        let game = game_id_for(deployment, creation.creator, creation.nonce.0)?;
        ensure!(answer["gameId"].as_str().and_then(parse_bytes32) == Some(game), "the oracle allows another game");
        let signature = hex_signature(&answer["signature"], "signature")?;
        let operator = chain.call(deployment.address, ownerCall {}).await?;
        let digest = creation_digest(deployment, &creation.request())?;
        ensure!(signed(chain, operator, digest, &signature).await?, "the operator did not sign a game");
        Ok(Authorization { game, creation, signature })
    }

    /// Asks for an invitation of `player` to a private game of the signer.
    pub async fn invite(
        &self,
        deployment: &EvmDeployment,
        signer: &EvmSigner,
        game: B256,
        player: Address,
        deadline: u64,
    ) -> anyhow::Result<Invitation> {
        let digest = private_join_digest(deployment, game, player, U256::from(deadline))?;
        let body = json!({
            "gameId": game,
            "player": player.to_string(),
            "deadline": deadline.to_string(),
            "proof": sign(signer, &digest),
        });
        let answer = self.request("/evm/private-join", Some(body)).await?;
        let invitation: Invitation = serde_json::from_value(answer).context("the invitation of the oracle")?;
        ensure!(invitation.deadline.0 == U256::from(deadline), "the oracle changed the end of an invitation");
        Ok(invitation)
    }

    /// Who won a completed game. `None` until the oracle read the end from the chain.
    pub async fn win(&self, game: B256) -> anyhow::Result<Option<Win>> {
        let game = self.request(&format!("/evm/games/{game}"), None).await?;
        let events = game["events"].as_array().context("a game of the oracle has no events")?;
        let mut events = events.iter().map(|event| &event["event"]);
        let Some(end) = events.find(|event| event["kind"] == "completed") else { return Ok(None) };
        let winner = end["winner"].as_str().filter(|winner| parse_address(winner).is_some());
        let prize = serde_json::from_value(end["prize"].clone()).ok();
        Ok(winner.zip(prize).map(|(winner, Decimal(prize))| Win { winner: winner.into(), prize }))
    }
}

/// Whether `signer`, a person or a contract, signed this digest.
async fn signed(chain: &Chain, signer: Address, digest: B256, signature: &Bytes) -> anyhow::Result<bool> {
    let person = Signature::from_raw(signature).ok().and_then(|signature| evm_signer_of(&digest, &signature));
    if person == Some(signer) {
        return Ok(true);
    }
    let call = isValidSignatureCall { hash: digest, signature: signature.clone() };
    Ok(chain.call(signer, call).await? == VALID_SIGNATURE)
}
