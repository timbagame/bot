//! A Jupiter for the tests. Its orders are real transactions, and the fake chain shows in a
//! simulation what they do to the wallets.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use base64::Engine;
use serde_json::{json, Value};
use timba_protocol::address::{SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::transaction::Transaction;
use timba_protocol::{AccountMeta, Address, Instruction};
use timba_runtime::solana::instructions::{
    create_token_account, set_compute_unit_limit, set_compute_unit_price, sync_native,
};
use timba_runtime::solana::message::{transaction_signature, MessageV0};
use timba_runtime::solana::rpc::RpcError;
use timba_runtime::solana::token::TokenProgram;
use timba_runtime::solana::Keypair;

use crate::config::Config;
use crate::handlers::wallet::testing::{owner, price, SOL, TIMBA};
use crate::http::Request;
use crate::router::route;
use crate::store::history::Swap;
use crate::store::swaps::OpenSwap;
use crate::testing::{message, test_app_with, TestApp};
use crate::tokens::registry::{REFERRAL_ACCOUNT, REFERRAL_WSOL_ACCOUNT, USDC_MINT};
use crate::wallet::route as route_v2;
use crate::wallet::testing::{mint_data, status, token_data, FakeChain};

pub const RENT: u64 = 2_039_280;
/// What the fake Jupiter names as the network fee: one signature and the priority.
pub const NETWORK_FEE: u64 = 5_100;
/// The wallet of Jupiter that pays for a taker with less SOL than this.
const JUPITER_WALLET: Address = Address([77; 32]);
const LITTLE_SOL: u64 = 10_000_000;
/// An account that a pool needs, and that does not exist before the swap.
const POOL_ACCOUNT: Address = Address([78; 32]);

/// A token between the input and the output. User 7 has no account for it.
pub const WAY_MINT: Address = Address([79; 32]);

/// How Jupiter answers.
pub struct Jupiter {
    pub amount_out: u64,
    pub least_out: u64,
    /// Base units out for base units in. Then an order gives this much, and at least 99% of it.
    pub rate: Option<(u64, u64)>,
    /// What a swap really gives, when that is not the amount of the order.
    pub gives: Option<u64>,
    /// The fee that a sponsored swap really pays, when that is not the one of the order.
    pub pays_fee: Option<u64>,
    /// Lamports that the taker pays for a new account of a pool. No order names them.
    pub opens: u64,
    /// Fields of an order to change.
    pub fields: Value,
    /// An answer in place of the next orders.
    pub refusal: Option<(u16, Value)>,
    /// The status of the answer to a signed swap, and what then happens on the chain.
    pub execution: (u16, Option<Value>),
    /// What that answer says, when it is not what happened.
    pub claim: Option<&'static str>,
    /// So many orders have the same bytes as the one before them.
    pub repeats: u8,
    /// The program of another router that swaps, unless the question leaves the routers out.
    pub router: Option<Address>,
    /// What an order gives, and at least, when the question leaves the other routers out.
    pub later: Option<(u64, u64)>,
    pub lamports: u64,
    tokens: HashMap<Address, u64>,
    orders: u8,
}

/// User 7 with 2 SOL at $150, 5 USDC and 10,000 TIMBA, an operator with 2 SOL, and Jupiter.
pub struct Market {
    pub test: TestApp,
    pub operator: Address,
    jupiter: Arc<Mutex<Jupiter>>,
}

pub fn account_of(owner: &Address, mint: &Address) -> Address {
    TokenProgram::Token.account_of(owner, mint)
}

fn open(payer: &Address, owner: &Address, mint: &Address) -> Instruction {
    create_token_account(payer, &account_of(owner, mint), owner, mint, &TOKEN_PROGRAM_ID)
}

fn parameters(query: &str) -> HashMap<&str, &str> {
    query.split('&').filter_map(|pair| pair.split_once('=')).collect()
}

impl Jupiter {
    fn order(&mut self, chain: &FakeChain, query: &HashMap<&str, &str>) -> Value {
        let address = |name: &str| query.get(name).map(|text| Address::parse(text).unwrap());
        let (input, output) = (address("inputMint").unwrap(), address("outputMint").unwrap());
        let taker = address("taker").unwrap();
        let is_poor = self.lamports < LITTLE_SOL;
        let payer = address("payer").unwrap_or(if is_poor { JUPITER_WALLET } else { taker });
        let amount: u64 = query["amount"].parse().unwrap();
        if let Some((gets, pays)) = self.rate {
            self.amount_out = amount * gets / pays;
            self.least_out = self.amount_out * 99 / 100;
        }
        let is_only_jupiter = query["excludeRouters"].split(',').any(|router| router == "dflow");
        if let Some(later) = self.later.filter(|_| is_only_jupiter) {
            (self.amount_out, self.least_out) = later;
        }
        match self.repeats {
            0 => self.orders += 1,
            _ => self.repeats -= 1,
        }

        let mut swap = route_v2(&taker, (input, output), amount, self.least_out);
        if self.opens > 0 {
            swap.accounts.push(AccountMeta::writable(POOL_ACCOUNT));
            chain.simulate_account(&POOL_ACCOUNT, Some((&TOKEN_PROGRAM_ID, self.opens, &[])));
        }
        if let Some(program) = self.router.filter(|_| !is_only_jupiter) {
            swap.program_id = program;
        }
        let opens = (payer != taker).then(|| open(&payer, &taker, &WRAPPED_SOL_MINT));
        let instructions: Vec<Instruction> = opens.into_iter().chain([swap]).collect();
        let compiled = MessageV0::compile(&payer, &Address([self.orders; 32]), &instructions, &[]).unwrap();
        let fee: Option<u64> = query.get("referralFee").map(|fee| fee.parse().unwrap());
        self.simulate(chain, (input, output), amount, taker, payer);
        if let Some(fee) = fee.filter(|_| payer != taker) {
            let paid = self.pays_fee.unwrap_or(self.amount_out * fee / 10_000);
            let data = token_data(&WRAPPED_SOL_MINT, &REFERRAL_ACCOUNT, paid, Some(RENT));
            chain.simulate_account(&REFERRAL_WSOL_ACCOUNT, Some((&TOKEN_PROGRAM_ID, RENT + paid, &data)));
        }

        let fee_mint = if output == WRAPPED_SOL_MINT { output } else { input };
        let mut order = json!({
            "inputMint": input.to_base58(), "outputMint": output.to_base58(), "swapMode": "ExactIn",
            "inAmount": amount.to_string(), "outAmount": self.amount_out.to_string(),
            "otherAmountThreshold": self.least_out.to_string(), "slippageBps": 50, "priceImpact": -0.1,
            "feeMint": fee_mint.to_base58(), "feeBps": fee, "platformFee": { "feeBps": fee, "amount": "77" },
            "signatureFeeLamports": 5_000, "prioritizationFeeLamports": 100, "rentFeeLamports": 0,
            "requestId": format!("request-{}", self.orders), "transaction": compiled.into_transaction().to_base64(),
            "lastValidBlockHeight": "1150",
        });
        for (name, value) in self.fields.as_object().unwrap() {
            order[name] = value.clone();
        }
        order
    }

    /// Lets a simulation show the wallets after a swap.
    fn simulate(
        &self,
        chain: &FakeChain,
        (input, output): (Address, Address),
        paid: u64,
        taker: Address,
        payer: Address,
    ) {
        let gives = self.gives.unwrap_or(self.amount_out);
        let mut lamports = self.lamports;
        for (mint, less, more) in [(input, paid, 0), (output, 0, gives)] {
            if mint == WRAPPED_SOL_MINT {
                lamports = (lamports + more).saturating_sub(less);
                continue;
            }
            let held = self.tokens.get(&mint).copied().unwrap_or_default();
            let data = token_data(&mint, &taker, (held + more).saturating_sub(less), None);
            chain.simulate_account(&account_of(&taker, &mint), Some((&TOKEN_PROGRAM_ID, RENT, &data)));
        }
        let own_cost = if payer == taker { NETWORK_FEE + self.opens } else { 0 };
        chain.simulate_account(&taker, Some((&SYSTEM_PROGRAM_ID, lamports.saturating_sub(own_cost), &[])));
        if payer != taker {
            chain.simulate_account(&payer, Some((&SYSTEM_PROGRAM_ID, 2 * SOL - 10_000, &[])));
        }
    }

    fn execute(&self, chain: &FakeChain, request: &Request) -> (u16, Value) {
        let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
        let signed = Transaction::from_base64(body["signedTransaction"].as_str().unwrap()).unwrap();
        let signature = transaction_signature(&signed).unwrap();
        let (answer, landing) = &self.execution;
        if let Some(status) = landing {
            chain.set_status(&signature, status.clone());
        }
        let works = *answer == 200 && landing.as_ref().is_some_and(|status| status["err"].is_null());
        let word = self.claim.unwrap_or(if works { "Success" } else { "Failed" });
        (*answer, json!({ "status": word, "signature": signature, "code": 0 }))
    }
}

impl Market {
    pub fn open() -> Self {
        Self::open_with(|_| ())
    }

    /// With other settings of the bot.
    pub fn open_with(change: impl FnOnce(&mut Config)) -> Self {
        let test = test_app_with(change);
        let key = Keypair::from_seed(&[3; 32]);
        let operator = key.address();
        test.app.wallet.set_operator(key);
        test.chain.fund(&operator, 2 * SOL);
        price(&test, &[(WRAPPED_SOL_MINT, 150.0), (USDC_MINT, 1.0), (TIMBA, 0.002)]);
        test.chain.set_account(&WRAPPED_SOL_MINT, &TOKEN_PROGRAM_ID, SOL, &mint_data(9));
        let jupiter = Arc::new(Mutex::new(Jupiter {
            amount_out: 100_000_000,
            least_out: 99_000_000,
            rate: None,
            gives: None,
            pays_fee: None,
            opens: 0,
            fields: json!({}),
            refusal: None,
            execution: (200, Some(status("confirmed", Value::Null))),
            claim: None,
            repeats: 0,
            router: None,
            later: None,
            lamports: 0,
            tokens: HashMap::new(),
            orders: 0,
        }));
        let (answers, chain) = (jupiter.clone(), test.chain.clone());
        test.http.on(move |request| {
            let mut jupiter = answers.lock().unwrap();
            let (status, body) = match request.url.split_once("/swap/v2/")?.1 {
                "execute" => jupiter.execute(&chain, request),
                query => match &jupiter.refusal {
                    Some(refusal) => refusal.clone(),
                    None => (200, jupiter.order(&chain, &parameters(query.strip_prefix("order?")?))),
                },
            };
            Some(Ok(crate::http::Response { status, headers: Vec::new(), body: body.to_string().into_bytes() }))
        });
        let market = Self { test, operator, jupiter };
        market.fund(2 * SOL);
        market.hold(USDC_MINT, 5_000_000);
        market.hold(TIMBA, 10_000_000_000);
        market
    }

    pub fn jupiter(&self) -> MutexGuard<'_, Jupiter> {
        self.jupiter.lock().unwrap()
    }

    pub fn owner(&self) -> Address {
        owner(&self.test)
    }

    /// Sets the SOL of user 7.
    pub fn fund(&self, lamports: u64) {
        self.jupiter().lamports = lamports;
        self.test.chain.fund(&self.owner(), lamports);
    }

    /// A token with 6 decimals.
    pub fn mint(&self, mint: Address) {
        self.test.chain.set_account(&mint, &TOKEN_PROGRAM_ID, SOL, &mint_data(6));
    }

    /// Gives user 7 a token with 6 decimals.
    pub fn hold(&self, mint: Address, amount: u64) {
        self.give(&self.owner(), mint, amount);
    }

    fn give(&self, owner: &Address, mint: Address, amount: u64) {
        self.mint(mint);
        self.jupiter().tokens.insert(mint, amount);
        let chain = &self.test.chain;
        chain.hold(owner, &TOKEN_PROGRAM_ID, &mint, amount, 6);
        let data = token_data(&mint, owner, amount, None);
        chain.set_account(&account_of(owner, &mint), &TOKEN_PROGRAM_ID, RENT, &data);
    }

    /// Gives user 7 wrapped SOL.
    pub fn wrap(&self, lamports: u64) {
        self.wrap_for(&self.owner(), lamports);
    }

    pub fn wrap_for(&self, owner: &Address, lamports: u64) {
        let chain = &self.test.chain;
        chain.hold(owner, &TOKEN_PROGRAM_ID, &WRAPPED_SOL_MINT, lamports, 9);
        let data = token_data(&WRAPPED_SOL_MINT, owner, lamports, Some(RENT));
        chain.set_account(&account_of(owner, &WRAPPED_SOL_MINT), &TOKEN_PROGRAM_ID, RENT + lamports, &data);
    }

    /// Gives the operator this SOL and these tokens with 6 decimals. Only its own swaps work
    /// from now on.
    pub fn stock_operator(&self, lamports: u64, tokens: &[(Address, u64)]) {
        self.jupiter().lamports = lamports;
        self.test.chain.fund(&self.operator, lamports);
        for (mint, amount) in tokens {
            self.give(&self.operator, *mint, *amount);
        }
    }

    /// Lets Jupiter answer with the instructions of a swap of 5 USDC, for 200,000 compute units.
    /// They go through [`WAY_MINT`].
    pub fn offer_build(&self, taker: Address, payer: Address, (amount_out, least_out): (u64, u64)) {
        let meta = |meta: &AccountMeta| json!({ "pubkey": meta.address.to_base58(), "isSigner": meta.signer, "isWritable": meta.writable });
        let written = |instruction: &Instruction| {
            let data = base64::engine::general_purpose::STANDARD.encode(&instruction.data);
            let accounts: Vec<Value> = instruction.accounts.iter().map(meta).collect();
            json!({ "programId": instruction.program_id.to_base58(), "accounts": accounts, "data": data })
        };
        let mut swap = route_v2(&taker, (USDC_MINT, WRAPPED_SOL_MINT), 5_000_000, least_out);
        swap.accounts.push(AccountMeta::writable_signer(payer));
        let opens = [WRAPPED_SOL_MINT, WAY_MINT].map(|mint| written(&open(&payer, &taker, &mint)));
        let build = json!({
            "inputMint": USDC_MINT.to_base58(), "outputMint": WRAPPED_SOL_MINT.to_base58(), "swapMode": "ExactIn",
            "inAmount": "5000000", "outAmount": amount_out, "otherAmountThreshold": least_out,
            "computeBudgetInstructions": [written(&set_compute_unit_price(1_000)), written(&set_compute_unit_limit(77))],
            "setupInstructions": opens,
            "swapInstruction": written(&swap), "cleanupInstruction": null,
            "otherInstructions": [written(&sync_native(&account_of(&taker, &WRAPPED_SOL_MINT)))],
        });
        self.test.http.json("/swap/v2/build?", 200, build);
        self.test.chain.change(|settings| settings.units = Some(200_000));
    }

    /// User 7 presses a button under message 5 in the private chat.
    pub async fn press(&self, data: &str) {
        route(&self.test.press(data, false)).await;
    }

    /// User 7 replies to message 5.
    pub async fn reply(&self, text: &str) {
        let mut reply = message(6, text, false);
        reply["reply_to_message"] = message(5, "question", false);
        route(&self.test.ctx(json!({ "update_id": 1, "message": reply }))).await;
    }

    /// The answers to all presses.
    pub fn toasts(&self) -> Vec<String> {
        let calls = self.test.tg.calls("answerCallbackQuery");
        calls.iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
    }

    /// The last message that was sent or edited.
    pub fn shown(&self) -> Value {
        let methods = self.test.tg.methods();
        let method = methods.iter().rev().find(|name| name.starts_with("send") || name.starts_with("edit")).unwrap();
        self.test.tg.calls(method).pop().unwrap()
    }

    /// The text of the last message.
    pub fn text(&self) -> String {
        let shown = self.shown();
        shown["text"].as_str().or(shown["caption"].as_str()).unwrap().to_string()
    }

    /// The buttons of the last message: their text and their data.
    pub fn buttons(&self) -> Vec<(String, String)> {
        let markup = &self.shown()["reply_markup"]["inline_keyboard"];
        let buttons = markup.as_array().into_iter().flatten().flat_map(|row| row.as_array().unwrap());
        let text = |button: &Value, name: &str| button[name].as_str().unwrap_or_default().to_string();
        buttons.map(|button| (text(button, "text"), text(button, "callback_data"))).collect()
    }

    /// The data of a button of the last message.
    pub fn button(&self, text: &str) -> String {
        let buttons = self.buttons();
        let found = buttons.iter().find(|(label, _)| label == text);
        found.unwrap_or_else(|| panic!("no button {text} in {buttons:?}")).1.clone()
    }

    /// The requests to Jupiter whose URL has this part.
    pub fn requests(&self, part: &str) -> Vec<Request> {
        let requests = self.test.http.requests.lock().unwrap();
        requests.iter().filter(|request| request.url.contains(part)).cloned().collect()
    }

    /// How many signed swaps Jupiter got.
    pub fn executions(&self) -> usize {
        self.requests("/execute").len()
    }

    /// The signature of the last swap that Jupiter got.
    pub fn signature(&self) -> String {
        let request = self.requests("/execute").pop().unwrap();
        let body: Value = serde_json::from_slice(&request.body.unwrap()).unwrap();
        transaction_signature(&Transaction::from_base64(body["signedTransaction"].as_str().unwrap()).unwrap()).unwrap()
    }

    /// The swaps of user 7 in the history.
    pub fn history(&self) -> Vec<Swap> {
        self.test.app.stores.history.swaps(&self.owner().to_base58()).unwrap()
    }

    pub fn open_swaps(&self) -> Vec<OpenSwap> {
        self.test.app.stores.swaps.all().unwrap()
    }

    /// From now on, no node knows any transaction.
    pub fn hide_results(&self) {
        self.test.chain.rpc.on(|_, method, _| {
            let is_about_results = ["getSignatureStatuses", "getTransaction", "sendTransaction"].contains(&method);
            is_about_results.then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
    }

    /// From now on, every transaction is confirmed.
    pub fn find_results(&self) {
        let found = json!({ "context": { "slot": 9_000 }, "value": [status("confirmed", Value::Null)] });
        self.test.chain.rpc.on(move |_, method, _| (method == "getSignatureStatuses").then(|| Ok(found.clone())));
    }
}
