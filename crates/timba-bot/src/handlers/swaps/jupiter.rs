//! Jupiter's swap API: orders, which are quotes with their transaction, instructions for a
//! transaction that the bot builds itself, and the execution of a signed order.
//!
//! Nothing here is trusted: [`crate::wallet::Wallet::sign_swap`] checks a transaction before
//! anyone signs it.

use std::collections::BTreeMap;
use std::time::Duration;

use base64::Engine;
use serde::de::{DeserializeOwned, Error};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use timba_protocol::transaction::Transaction;
use timba_protocol::{AccountMeta, Address, Instruction};
use timba_runtime::solana::lookup_table::LookupTable;

use crate::app::App;
use crate::http::{Http, HttpError, Request, Response};
use crate::tokens::registry::{REFERRAL_ACCOUNT, REFERRAL_WSOL_ACCOUNT};
use crate::wallet::Prepared;

/// The fee of a user's swap, in hundredths of a percent. With a referral, Jupiter takes between
/// this and [`MAX_FEE_BPS`].
pub const FEE_BPS: u16 = 100;
const MAX_FEE_BPS: u16 = 255;
const QUOTE_LIMIT: Duration = Duration::from_secs(10);
/// Jupiter answers after the confirmation. Without an answer the chain knows what happened.
const EXECUTE_LIMIT: Duration = Duration::from_secs(45);
/// Market makers of JupiterZ pay the network fee and sign last, so nobody knows the signature
/// before the transaction is sent. The bot saves the signature first. The instructions of DFlow do
/// not say which token their limit is about.
const EXCLUDED_ROUTERS: &str = "jupiterz,dflow";
/// Leaves only [`JUPITER_PROGRAM`](crate::tokens::registry::JUPITER_PROGRAM). The other routers
/// have programs of their own.
const ALL_OTHER_ROUTERS: &str = "jupiterz,dflow,okx";
/// The taker also pays when a market of this exchange needs more space. The operator pays only for
/// what a simulation shows, so its own swaps leave the exchange out.
const EXCLUDED_DEXES: &str = "Manifest";
/// Text of Jupiter in the logs.
const LOGGED_TEXT: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum JupiterError {
    /// No answer, or too many requests. The same question can work later.
    #[error("Jupiter is not available: {0}")]
    Unavailable(String),
    #[error("Jupiter found no route")]
    NoRoute,
    #[error("Jupiter does not trade this token")]
    NotTradable,
    #[error("Jupiter says that the wallet cannot pay the amount")]
    NotEnoughFunds,
    #[error("Jupiter says that the wallet cannot pay the network fee")]
    NotEnoughSol,
    #[error("Jupiter says that the amount is too small")]
    TooSmall,
    #[error("Jupiter refused: {0}")]
    Refused(String),
    #[error("unexpected answer from Jupiter: {0}")]
    BadAnswer(String),
}

fn bad_answer(reason: impl std::fmt::Display) -> JupiterError {
    JupiterError::BadAnswer(reason.to_string())
}

/// A swap of an exact amount.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Trade {
    pub input: Address,
    pub output: Address,
    /// In base units of the input.
    pub amount: u64,
    pub taker: Address,
}

/// Who pays for the network in the swap of a user, and who may swap.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Terms {
    /// The operator, when it pays for the network and lends the user SOL.
    pub sponsor: Option<Address>,
    /// Whether the routers with programs of their own may swap too.
    pub all_routers: bool,
}

/// A quote with its transaction. The amounts are what Jupiter says.
#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    pub trade: Trade,
    pub amount_out: u64,
    /// The swap fails on the chain when it would give less.
    pub least_out: u64,
    pub slippage_bps: u64,
    /// How much the swap changes the value, in percent. Negative for a loss. Only to show it.
    pub price_impact: Option<f64>,
    pub fee_mint: Option<Address>,
    pub fee_amount: Option<u64>,
    /// `None` when Jupiter does not say it, which only a swap without [`Terms`] can have.
    pub fee_bps: Option<u16>,
    /// The fee with everything that Jupiter takes, which is what a user reads.
    pub whole_fee_bps: Option<u16>,
    /// What the payer spends besides the swap, in lamports.
    pub cost: u64,
    /// The part of the cost that is not a deposit for new accounts.
    pub network_fee: u64,
    pub request_id: String,
    pub transaction: Transaction,
    pub last_valid_block_height: Option<u64>,
}

impl Order {
    /// Whether another wallet than the taker signs too. For a taker with little SOL, Jupiter pays
    /// for the network by itself. It signs last, so nobody knows the signature before that.
    pub fn has_other_signer(&self) -> bool {
        self.transaction.signatures.iter().any(|(signer, _)| *signer != self.trade.taker)
    }
}

/// The instructions of a swap, for a transaction that the bot puts together.
#[derive(Debug, Clone, PartialEq)]
pub struct Build {
    pub amount_out: u64,
    pub least_out: u64,
    /// In percent, as in an [`Order`].
    pub price_impact: Option<f64>,
    /// The settings of the compute budget.
    pub budget: Vec<Instruction>,
    pub swap: Vec<Instruction>,
    /// Turns the wrapped SOL that the swap gives into SOL.
    pub unwrap: Vec<Instruction>,
    /// To run after everything else.
    pub other: Vec<Instruction>,
    pub tables: Vec<LookupTable>,
}

/// A whole number, which Jupiter writes as text or as a number.
#[derive(Clone, Copy)]
struct Whole(u64);

impl<'de> Deserialize<'de> for Whole {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        let number = value.as_u64().or_else(|| value.as_str()?.parse().ok());
        number.map(Self).ok_or_else(|| D::Error::custom("not a whole number"))
    }
}

fn whole(number: Option<Whole>) -> Option<u64> {
    number.map(|Whole(number)| number)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFailure {
    error: Option<String>,
    error_message: Option<String>,
    error_code: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFee {
    amount: Option<Whole>,
    fee_bps: Option<u16>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawOrder {
    input_mint: Address,
    output_mint: Address,
    in_amount: Whole,
    out_amount: Whole,
    other_amount_threshold: Whole,
    swap_mode: String,
    slippage_bps: Whole,
    price_impact: Option<f64>,
    fee_mint: Option<String>,
    fee_bps: Option<u16>,
    platform_fee: Option<RawFee>,
    signature_fee_lamports: Option<Whole>,
    prioritization_fee_lamports: Option<Whole>,
    rent_fee_lamports: Option<Whole>,
    request_id: Option<String>,
    transaction: Option<String>,
    last_valid_block_height: Option<Whole>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMeta {
    pubkey: Address,
    is_signer: bool,
    is_writable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawInstruction {
    program_id: Address,
    accounts: Vec<RawMeta>,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBuild {
    input_mint: Address,
    output_mint: Address,
    in_amount: Whole,
    out_amount: Whole,
    other_amount_threshold: Whole,
    swap_mode: String,
    /// A part of one, positive for a loss.
    price_impact_pct: Option<String>,
    compute_budget_instructions: Vec<RawInstruction>,
    setup_instructions: Vec<RawInstruction>,
    swap_instruction: RawInstruction,
    cleanup_instruction: Option<RawInstruction>,
    other_instructions: Vec<RawInstruction>,
    tip_instruction: Option<Value>,
    addresses_by_lookup_table_address: Option<BTreeMap<String, Vec<Address>>>,
}

#[derive(Deserialize)]
struct RawExecution {
    status: Option<String>,
    signature: Option<String>,
    error: Option<String>,
    code: Option<i64>,
}

/// What a route may use of a transaction, so that the bot has room for its own instructions.
#[derive(Debug, Clone, Copy)]
pub struct RouteLimits {
    pub accounts: usize,
    pub bytes: usize,
}

impl RawInstruction {
    fn read(self) -> Result<Instruction, JupiterError> {
        let accounts = self.accounts.into_iter();
        Ok(Instruction {
            program_id: self.program_id,
            accounts: accounts
                .map(|meta| AccountMeta { address: meta.pubkey, signer: meta.is_signer, writable: meta.is_writable })
                .collect(),
            data: base64::engine::general_purpose::STANDARD.decode(self.data).map_err(bad_answer)?,
        })
    }
}

fn read_all(instructions: impl IntoIterator<Item = RawInstruction>) -> Result<Vec<Instruction>, JupiterError> {
    instructions.into_iter().map(RawInstruction::read).collect()
}

/// The reason in an answer that is not a swap. Jupiter names most reasons only in the text.
fn failure(answer: &Response) -> Option<JupiterError> {
    let raw = answer.json::<RawFailure>().ok();
    let code = raw.as_ref().and_then(|raw| raw.error_code);
    let text = raw.and_then(|raw| raw.error_message.or(raw.error)).filter(|text| !text.is_empty());
    if text.is_none() && answer.is_success() {
        return None;
    }
    let text: String = text.unwrap_or_default().chars().take(LOGGED_TEXT).collect();
    let has = |text: &str, reasons: &[&str]| reasons.iter().any(|reason| text.contains(reason));
    Some(match (code, text.as_str()) {
        _ if answer.status == 429 || answer.status >= 500 => {
            JupiterError::Unavailable(format!("status {} {text}", answer.status))
        }
        (Some(1), _) => JupiterError::NotEnoughFunds,
        (Some(2), _) => JupiterError::NotEnoughSol,
        (Some(3), _) => JupiterError::TooSmall,
        (_, text) if has(text, &["Failed to get quotes", "No routes found"]) => JupiterError::NoRoute,
        (_, text) if has(text, &["not a valid token mint", "not tradable", "Not tradable"]) => {
            JupiterError::NotTradable
        }
        _ => JupiterError::Refused(format!("status {}, code {code:?}: {text}", answer.status)),
    })
}

fn read<T: DeserializeOwned>(answer: &Response) -> Result<T, JupiterError> {
    failure(answer).map_or_else(|| answer.json().map_err(bad_answer), Err)
}

/// Checks that an answer is about the swap that the bot asked for.
fn check(
    trade: &Trade,
    mints: (Address, Address),
    amount: u64,
    mode: &str,
    out: (u64, u64),
) -> Result<(), JupiterError> {
    if mints != (trade.input, trade.output) || amount != trade.amount || mode != "ExactIn" {
        return Err(bad_answer("it is about another swap"));
    }
    let (amount_out, least_out) = out;
    if least_out == 0 || least_out > amount_out {
        return Err(bad_answer(format!("it gives {amount_out} and at least {least_out}")));
    }
    Ok(())
}

impl RawOrder {
    fn read(self, trade: &Trade, terms: Option<&Terms>) -> Result<Order, JupiterError> {
        let out = (self.out_amount.0, self.other_amount_threshold.0);
        check(trade, (self.input_mint, self.output_mint), self.in_amount.0, &self.swap_mode, out)?;
        // The other rate also contains what Jupiter takes for the network fee.
        let fee_bps = self.platform_fee.as_ref().and_then(|fee| fee.fee_bps).or(self.fee_bps);
        if terms.is_some() && !fee_bps.is_some_and(|fee| (FEE_BPS..=MAX_FEE_BPS).contains(&fee)) {
            return Err(bad_answer(format!("the fee is {fee_bps:?} and not {FEE_BPS}")));
        }
        let lamports = |number: Option<Whole>| whole(number).unwrap_or(0);
        let network_fee = lamports(self.signature_fee_lamports).checked_add(lamports(self.prioritization_fee_lamports));
        let cost = network_fee.and_then(|fee| Some((fee, fee.checked_add(lamports(self.rent_fee_lamports))?)));
        let (network_fee, cost) = cost.ok_or_else(|| bad_answer("the network fee is too large"))?;
        let missing = |name: &str| bad_answer(format!("no {name}"));
        let transaction = self.transaction.filter(|text| !text.is_empty()).ok_or_else(|| missing("transaction"))?;
        Ok(Order {
            trade: *trade,
            amount_out: out.0,
            least_out: out.1,
            slippage_bps: self.slippage_bps.0,
            price_impact: self.price_impact,
            fee_mint: self.fee_mint.and_then(|mint| Address::parse(&mint).ok()),
            fee_amount: self.platform_fee.and_then(|fee| whole(fee.amount)),
            fee_bps,
            whole_fee_bps: self.fee_bps.or(fee_bps),
            cost,
            network_fee,
            request_id: self.request_id.filter(|id| !id.is_empty()).ok_or_else(|| missing("request ID"))?,
            transaction: Transaction::from_base64(&transaction).map_err(bad_answer)?,
            last_valid_block_height: whole(self.last_valid_block_height),
        })
    }
}

impl RawBuild {
    fn read(self, trade: &Trade) -> Result<Build, JupiterError> {
        let out = (self.out_amount.0, self.other_amount_threshold.0);
        check(trade, (self.input_mint, self.output_mint), self.in_amount.0, &self.swap_mode, out)?;
        if self.tip_instruction.is_some_and(|tip| !tip.is_null()) {
            return Err(bad_answer("it asks for a tip"));
        }
        let tables = self.addresses_by_lookup_table_address.unwrap_or_default().into_iter();
        let table = |(address, addresses): (String, _)| {
            Ok(LookupTable { address: Address::parse(&address).map_err(bad_answer)?, addresses })
        };
        let loss: Option<f64> = self.price_impact_pct.and_then(|part| part.parse().ok());
        Ok(Build {
            amount_out: out.0,
            least_out: out.1,
            price_impact: loss.map(|part| part * -100.0),
            budget: read_all(self.compute_budget_instructions)?,
            swap: read_all(self.setup_instructions.into_iter().chain([self.swap_instruction]))?,
            unwrap: read_all(self.cleanup_instruction)?,
            other: read_all(self.other_instructions)?,
            tables: tables.map(table).collect::<Result<_, _>>()?,
        })
    }
}

pub struct Jupiter<'a> {
    http: &'a Http,
    host: &'a str,
    key: Option<&'a str>,
}

impl<'a> Jupiter<'a> {
    pub fn of(app: &'a App) -> Self {
        Self { http: &app.http, host: &app.config.hosts.jupiter, key: app.config.jupiter_key.as_deref() }
    }

    async fn send(&self, request: Request) -> Result<Response, JupiterError> {
        let mut request = request.header("accept", "application/json");
        if let Some(key) = self.key {
            request = request.header("x-api-key", key);
        }
        self.http.send(request).await.map_err(|error: HttpError| JupiterError::Unavailable(error.to_string()))
    }

    /// The addresses and numbers of a query need no escapes.
    async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Response, JupiterError> {
        let query: Vec<String> = query.iter().map(|(name, value)| format!("{name}={value}")).collect();
        self.send(Request::get(format!("{}/swap/v2/{path}?{}", self.host, query.join("&")), QUOTE_LIMIT)).await
    }

    /// The best swap of this amount, with a transaction for the taker to sign. The operator swaps
    /// for itself without terms, and only through Jupiter itself.
    pub async fn order(&self, trade: &Trade, terms: Option<&Terms>) -> Result<Order, JupiterError> {
        let mut query = vec![
            ("inputMint", trade.input.to_base58()),
            ("outputMint", trade.output.to_base58()),
            ("amount", trade.amount.to_string()),
            ("taker", trade.taker.to_base58()),
        ];
        if terms.is_some() {
            query.extend([
                ("referralAccount", REFERRAL_ACCOUNT.to_base58()),
                ("referralFee", FEE_BPS.to_string()),
                ("payer", trade.taker.to_base58()),
                ("closeAuthority", trade.taker.to_base58()),
            ]);
        }
        let all_routers = terms.is_some_and(|terms| terms.all_routers);
        let excluded = if all_routers { EXCLUDED_ROUTERS } else { ALL_OTHER_ROUTERS };
        query.push(("excludeRouters", excluded.into()));
        if terms.is_none() {
            query.push(("excludeDexes", EXCLUDED_DEXES.into()));
        }
        read::<RawOrder>(&self.get("order", &query).await?)?.read(trade, terms)
    }

    /// The instructions of a swap to SOL, in which the taker pays for new accounts. The fee of the
    /// bot is in wrapped SOL. The operator swaps for itself without terms.
    pub async fn build(
        &self,
        trade: &Trade,
        terms: Option<&Terms>,
        slippage_bps: u64,
        limits: Option<RouteLimits>,
    ) -> Result<Build, JupiterError> {
        let mut query = vec![
            ("inputMint", trade.input.to_base58()),
            ("outputMint", trade.output.to_base58()),
            ("amount", trade.amount.to_string()),
            ("taker", trade.taker.to_base58()),
            ("swapMode", "ExactIn".into()),
            ("slippageBps", slippage_bps.to_string()),
        ];
        match terms {
            Some(_) => query
                .extend([("platformFeeBps", FEE_BPS.to_string()), ("feeAccount", REFERRAL_WSOL_ACCOUNT.to_base58())]),
            None => query.push(("excludeDexes", EXCLUDED_DEXES.into())),
        }
        if let Some(limits) = limits {
            query.extend([("maxAccounts", limits.accounts.to_string()), ("maxBytes", limits.bytes.to_string())]);
        }
        read::<RawBuild>(&self.get("build", &query).await?)?.read(trade)
    }

    /// Sends the signed transaction of an order and waits until it is confirmed. No answer is a
    /// result: only the chain knows it.
    pub async fn execute(&self, request_id: &str, signed: &Prepared) -> Result<(), JupiterError> {
        let body = json!({ "requestId": request_id, "signedTransaction": signed.wire });
        let request = Request::post_json(format!("{}/swap/v2/execute", self.host), &body, EXECUTE_LIMIT);
        let answer = self.send(request).await?;
        let raw: RawExecution = answer.json().map_err(bad_answer)?;
        let landed = raw.status.as_deref() == Some("Success");
        if answer.is_success() && landed && raw.signature.as_deref() == Some(&signed.signature) {
            return Ok(());
        }
        let text: String = raw.error.unwrap_or_default().chars().take(LOGGED_TEXT).collect();
        Err(JupiterError::Refused(format!("status {}, code {:?}: {text}", answer.status, raw.code)))
    }
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::{TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
    use timba_runtime::solana::message::MessageV0;

    use super::*;
    use crate::testing::{test_app, test_app_with, TestApp};
    use crate::tokens::registry::USDC_MINT;

    /// Real answers of the public API.
    const ORDER: &str = include_str!("../../../fixtures/swaps/order.json");
    const WITHOUT_FUNDS: &str = include_str!("../../../fixtures/swaps/order-without-funds.json");
    const BUILD: &str = include_str!("../../../fixtures/swaps/build.json");
    const TAKER: Address = Address::from_static("Grr9WnZdcetQywtFXog81UhqmnJyvFhb4AT3ipw44mZP");
    const PAYER: Address = Address([3; 32]);

    fn json(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    fn trade() -> Trade {
        Trade { input: USDC_MINT, output: WRAPPED_SOL_MINT, amount: 20_000_000, taker: TAKER }
    }

    /// The real order with some fields changed. `null` removes a field.
    fn order_with(changes: Value) -> Value {
        let mut order = json(ORDER);
        for (name, value) in changes.as_object().unwrap() {
            order[name] = value.clone();
        }
        order.as_object_mut().unwrap().retain(|_, value| !value.is_null());
        order
    }

    async fn ask(status: u16, answer: Value, terms: Option<&Terms>) -> Result<Order, JupiterError> {
        let test = test_app();
        test.http.json("/swap/v2/order", status, answer);
        Jupiter::of(&test.app).order(&trade(), terms).await
    }

    fn last_request(test: &TestApp) -> Request {
        test.http.requests.lock().unwrap().last().unwrap().clone()
    }

    #[tokio::test]
    async fn an_order_is_a_quote_with_its_transaction() {
        let test = test_app();
        test.http.json("/swap/v2/order", 200, json(ORDER));
        let order = Jupiter::of(&test.app).order(&trade(), None).await.unwrap();
        assert_eq!((order.amount_out, order.least_out, order.slippage_bps), (353_334_578, 352_627_908, 20));
        assert_eq!((order.fee_mint, order.fee_amount, order.fee_bps), (Some(WRAPPED_SOL_MINT), None, Some(2)));
        assert_eq!((order.cost, order.last_valid_block_height), (6_480, Some(462_510_978)));
        assert_eq!((order.trade, order.request_id.as_str()), (trade(), "01a29c8e-bab9-72d0-9a21-2a042285183e"));
        let message = MessageV0::decode(&order.transaction.message_bytes).unwrap();
        assert_eq!((message.static_keys[0], message.lookups.len()), (TAKER, 4));

        let request = last_request(&test);
        let query = format!(
            "inputMint={USDC_MINT}&outputMint={WRAPPED_SOL_MINT}&amount=20000000&taker={TAKER}&excludeRouters=jupiterz,dflow,okx&excludeDexes=Manifest"
        );
        assert_eq!(request.url, format!("https://api.jup.ag/swap/v2/order?{query}"));
        assert_eq!(request.timeout, Duration::from_secs(10));
        assert_eq!(request.headers, [("accept".to_string(), "application/json".to_string())]);
    }

    #[tokio::test]
    async fn an_order_names_the_fee_and_the_routers() {
        let test = test_app_with(|config| config.jupiter_key = Some("key".into()));
        let platform = json!({ "feeBps": 100, "amount": "77" });
        test.http.json("/swap/v2/order", 200, order_with(json!({ "platformFee": platform, "feeBps": 110 })));
        for (all_routers, excluded) in [(true, "jupiterz,dflow"), (false, "jupiterz,dflow,okx")] {
            let terms = Terms { sponsor: None, all_routers };
            let order = Jupiter::of(&test.app).order(&trade(), Some(&terms)).await.unwrap();
            assert_eq!((order.fee_bps, order.fee_amount), (Some(100), Some(77)));
            let request = last_request(&test);
            let expected = format!(
                "&taker={TAKER}&referralAccount={REFERRAL_ACCOUNT}&referralFee=100&payer={TAKER}&closeAuthority={TAKER}&excludeRouters={excluded}"
            );
            assert!(request.url.ends_with(&expected), "{}", request.url);
            assert!(request.headers.contains(&("x-api-key".into(), "key".into())));
        }
    }

    #[tokio::test]
    async fn the_fee_is_the_one_that_was_asked_for() {
        let terms = Terms { sponsor: None, all_routers: true };
        let fee = |platform: Value, total: Value| order_with(json!({ "platformFee": platform, "feeBps": total }));
        for (answer, fee_bps) in [
            (fee(json!({ "feeBps": 100 }), json!(120)), 100),
            (fee(json!({ "feeBps": 255 }), Value::Null), 255),
            (fee(Value::Null, json!(100)), 100),
            (fee(json!({}), json!(101)), 101),
        ] {
            assert_eq!(ask(200, answer, Some(&terms)).await.unwrap().fee_bps, Some(fee_bps));
        }
        for (answer, found) in [
            (fee(json!({ "feeBps": 99 }), json!(120)), "Some(99)"),
            (fee(json!({ "feeBps": 256 }), Value::Null), "Some(256)"),
            (fee(Value::Null, Value::Null), "None"),
        ] {
            let error = ask(200, answer.clone(), Some(&terms)).await.unwrap_err();
            assert_eq!(error, JupiterError::BadAnswer(format!("the fee is {found} and not 100")));
            assert!(ask(200, answer, None).await.is_ok(), "a swap of the bot itself has no fee");
        }
    }

    #[tokio::test]
    async fn an_order_about_something_else_is_refused() {
        for (changes, reason) in [
            (json!({ "inputMint": PAYER.to_base58() }), "it is about another swap"),
            (json!({ "outputMint": PAYER.to_base58() }), "it is about another swap"),
            (json!({ "inAmount": "20000001" }), "it is about another swap"),
            (json!({ "swapMode": "ExactOut" }), "it is about another swap"),
            (json!({ "otherAmountThreshold": "0" }), "it gives 353334578 and at least 0"),
            (json!({ "outAmount": "5", "otherAmountThreshold": 6 }), "it gives 5 and at least 6"),
            (json!({ "transaction": "" }), "no transaction"),
            (json!({ "transaction": null }), "no transaction"),
            (json!({ "transaction": "AAAA" }), "Transaction signature count does not match its message"),
            (json!({ "requestId": "" }), "no request ID"),
            (json!({ "requestId": null }), "no request ID"),
            (json!({ "signatureFeeLamports": u64::MAX }), "the network fee is too large"),
            (json!({ "signatureFeeLamports": 0, "rentFeeLamports": u64::MAX }), "the network fee is too large"),
        ] {
            let error = ask(200, order_with(changes.clone()), None).await.unwrap_err();
            match error {
                JupiterError::BadAnswer(text) if changes["transaction"] == "AAAA" => assert!(!text.is_empty()),
                error => assert_eq!(error, JupiterError::BadAnswer(reason.into()), "{changes}"),
            }
        }
        for changes in [json!({ "outAmount": "many" }), json!({ "outAmount": 1.5 }), json!({ "inputMint": "SOL" })] {
            assert!(matches!(ask(200, order_with(changes), None).await, Err(JupiterError::BadAnswer(_))));
        }
        let equal = order_with(json!({ "outAmount": 6, "otherAmountThreshold": "6", "feeMint": "" }));
        let order = ask(200, equal, None).await.unwrap();
        assert_eq!((order.amount_out, order.least_out, order.fee_mint), (6, 6, None));
    }

    #[tokio::test]
    async fn every_refusal_has_its_reason() {
        let error = |text: &str| json!({ "error": text });
        let with_code = |code: i64| json!({ "errorCode": code, "errorMessage": "why", "error": "other" });
        let refused = |text: &str| JupiterError::Refused(text.into());
        let invalid = "inputMint or outputMint is not a valid token mint: 1";
        for (status, answer, expected) in [
            (200, json(WITHOUT_FUNDS), JupiterError::NotEnoughFunds),
            (200, with_code(2), JupiterError::NotEnoughSol),
            (200, with_code(3), JupiterError::TooSmall),
            (200, with_code(4), refused("status 200, code Some(4): why")),
            (400, error("Failed to get quotes"), JupiterError::NoRoute),
            (400, error("No routes found"), JupiterError::NoRoute),
            (400, error("Not tradable"), JupiterError::NotTradable),
            (400, error(invalid), JupiterError::NotTradable),
            (400, error("The token X is not tradable"), JupiterError::NotTradable),
            (400, json!("odd"), refused("status 400, code None: ")),
            (
                404,
                error(&"x".repeat(300)),
                JupiterError::Refused(format!("status 404, code None: {}", "x".repeat(200))),
            ),
            (429, error("slow down"), JupiterError::Unavailable("status 429 slow down".into())),
            (500, error("Failed to get quotes"), JupiterError::Unavailable("status 500 Failed to get quotes".into())),
            (503, json!(null), JupiterError::Unavailable("status 503 ".into())),
        ] {
            assert_eq!(ask(status, answer, None).await, Err(expected));
        }
        assert!(matches!(ask(200, json!({ "error": "" }), None).await, Err(JupiterError::BadAnswer(_))));

        let test = test_app();
        test.http.on(|_| Some(Err(HttpError::Timeout { host: "api.jup.ag".into() })));
        let error = Jupiter::of(&test.app).order(&trade(), None).await.unwrap_err();
        assert_eq!(error.to_string(), "Jupiter is not available: api.jup.ag did not answer in time");
    }

    #[tokio::test]
    async fn a_build_has_the_instructions_in_their_order() {
        let test = test_app();
        test.http.json("/swap/v2/build", 200, json(BUILD));
        let terms = Terms { sponsor: Some(PAYER), all_routers: false };
        let build = Jupiter::of(&test.app).build(&trade(), Some(&terms), 50, None).await.unwrap();
        assert_eq!((build.amount_out, build.least_out), (353_440_503, 351_673_301));
        assert_eq!((build.budget.len(), build.other.len()), (1, 0));
        let programs: Vec<String> = build.swap.iter().map(|ix| ix.program_id.to_base58()[..4].to_string()).collect();
        assert_eq!(programs, ["ATok", "JUP6"]);
        assert_eq!((build.unwrap[0].program_id, build.unwrap[0].data.as_slice()), (TOKEN_PROGRAM_ID, &[9][..]));
        assert_eq!((build.unwrap.len(), build.price_impact), (1, Some(0.0)));
        let first = build.swap[0].accounts[0];
        assert!(first.signer && first.writable && !build.swap[1].accounts[0].writable);
        assert_eq!(build.tables.len(), json(BUILD)["addressesByLookupTableAddress"].as_object().unwrap().len());
        assert!(build.tables.iter().all(|table| !table.addresses.is_empty()));

        let expected = format!(
            "https://api.jup.ag/swap/v2/build?inputMint={USDC_MINT}&outputMint={WRAPPED_SOL_MINT}&amount=20000000&taker={TAKER}&swapMode=ExactIn&slippageBps=50"
        );
        // Without another payer, the taker pays for the new accounts.
        let with_fee = format!("{expected}&platformFeeBps=100&feeAccount={REFERRAL_WSOL_ACCOUNT}");
        assert_eq!(last_request(&test).url, with_fee);
        Jupiter::of(&test.app).build(&trade(), None, 50, None).await.unwrap();
        assert_eq!(last_request(&test).url, format!("{expected}&excludeDexes=Manifest"));
        let limits = Some(RouteLimits { accounts: 40, bytes: 900 });
        Jupiter::of(&test.app).build(&trade(), Some(&terms), 50, limits).await.unwrap();
        assert_eq!(last_request(&test).url, format!("{with_fee}&maxAccounts=40&maxBytes=900"));
    }

    #[tokio::test]
    async fn a_build_that_the_bot_cannot_use_is_refused() {
        let instruction = json(BUILD)["cleanupInstruction"].clone();
        let mut odd = instruction.clone();
        odd["data"] = json!("?");
        for (name, value) in [
            ("tipInstruction", instruction.clone()),
            ("inAmount", json!("1")),
            ("otherInstructions", json!([odd])),
            ("addressesByLookupTableAddress", json!({ "odd": [] })),
        ] {
            let test = test_app();
            let mut build = json(BUILD);
            build[name] = value;
            test.http.json("/swap/v2/build", 200, build);
            let terms = Terms { sponsor: Some(PAYER), all_routers: false };
            let answer = Jupiter::of(&test.app).build(&trade(), Some(&terms), 50, None).await;
            assert!(matches!(answer, Err(JupiterError::BadAnswer(_))), "{name}");
        }
        let test = test_app();
        let mut build = json(BUILD);
        build["cleanupInstruction"] = Value::Null;
        build["addressesByLookupTableAddress"] = Value::Null;
        build["otherInstructions"] = json!([instruction]);
        build["priceImpactPct"] = json!("0.0125");
        test.http.json("/swap/v2/build", 200, build.clone());
        let terms = Terms { sponsor: Some(PAYER), all_routers: false };
        let read = Jupiter::of(&test.app).build(&trade(), Some(&terms), 50, None).await.unwrap();
        assert_eq!((read.swap.len(), read.unwrap.len(), read.other.len(), read.tables.len()), (2, 0, 1, 0));
        // Negative for a loss, as in an order.
        assert_eq!(read.price_impact, Some(-1.25));
        for unknown in [Value::Null, json!("much")] {
            build["priceImpactPct"] = unknown;
            test.http.json("/swap/v2/build", 200, build.clone());
            let read = Jupiter::of(&test.app).build(&trade(), Some(&terms), 50, None).await.unwrap();
            assert_eq!(read.price_impact, None);
        }
    }

    #[tokio::test]
    async fn only_a_success_with_the_same_signature_counts() {
        let signed = Prepared {
            signature: "sig".into(),
            wire: "wire".into(),
            blockhash: "hash".into(),
            last_valid_block_height: 5,
        };
        let success = json!({ "status": "Success", "signature": "sig", "code": 0 });
        for (status, answer, expected) in [
            (200, success.clone(), Ok(())),
            (200, json!({ "status": "Success", "signature": "other" }), Err("status 200, code None: ")),
            (
                200,
                json!({ "status": "Failed", "signature": "sig", "code": -1000, "error": "late" }),
                Err("status 200, code Some(-1000): late"),
            ),
            (500, success, Err("status 500, code Some(0): ")),
        ] {
            let test = test_app();
            test.http.json("/swap/v2/execute", status, answer);
            let result = Jupiter::of(&test.app).execute("request", &signed).await;
            assert_eq!(result, expected.map_err(|text| JupiterError::Refused(text.into())));
            let request = last_request(&test);
            assert_eq!((request.url.as_str(), request.timeout.as_secs()), ("https://api.jup.ag/swap/v2/execute", 45));
            let body: Value = serde_json::from_slice(&request.body.unwrap()).unwrap();
            assert_eq!(body, json!({ "requestId": "request", "signedTransaction": "wire" }));
        }
        let test = test_app();
        test.http.json("/swap/v2/execute", 502, json!("<html>"));
        assert!(matches!(Jupiter::of(&test.app).execute("r", &signed).await, Err(JupiterError::BadAnswer(_))));
    }
}
