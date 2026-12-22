//! The HTTP API of the oracle.
//!
//! The oracle knows the secret that picks the winner of a game. It gives the commitment of a new
//! game, signs its creation, and says which tokens it takes now.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures::future::{BoxFuture, Shared};
use futures::FutureExt;
use hex::FromHex;
use serde_json::{json, Value};
use timba_protocol::contracts::{find_game_pda, PROGRAM_ID};
use timba_protocol::http::oracle::{
    evaluate_token_policy, TokenPolicyDecision, TokenPolicyTerms, COMPLETE_GAME_NOW_RESPONSE,
    CREATION_POLICY_REJECTION, GENERATE_HASH_RESPONSE, ORACLE_HEALTH_RESPONSE, ORACLE_STATS_RESPONSE,
    SIGN_GAME_TRANSACTION_RESPONSE, TOKEN_POLICIES_RESPONSE,
};
use timba_protocol::schema::{self, Schema};
use timba_protocol::Address;
use timba_runtime::{info, warn};

use crate::cache::Cache;
use crate::http::{Http, HttpError, Request};

const LIMIT: Duration = Duration::from_secs(30);
const HEALTH_LIMIT: Duration = Duration::from_secs(5);
/// The oracle also finds full games by itself, so nobody waits long for it here.
const WAKE_LIMIT: Duration = Duration::from_secs(3);
const POLICY_LIFE: Duration = Duration::from_secs(5);

/// Why the oracle takes no new game with a token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum PolicyProblem {
    #[error("the token is not supported")]
    Unsupported,
    #[error("the token is disabled")]
    Disabled,
    #[error("the amount is below the minimum of the token")]
    BelowMinimum,
    /// Nobody knows the policy now.
    #[error("the token policy is not available")]
    Unavailable,
}

impl PolicyProblem {
    fn from_code(code: &str) -> Option<Self> {
        match code {
            "unsupported_mint" => Some(Self::Unsupported),
            "token_disabled" => Some(Self::Disabled),
            "amount_below_minimum" => Some(Self::BelowMinimum),
            "policy_unavailable" => Some(Self::Unavailable),
            _ => None,
        }
    }

    pub fn text(self) -> &'static str {
        match self {
            Self::Unsupported => "❌ This token is not supported for new games.",
            Self::Disabled => "❌ This token is temporarily disabled for new games.",
            Self::BelowMinimum => "❌ The game amount is below the current minimum for this token.",
            Self::Unavailable => "❌ Token policy is unavailable. Please try again later.",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OracleError {
    #[error("the oracle refuses the game: {0}")]
    Policy(PolicyProblem),
    #[error("the oracle answered with status {0}")]
    Status(u16),
    #[error("the answer of the oracle is not usable: {0}")]
    Answer(String),
    #[error(transparent)]
    Http(#[from] HttpError),
}

/// The rules of the oracle for one token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenPolicy {
    pub mint: String,
    pub enabled: bool,
    /// The smallest amount to offer to users, in base units.
    pub minimum: u64,
    /// The oracle still signs games from this amount on, which is at most `minimum`.
    pub accepted_minimum: u64,
}

impl TokenPolicyTerms for TokenPolicy {
    fn mint(&self) -> &str {
        &self.mint
    }

    fn enabled(&self) -> bool {
        self.enabled
    }

    fn accepted_minimum_amount_raw(&self) -> u64 {
        self.accepted_minimum
    }
}

/// The promise of the oracle for one new game: the hash of the secret that will pick the winner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Commitment {
    pub random_hash: [u8; 32],
    /// The address of the game, which follows from the hash.
    pub game: Address,
    /// The key that signs the creation.
    pub operator: Address,
}

/// What the oracle counts, for `/oracle` and `/status`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OracleStats {
    pub total_secrets: u64,
    pub used_secrets: u64,
    pub pending_games: u64,
    pub completed_games: u64,
    pub cancelled_games: u64,
    pub event_listening: bool,
    pub active_listeners: u64,
}

type Policies = Result<Arc<Vec<TokenPolicy>>, PolicyProblem>;

/// The client of the oracle. Clones share the policies.
#[derive(Clone)]
pub struct Oracle(Arc<Inner>);

struct Inner {
    http: Http,
    url: String,
    token: Option<String>,
    policies: Cache<(), Arc<Vec<TokenPolicy>>>,
    /// The request that everybody who needs the policies now waits for.
    loading: Mutex<Option<Shared<BoxFuture<'static, Policies>>>>,
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, OracleError> {
    value[key].as_str().ok_or_else(|| OracleError::Answer(format!("no {key}")))
}

fn address(value: &Value, key: &str) -> Result<Address, OracleError> {
    Address::parse(text(value, key)?).map_err(|error| OracleError::Answer(error.to_string()))
}

fn policy(value: &Value) -> Result<TokenPolicy, OracleError> {
    let amount = |key: &str| text(value, key)?.parse().map_err(|_| OracleError::Answer(format!("no number in {key}")));
    Ok(TokenPolicy {
        mint: text(value, "mint")?.into(),
        enabled: value["enabled"] == true,
        minimum: amount("minimumAmountRaw")?,
        accepted_minimum: amount("acceptedMinimumAmountRaw")?,
    })
}

impl Oracle {
    pub fn new(http: Http, url: &str, token: Option<String>) -> Self {
        let url = url.trim_end_matches('/').to_string();
        Self(Arc::new(Inner { http, url, token, policies: Cache::new(1), loading: Mutex::default() }))
    }

    /// Whether the oracle answers and says that it is healthy.
    pub async fn is_healthy(&self) -> bool {
        // The only public endpoint, so it gets no token.
        let request = Request::get(self.url("/health"), HEALTH_LIMIT);
        match self.ask(request, &ORACLE_HEALTH_RESPONSE).await {
            Ok(_) => true,
            Err(error) => {
                warn!("❌ Oracle health check failed: {error}");
                false
            }
        }
    }

    /// `None` when the oracle does not answer.
    pub async fn stats(&self) -> Option<OracleStats> {
        let request = self.signed(Request::get(self.url("/stats"), LIMIT));
        let answer = match self.ask(request, &ORACLE_STATS_RESPONSE).await {
            Ok(answer) => answer,
            Err(error) => {
                warn!("Error fetching oracle stats: {error}");
                return None;
            }
        };
        let stats = &answer["stats"];
        let count = |key: &str| stats[key].as_u64();
        Some(OracleStats {
            total_secrets: count("totalSecrets")?,
            used_secrets: count("usedSecrets")?,
            pending_games: count("pendingGames")?,
            completed_games: count("completedGames")?,
            cancelled_games: count("cancelledGames")?,
            event_listening: stats["eventListening"] == true,
            active_listeners: count("activeListeners")?,
        })
    }

    /// The rules for all tokens, at most 5 seconds old.
    pub async fn token_policies(&self) -> Policies {
        if let Some(policies) = self.0.policies.get(&()) {
            return Ok(policies);
        }
        let request = {
            let mut loading = self.0.loading.lock().unwrap_or_else(PoisonError::into_inner);
            loading.get_or_insert_with(|| self.clone().load_policies().boxed().shared()).clone()
        };
        request.await
    }

    async fn load_policies(self) -> Policies {
        let request = self.signed(Request::get(self.url("/token-policies"), LIMIT));
        let policies = self.ask(request, &TOKEN_POLICIES_RESPONSE).await.and_then(|answer| {
            answer["policies"].as_array().into_iter().flatten().map(policy).collect::<Result<Vec<_>, _>>()
        });
        let policies = match policies {
            Ok(policies) => Ok(Arc::new(policies)),
            Err(OracleError::Policy(problem)) => Err(problem),
            Err(error) => {
                warn!("Unable to load the Oracle token policy: {error}");
                Err(PolicyProblem::Unavailable)
            }
        };
        if let Ok(policies) = &policies {
            self.0.policies.put((), policies.clone(), POLICY_LIFE);
        }
        self.0.loading.lock().unwrap_or_else(PoisonError::into_inner).take();
        policies
    }

    /// The rules for a token that the oracle takes now, and for this amount if there is one.
    pub async fn token_policy(&self, mint: &Address, amount: Option<u64>) -> Result<TokenPolicy, PolicyProblem> {
        let policies = self.token_policies().await?;
        match evaluate_token_policy(&policies, &mint.to_base58(), amount) {
            TokenPolicyDecision::Accepted(policy) => Ok(policy.clone()),
            TokenPolicyDecision::Rejected { code, .. } => {
                Err(PolicyProblem::from_code(code).unwrap_or(PolicyProblem::Unavailable))
            }
        }
    }

    /// Asks for the commitment of a new game.
    pub async fn commit(&self) -> Result<Commitment, OracleError> {
        let request = Request::post_json(self.url("/generate-hash"), &json!({}), LIMIT);
        let answer = self.ask(self.signed(request), &GENERATE_HASH_RESPONSE).await?;
        // The expected shape has 64 hex digits here.
        let random_hash = <[u8; 32]>::from_hex(text(&answer, "randomHash")?).unwrap_or_default();
        let game = find_game_pda(&random_hash, &PROGRAM_ID);
        if address(&answer, "gameAddress")? != game {
            return Err(OracleError::Answer("the hash belongs to another game".into()));
        }
        Ok(Commitment { random_hash, game, operator: address(&answer, "oracleOperator")? })
    }

    /// Asks the oracle to sign a game creation. Give the answer to
    /// [`GameTransaction::finalize`](crate::wallet::GameTransaction::finalize), which checks it.
    pub async fn sign_creation(&self, wire: &str) -> Result<String, OracleError> {
        let request = Request::post_json(self.url("/sign-game-transaction"), &json!({ "txBase64": wire }), LIMIT);
        let answer = self.ask(self.signed(request), &SIGN_GAME_TRANSACTION_RESPONSE).await?;
        Ok(text(&answer, "txBase64")?.into())
    }

    /// Tells the oracle that a game is full, so that it picks the winner at once.
    pub async fn wake(&self, game: &Address) {
        let body = json!({ "gameAddress": game.to_base58() });
        let request = Request::post_json(self.url("/games/complete-now"), &body, WAKE_LIMIT);
        match self.ask(self.signed(request), &COMPLETE_GAME_NOW_RESPONSE).await {
            Ok(answer) => info!("Oracle wake-up for {game}: {}", answer["status"]),
            // The oracle may settle the game before it answers.
            Err(OracleError::Http(HttpError::Timeout { .. })) => {}
            Err(error) => warn!("Oracle completion wake-up failed for {game}: {error}"),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.0.url)
    }

    fn signed(&self, request: Request) -> Request {
        match &self.0.token {
            Some(token) => request.header("authorization", format!("Bearer {token}")),
            None => request,
        }
    }

    /// The body of an answer that has the expected shape.
    async fn ask(&self, request: Request, shape: &Schema) -> Result<Value, OracleError> {
        let response = self.0.http.send(request).await?;
        if response.status == 200 {
            let body = response.json()?;
            return schema::parse(shape, &body).map_err(|error| OracleError::Answer(error.to_string()));
        }
        let rejection = response.json().ok().and_then(|body| schema::parse(&CREATION_POLICY_REJECTION, &body).ok());
        let problem = rejection.as_ref().and_then(|body| PolicyProblem::from_code(body["code"].as_str()?));
        Err(problem.map_or(OracleError::Status(response.status), OracleError::Policy))
    }
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::WRAPPED_SOL_MINT;

    use super::super::testing::{body, envelope, table, Table, ONE, TIMBA};
    use super::*;
    use crate::http::Response;

    const UNKNOWN: Address = Address([9; 32]);

    /// The next answers of one endpoint.
    fn answer(table: &Table, path: &str, status: u16, body: Value) {
        table.test.http.json(path, status, body);
    }

    fn rejection(code: &str) -> Value {
        let mut body = envelope(json!({ "error": "no", "code": code, "mint": TIMBA.to_base58() }));
        body["success"] = json!(false);
        body
    }

    #[tokio::test(start_paused = true)]
    async fn health_needs_an_answer_that_says_healthy() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        assert!(oracle.is_healthy().await);
        answer(&table, "/health", 200, envelope(json!({ "status": "starting" })));
        assert!(!oracle.is_healthy().await);
        answer(&table, "/health", 503, envelope(json!({ "status": "healthy" })));
        assert!(!oracle.is_healthy().await);
    }

    #[tokio::test(start_paused = true)]
    async fn reads_the_statistics() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        let expected = OracleStats {
            total_secrets: 9,
            used_secrets: 4,
            pending_games: 3,
            completed_games: 2,
            cancelled_games: 1,
            event_listening: true,
            active_listeners: 1,
        };
        assert_eq!(oracle.stats().await, Some(expected));
        answer(&table, "/stats", 500, json!({}));
        assert_eq!(oracle.stats().await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_must_be_known_enabled_and_above_its_minimum() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        let policy = oracle.token_policy(&TIMBA, Some(ONE)).await.unwrap();
        assert_eq!((policy.minimum, policy.accepted_minimum, policy.enabled), (ONE, ONE, true));
        assert_eq!(oracle.token_policy(&TIMBA, None).await, Ok(policy));
        assert_eq!(oracle.token_policy(&TIMBA, Some(ONE - 1)).await, Err(PolicyProblem::BelowMinimum));
        assert_eq!(oracle.token_policy(&UNKNOWN, None).await, Err(PolicyProblem::Unsupported));
        table.chain().policies = vec![(TIMBA, false, ONE)];
        assert!(oracle.token_policy(&TIMBA, None).await.is_ok(), "the policies are 5 seconds old at most");
        table.wait(POLICY_LIFE).await;
        assert_eq!(oracle.token_policy(&TIMBA, None).await, Err(PolicyProblem::Disabled));
        assert_eq!(oracle.token_policy(&WRAPPED_SOL_MINT, None).await, Err(PolicyProblem::Unsupported));
        assert_eq!(table.oracle_requests("/token-policies").len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn everybody_waits_for_the_same_policies() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        let both = tokio::join!(oracle.token_policies(), oracle.token_policies());
        assert!(both.0.is_ok() && both.1.is_ok());
        assert_eq!(table.oracle_requests("/token-policies").len(), 1);

        table.wait(POLICY_LIFE).await;
        answer(&table, "/token-policies", 503, rejection("policy_unavailable"));
        assert_eq!(oracle.token_policies().await, Err(PolicyProblem::Unavailable));
        answer(&table, "/token-policies", 200, envelope(json!({ "policies": "none" })));
        assert_eq!(oracle.token_policies().await, Err(PolicyProblem::Unavailable));
        answer(&table, "/token-policies", 200, envelope(json!({ "policies": [] })));
        assert_eq!(oracle.token_policies().await, Ok(Arc::default()), "a failure is not remembered");
    }

    #[tokio::test(start_paused = true)]
    async fn the_commitment_belongs_to_the_address_of_the_game() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        let first = oracle.commit().await.unwrap();
        let second = oracle.commit().await.unwrap();
        assert_ne!(first.game, second.game);
        assert_eq!(first.game, find_game_pda(&first.random_hash, &PROGRAM_ID));
        assert_eq!(first.operator, table.chain().settings.operator);
        let other = json!({
            "randomHash": hex::encode(first.random_hash), "gameAddress": second.game.to_base58(),
            "oracleOperator": first.operator.to_base58(),
        });
        answer(&table, "/generate-hash", 200, envelope(other));
        let error = oracle.commit().await.unwrap_err();
        assert_eq!(error, OracleError::Answer("the hash belongs to another game".into()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_refusal_names_the_rule() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        let codes = [
            ("unsupported_mint", PolicyProblem::Unsupported, "not supported"),
            ("token_disabled", PolicyProblem::Disabled, "temporarily disabled"),
            ("amount_below_minimum", PolicyProblem::BelowMinimum, "below the current minimum"),
            ("policy_unavailable", PolicyProblem::Unavailable, "try again later"),
        ];
        for (code, problem, text) in codes {
            answer(&table, "/sign-game-transaction", 422, rejection(code));
            assert_eq!(oracle.sign_creation("wire").await, Err(OracleError::Policy(problem)));
            assert!(problem.text().contains(text), "{}", problem.text());
        }
        assert_eq!(PolicyProblem::from_code("odd"), None);
        assert_eq!(table.oracle_requests("/sign-game-transaction")[0], json!({ "txBase64": "wire" }));
        answer(&table, "/sign-game-transaction", 500, json!({ "error": "no" }));
        assert_eq!(oracle.sign_creation("wire").await, Err(OracleError::Status(500)));
        answer(&table, "/sign-game-transaction", 200, envelope(json!({ "txBase64": "c2lnbmVk" })));
        assert_eq!(oracle.sign_creation("wire").await.unwrap(), "c2lnbmVk");
    }

    #[tokio::test(start_paused = true)]
    async fn a_wake_up_never_fails() {
        let table = table();
        let oracle = &table.test.app.games.oracle;
        oracle.wake(&UNKNOWN).await;
        assert_eq!(table.oracle_requests("/games/complete-now"), [json!({ "gameAddress": UNKNOWN.to_base58() })]);
        answer(&table, "/games/complete-now", 500, json!({}));
        oracle.wake(&UNKNOWN).await;
        table.test.http.on(|request| {
            request.url.ends_with("/complete-now").then(|| Err(HttpError::Timeout { host: "oracle".into() }))
        });
        oracle.wake(&UNKNOWN).await;
    }

    #[tokio::test]
    async fn the_token_is_optional() {
        let http = Arc::new(crate::testing::FakeHttp::default());
        http.on(|request| {
            assert_eq!(request.headers, []);
            assert_eq!(body(request), Value::Null);
            let body = envelope(json!({ "policies": [] })).to_string().into_bytes();
            Some(Ok(Response { status: 200, headers: Vec::new(), body }))
        });
        assert_eq!(Oracle::new(http, "http://localhost:3001", None).token_policies().await, Ok(Arc::default()));
    }
}
