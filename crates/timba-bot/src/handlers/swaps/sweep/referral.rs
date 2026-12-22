//! The fees of swaps. They wait in the token accounts of the bot's referral account, and the
//! referral program of Jupiter pays them out.

use anyhow::Context;
use sha2::{Digest, Sha256};
use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use timba_protocol::codec::Reader;
use timba_protocol::{AccountMeta, Address, Instruction};
use timba_runtime::solana::instructions::create_token_account;
use timba_runtime::solana::rpc::OwnedTokenAccount;
use timba_runtime::solana::token::TokenProgram;
use timba_runtime::{error, info};

use super::{landed, landed_at, usd, LEAST_USD};
use crate::app::App;
use crate::store::history::{FinanceCategory, FinanceEvent, FinanceKind, FinanceSource};
use crate::tokens::registry::{REFERRAL_ACCOUNT, REFERRAL_PROGRAM};
use crate::wallet::Payment;

/// More of them do not fit in one transaction.
const CLAIMS_PER_TRANSACTION: usize = 3;

struct Claim {
    program: TokenProgram,
    account: OwnedTokenAccount,
}

/// The accounts that share each fee: the partner is the bot, and the project is Jupiter.
struct Referral {
    partner: Address,
    project: Address,
    admin: Address,
    /// Signs for the project inside the program.
    authority: Address,
}

/// The marker of an account or an instruction of the program.
fn marker(name: &str) -> [u8; 8] {
    let hash = Sha256::digest(name);
    std::array::from_fn(|index| hash[index])
}

/// The two addresses at the start of an account of the program.
async fn read(app: &App, address: &Address, kind: &str) -> anyhow::Result<(Address, Address)> {
    let account = app.wallet.rpc().get_account_info(address).await?;
    let account = account.filter(|account| account.owner == REFERRAL_PROGRAM);
    let data = account.as_ref().and_then(|account| account.data.strip_prefix(&marker(&format!("account:{kind}"))));
    let mut reader = Reader::new(data.with_context(|| format!("{address} is not a {kind}"))?);
    Ok((reader.address()?, reader.address()?))
}

impl Referral {
    async fn read(app: &App) -> anyhow::Result<Self> {
        let (partner, project) = read(app, &REFERRAL_ACCOUNT, "ReferralAccount").await?;
        let (base, admin) = read(app, &project, "Project").await?;
        let seeds: [&[u8]; 2] = [b"project_authority", &base.0];
        let (authority, _) = Address::find_program_address(&seeds, &REFERRAL_PROGRAM)?;
        Ok(Self { partner, project, admin, authority })
    }

    /// Pays out one token account, and creates the accounts that receive the shares.
    fn instructions(&self, payer: &Address, claim: &Claim) -> [Instruction; 3] {
        let (program, mint) = (claim.program, claim.account.mint);
        let [bot, jupiter] = [self.partner, self.admin].map(|owner| program.account_of(&owner, &mint));
        let programs = [SYSTEM_PROGRAM_ID, program.id(), ASSOCIATED_TOKEN_PROGRAM_ID].map(AccountMeta::readonly);
        let of_program = |name: &str, accounts: Vec<AccountMeta>| Instruction {
            program_id: REFERRAL_PROGRAM,
            accounts: accounts.into_iter().chain(programs).collect(),
            data: marker(&format!("global:{name}")).to_vec(),
        };
        [
            create_token_account(payer, &bot, &self.partner, &mint, &program.id()),
            of_program(
                "create_admin_token_account",
                vec![
                    AccountMeta::readonly(self.project),
                    AccountMeta::writable(self.authority),
                    AccountMeta::readonly(self.admin),
                    AccountMeta::writable(jupiter),
                    AccountMeta::readonly(mint),
                ],
            ),
            of_program(
                "claim_v2",
                vec![
                    AccountMeta::writable_signer(*payer),
                    AccountMeta::readonly(self.project),
                    AccountMeta::readonly(self.admin),
                    AccountMeta::writable(jupiter),
                    AccountMeta::readonly(REFERRAL_ACCOUNT),
                    AccountMeta::writable(claim.account.address),
                    AccountMeta::readonly(self.partner),
                    AccountMeta::writable(bot),
                    AccountMeta::readonly(mint),
                ],
            ),
        ]
    }
}

/// Pays out all fees of swaps when together they are worth it.
pub(super) async fn claim(app: &App) -> anyhow::Result<()> {
    let mut claims = Vec::new();
    for program in [TokenProgram::Token, TokenProgram::Token2022] {
        let accounts = app.wallet.rpc().get_token_accounts_by_owner(&REFERRAL_ACCOUNT, program).await?;
        let full = accounts.into_iter().filter(|account| account.amount > 0 && !account.is_frozen);
        claims.extend(full.map(|account| Claim { program, account }));
    }
    let mut total = 0.0;
    for Claim { account, .. } in &claims {
        total += usd(app, &account.mint, account.amount, account.decimals).await;
    }
    if total < LEAST_USD {
        info!("Not collecting the fees of the swaps, worth ${total:.2}");
        return Ok(());
    }
    info!("Collecting the fees of the swaps, worth ${total:.2}");
    let referral = Referral::read(app).await?;
    for claims in app.while_running(claims.chunks(CLAIMS_PER_TRANSACTION)) {
        if let Err(error) = pay_out(app, &referral, claims).await {
            error!("❌ Some fees of swaps are not collected: {error:#}");
        }
    }
    Ok(())
}

async fn pay_out(app: &App, referral: &Referral, claims: &[Claim]) -> anyhow::Result<()> {
    let payer = app.wallet.operator()?;
    let instructions = claims.iter().flat_map(|claim| referral.instructions(&payer.address(), claim)).collect();
    let signature = app.wallet.pay(&Payment::new("Claim swap fees", &payer, instructions)).await?;
    let landed = landed(app, &signature).await?;
    for Claim { account, .. } in claims {
        let change = landed.token_change(&account.address).unwrap_or_default();
        let Some(paid) = change.checked_neg().and_then(|paid| u64::try_from(paid).ok()).filter(|paid| *paid > 0) else {
            continue;
        };
        let event = FinanceEvent {
            event_id: format!("jupiter:{signature}:{}:claimed", account.address),
            source: FinanceSource::Sweeper,
            category: FinanceCategory::SwapFee,
            kind: FinanceKind::Claimed,
            signature: signature.clone(),
            account: Some(account.address.to_base58()),
            mint: account.mint.to_base58(),
            amount_raw: paid,
            network_fee_lamports: landed.fee,
            timestamp: landed_at(&landed),
            slot: Some(landed.slot),
        };
        app.stores.history.record_event(&event)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use serde_json::{json, Value};
    use timba_protocol::transaction::Transaction;

    use super::*;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::testing::price;
    use crate::wallet::testing::{message, refusal};

    const FIXTURE: &str = include_str!("../../../../fixtures/swaps/referral-claims.json");

    fn address(value: &Value) -> Address {
        Address::parse(value.as_str().unwrap()).unwrap()
    }

    fn bytes(base64: &Value) -> Vec<u8> {
        STANDARD.decode(base64.as_str().unwrap()).unwrap()
    }

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).unwrap()
    }

    fn accounts(fixture: &Value) -> Vec<OwnedTokenAccount> {
        let account = |token: &Value| OwnedTokenAccount {
            address: address(&token["address"]),
            mint: address(&token["mint"]),
            amount: token["amount"].as_str().unwrap().parse().unwrap(),
            decimals: 6,
            is_frozen: false,
        };
        fixture["tokens"].as_array().unwrap().iter().map(account).collect()
    }

    /// A bot with the fees of the fixture, whose first token has this price.
    fn market(usd: f64) -> Market {
        let (market, fixture) = (Market::open(), fixture());
        for account in fixture["accounts"].as_array().unwrap() {
            market.test.chain.set_account(
                &address(&account["address"]),
                &REFERRAL_PROGRAM,
                1,
                &bytes(&account["data"]),
            );
        }
        price(&market.test, &[(accounts(&fixture)[0].mint, usd)]);
        hold(&market, accounts(&fixture));
        market
    }

    /// The referral account has these token accounts. The last one is of Token-2022.
    fn hold(market: &Market, accounts: Vec<OwnedTokenAccount>) {
        market.test.chain.rpc.on(move |_, method, params| {
            if method != "getTokenAccountsByOwner" || params[0] != json!(REFERRAL_ACCOUNT.to_base58()) {
                return None;
            }
            let (newer, older) = accounts.split_last()?;
            let is_newer = params[1]["programId"] == json!(TokenProgram::Token2022.id().to_base58());
            let held = if is_newer { std::slice::from_ref(newer) } else { older };
            let entry = |account: &OwnedTokenAccount| {
                let info = json!({
                    "mint": account.mint.to_base58(), "state": if account.is_frozen { "frozen" } else { "initialized" },
                    "tokenAmount": { "amount": account.amount.to_string(), "decimals": account.decimals },
                });
                json!({ "pubkey": account.address.to_base58(), "account": { "data": { "parsed": { "info": info } } } })
            };
            let held: Vec<Value> = held.iter().map(entry).collect();
            Some(Ok(json!({ "context": { "slot": 1 }, "value": held })))
        });
    }

    /// The balances of a payment that empties these accounts.
    fn empty(market: &Market, accounts: Vec<OwnedTokenAccount>) {
        let chain = market.test.chain.clone();
        market.test.chain.rpc.on(move |_, method, params| {
            if method != "getTransaction" {
                return None;
            }
            let wire = chain.payments().into_iter().find(|wire| signature(wire) == params[0])?;
            let keys = message(&wire).static_keys;
            let balance = |account: &OwnedTokenAccount, amount: u64| {
                let index = keys.iter().position(|key| *key == account.address)?;
                Some(json!({ "accountIndex": index, "uiTokenAmount": { "amount": amount.to_string() } }))
            };
            let before: Vec<Value> = accounts.iter().filter_map(|account| balance(account, account.amount)).collect();
            let after: Vec<Value> = accounts.iter().filter_map(|account| balance(account, 0)).collect();
            let keys: Vec<String> = keys.iter().map(Address::to_base58).collect();
            Some(Ok(json!({
                "slot": 77, "blockTime": 1_790_000_000, "transaction": { "message": { "accountKeys": keys } },
                "meta": { "err": null, "fee": 5_200, "preTokenBalances": before, "postTokenBalances": after },
            })))
        });
    }

    fn signature(wire: &str) -> String {
        timba_runtime::solana::message::transaction_signature(&Transaction::from_base64(wire).unwrap()).unwrap()
    }

    fn events(market: &Market) -> Vec<FinanceEvent> {
        market.test.app.stores.history.events(0, i64::MAX).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn the_instructions_are_the_ones_of_the_program() {
        let (market, fixture) = (market(1.0), fixture());
        let referral = Referral::read(&market.test.app).await.unwrap();
        let payer = address(&fixture["payer"]);
        let programs = [TokenProgram::Token, TokenProgram::Token, TokenProgram::Token2022];
        let claims = accounts(&fixture).into_iter().zip(programs).map(|(account, program)| Claim { program, account });
        let instructions: Vec<Instruction> = claims.flat_map(|claim| referral.instructions(&payer, &claim)).collect();
        let wires = fixture["transactions"].as_array().unwrap();
        let expected = wires.iter().flat_map(|wire| message(wire.as_str().unwrap()).instructions(&[]).unwrap());
        assert_eq!(instructions, expected.collect::<Vec<_>>());
    }

    #[tokio::test(start_paused = true)]
    async fn all_fees_are_paid_out_when_together_they_are_worth_it() {
        let (market, accounts) = (market(1.0), accounts(&fixture()));
        empty(&market, accounts.clone());
        claim(&market.test.app).await.unwrap();

        let payments = market.test.chain.payments();
        let [wire] = &payments[..] else { panic!("one payment, but {}", payments.len()) };
        let expected = |account: &OwnedTokenAccount| FinanceEvent {
            event_id: format!("jupiter:{}:{}:claimed", signature(wire), account.address),
            source: FinanceSource::Sweeper,
            category: FinanceCategory::SwapFee,
            kind: FinanceKind::Claimed,
            signature: signature(wire),
            account: Some(account.address.to_base58()),
            mint: account.mint.to_base58(),
            amount_raw: account.amount,
            network_fee_lamports: Some(5_200),
            timestamp: 1_790_000_000_000,
            slot: Some(77),
        };
        let mut found = events(&market);
        let mut expected: Vec<FinanceEvent> = accounts.iter().map(expected).collect();
        found.sort_by(|a, b| a.event_id.cmp(&b.event_id));
        expected.sort_by(|a, b| a.event_id.cmp(&b.event_id));
        assert_eq!(found, expected);
    }

    #[tokio::test(start_paused = true)]
    async fn small_fees_wait() {
        let market = market(0.999);
        claim(&market.test.app).await.unwrap();
        assert!(market.test.chain.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn empty_and_frozen_accounts_are_left_out() {
        let (market, mut accounts) = (market(1.0), accounts(&fixture()));
        accounts[1].amount = 0;
        accounts[2].is_frozen = true;
        hold(&market, accounts.clone());
        claim(&market.test.app).await.unwrap();
        let keys = message(&market.test.chain.payments()[0]).static_keys;
        assert_eq!(
            accounts.iter().map(|account| keys.contains(&account.address)).collect::<Vec<_>>(),
            [true, false, false]
        );
    }

    /// The first account of the fixture and six others.
    fn hold_seven(market: &Market) {
        let first = accounts(&fixture()).remove(0);
        let other = |index: u8| OwnedTokenAccount {
            address: Address([index; 32]),
            mint: Address([100 + index; 32]),
            ..first.clone()
        };
        let accounts: Vec<_> = std::iter::once(first.clone()).chain((1..=6).map(other)).collect();
        hold(market, accounts.clone());
        empty(market, accounts);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_ends_the_claims_after_the_current_transaction() {
        let market = market(1.0);
        hold_seven(&market);
        let shutdown = market.test.app.shutdown.clone();
        market.test.chain.rpc.on(move |_, method, _| {
            if method == "sendTransaction" {
                shutdown.trigger();
            }
            None
        });
        claim(&market.test.app).await.unwrap();
        assert_eq!((market.test.chain.payments().len(), events(&market).len()), (1, 3), "the history has it");
    }

    #[tokio::test(start_paused = true)]
    async fn many_claims_need_several_transactions_that_fit() {
        let (market, first) = (market(1.0), accounts(&fixture()).remove(0));
        hold_seven(&market);
        // The first transaction fails, and the others still pay.
        market.test.chain.rpc.on(move |_, method, params| {
            let fails = method == "sendTransaction"
                && message(params[0].as_str().unwrap()).static_keys.contains(&first.address);
            fails.then(|| Err(refusal(json!({ "InstructionError": [0, { "Custom": 1 }] }), &[])))
        });
        claim(&market.test.app).await.unwrap();
        let payments = market.test.chain.payments();
        let sizes = payments.iter().map(|wire| bytes(&json!(wire)).len());
        assert!(sizes.clone().all(|size| size <= 1_232), "{:?}", sizes.collect::<Vec<_>>());
        assert_eq!((payments.len(), events(&market).len()), (2, 4));
    }

    #[tokio::test(start_paused = true)]
    async fn accounts_that_did_not_change_have_no_event() {
        let market = market(1.0);
        claim(&market.test.app).await.unwrap();
        assert_eq!((market.test.chain.payments().len(), events(&market).len()), (1, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn accounts_of_another_kind_are_refused() {
        let market = market(1.0);
        let chain = &market.test.chain;
        let project = address(&fixture()["accounts"][1]["address"]);
        for data in [marker("account:ReferralAccount").to_vec(), marker("account:Project").to_vec(), Vec::new()] {
            chain.set_account(&project, &REFERRAL_PROGRAM, 1, &data);
            claim(&market.test.app).await.unwrap_err();
        }
        chain.set_account(&project, &SYSTEM_PROGRAM_ID, 1, &bytes(&fixture()["accounts"][1]["data"]));
        let error = claim(&market.test.app).await.unwrap_err();
        assert_eq!(error.to_string(), format!("{project} is not a Project"));
        assert!(chain.payments().is_empty());
    }
}
