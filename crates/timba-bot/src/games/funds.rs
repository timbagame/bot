//! What a wallet needs before it pays for a game: the stake, and SOL for the deposit and the fees.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::error;
use timba_runtime::solana::Keypair;

use super::unclear::{landed, pay_once, Action};
use crate::app::App;
use crate::format::{amount, name_html};
use crate::handlers::swaps::{self, TopUp};
use crate::tokens::Token;
use crate::wallet::{sol_text, PaymentProblem, WalletError};

/// An RPC can need a moment before it knows the wrapped SOL.
const BALANCE_WAITS: [Duration; 4] =
    [Duration::ZERO, Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];

/// The bytes of an account that holds wrapped SOL.
const TOKEN_ACCOUNT_SIZE: usize = 165;

pub(super) struct Needs<'a> {
    pub key: &'a Arc<Keypair>,
    pub token: &'a Token,
    /// The tokens that go into the game, in base units.
    pub stake: u64,
    /// The SOL that the wallet must have beside the stake.
    pub lamports: u64,
}

/// Why SOL is missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Reason {
    /// The stake itself is SOL.
    Stake,
    /// All tokens go into the game, so there is nothing to swap.
    NoSpareTokens,
    /// It is still missing after a wrap or a swap.
    StillMissing,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(super) enum Shortage {
    #[error("the wallet has only {have} base units of the token")]
    Tokens { have: u64, after_swap: bool },
    #[error("the wallet needs {lamports} lamports more")]
    Sol { lamports: u64, reason: Reason },
    /// Holds the text for the user, in HTML.
    #[error("no SOL from a swap: {0}")]
    Swap(String),
    /// Holds the text for the user.
    #[error("the SOL is not wrapped: {0}")]
    Wrap(String),
    /// Holds the text for the user.
    #[error("nobody knows yet whether the SOL is wrapped: {0}")]
    Wrapping(String),
    #[error(transparent)]
    Wallet(#[from] WalletError),
}

impl Shortage {
    /// What the creator of a game reads, in HTML. `None` when only the logs know the reason.
    pub fn creation_text(&self, token: &Token, stake: u64) -> Option<String> {
        let ticker = name_html(&token.ticker);
        let text = |raw| amount(raw, token.decimals);
        Some(match self {
            Self::Tokens { have, after_swap: true } => format!(
                "Swap completed but only {} {ticker} remain, which is below the required {}. Please top up your tokens and try again.",
                text(*have),
                text(stake)
            ),
            Self::Tokens { have, .. } => format!(
                "❌ Not enough {ticker}. You have {} but need {}. Add more {ticker} or lower the amount and try again.",
                text(*have),
                text(stake)
            ),
            Self::Sol { lamports, reason } => {
                let smaller = "Add SOL or create a smaller game.";
                let (why, next) = match reason {
                    Reason::Stake => {
                        ("\n\nUsing SOL for the stake would leave too little SOL for the transaction.".into(), smaller)
                    }
                    Reason::NoSpareTokens => (
                        format!("\n\nYour {} {ticker} balance only covers the stake, so the bot cannot swap extra {ticker} for SOL.", text(stake)),
                        smaller,
                    ),
                    Reason::StillMissing => (String::new(), "Add SOL and try again."),
                };
                format!("💰 You need about {} SOL more to create this game.{why}\n\n{next}", sol_text(*lamports))
            }
            Self::Swap(text) | Self::Wrap(text) | Self::Wrapping(text) => text.clone(),
            Self::Wallet(_) => return None,
        })
    }
}

/// Makes sure that a wallet has the stake and enough SOL. It wraps SOL when the stake is SOL, and
/// swaps tokens that are not in the stake when only SOL is missing.
pub(super) async fn secure(app: &App, needs: &Needs<'_>) -> Result<(), Shortage> {
    let (wallet, owner, mint) = (&app.wallet, needs.key.address(), &needs.token.mint);
    // The stake comes first: for most tokens this read is enough to say no.
    let mut have = wallet.token_balance(&owner, mint).await?;
    if *mint == WRAPPED_SOL_MINT && have < needs.stake {
        wrap(app, needs, have).await?;
        have = needs.stake;
    }
    if have < needs.stake {
        return Err(Shortage::Tokens { have, after_swap: false });
    }
    let sol = wallet.sol_balance(&owner).await?;
    if sol >= needs.lamports {
        return Ok(());
    }
    let spare = have - needs.stake;
    if spare == 0 {
        return Err(Shortage::Sol { lamports: needs.lamports - sol, reason: Reason::NoSpareTokens });
    }
    let order = TopUp { key: needs.key, token: needs.token, spare, lamports: needs.lamports };
    top_up(app, order).await.map_err(Shortage::Swap)?;
    let have = wallet.token_balance(&owner, mint).await?;
    if have < needs.stake {
        return Err(Shortage::Tokens { have, after_swap: true });
    }
    is_enough(app, &owner, needs.lamports).await
}

/// Swaps tokens of a wallet for the SOL that it lacks.
async fn top_up(app: &App, order: TopUp<'_>) -> Result<(), String> {
    #[cfg(test)]
    if let Some(answer) = app.games.stand_in.top_up(&order) {
        return answer;
    }
    swaps::top_up(app, order).await
}

/// Reads the SOL again after something changed it.
async fn is_enough(app: &App, owner: &Address, lamports: u64) -> Result<(), Shortage> {
    let sol = app.wallet.fresh_sol_balance(owner).await?;
    match lamports.checked_sub(sol).filter(|missing| *missing > 0) {
        Some(lamports) => Err(Shortage::Sol { lamports, reason: Reason::StillMissing }),
        None => Ok(()),
    }
}

/// Turns SOL into the wrapped SOL that is missing in the stake. The wallet has less than the stake.
async fn wrap(app: &App, needs: &Needs<'_>, mut have: u64) -> Result<(), Shortage> {
    let (wallet, owner) = (&app.wallet, needs.key.address());
    let action = Action::Wrap(owner);
    // An earlier wrap whose result was unknown counts first.
    if landed(app, action).await.map_err(|error| no_wrap(app, &error))?.is_some() {
        wallet.forget(&owner);
        have = wrapped(app, needs).await?;
        if have >= needs.stake {
            return is_enough(app, &owner, needs.lamports).await;
        }
    }
    let missing = needs.stake - have;
    let sol = wallet.sol_balance(&owner).await?;
    // The first wrap also pays the deposit for the account of the wrapped SOL.
    let deposit = match wallet.token_seat(&owner, &WRAPPED_SOL_MINT, &owner).await?.create {
        Some(_) => {
            wallet.rpc().get_minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_SIZE).await.map_err(WalletError::from)?
        }
        None => 0,
    };
    let costs = deposit.saturating_add(wallet.fee_budget().await.wrap).saturating_add(needs.lamports);
    let required = missing.saturating_add(costs);
    if sol < required {
        return Err(Shortage::Sol { lamports: required - sol, reason: Reason::Stake });
    }
    let payment = wallet.wrap_payment(needs.key, missing).await.map_err(|error| no_wrap(app, &error))?;
    pay_once(app, action, &payment, |_| Ok(())).await.map_err(|error| no_wrap(app, &error))?;
    if wrapped(app, needs).await? >= needs.stake {
        return is_enough(app, &owner, needs.lamports).await;
    }
    let text = "Wrap completed but WSOL balance is still below the required stake. Top up SOL and try again.";
    Err(Shortage::Wrap(text.into()))
}

/// The wrapped SOL of the wallet after a wrap, as soon as an RPC shows enough for the stake.
async fn wrapped(app: &App, needs: &Needs<'_>) -> Result<u64, WalletError> {
    let mut have = 0;
    for wait in BALANCE_WAITS {
        tokio::time::sleep(wait).await;
        have = app.wallet.token_balance(&needs.key.address(), &WRAPPED_SOL_MINT).await?;
        if have >= needs.stake {
            break;
        }
    }
    Ok(have)
}

fn no_wrap(app: &App, error: &WalletError) -> Shortage {
    error!("❌ Could not wrap SOL for a game: {error}");
    let text = |problem: PaymentProblem| problem.text(&app.wallet.last_fee_budget());
    match error.problem() {
        unclear @ PaymentProblem::StillConfirming { .. } => Shortage::Wrapping(text(unclear)),
        _ => Shortage::Wrap(text(PaymentProblem::WrapFailed)),
    }
}

/// Gives a wallet the SOL for the fee of a refund or a close, from its tokens when it has to.
pub(super) async fn secure_fee(app: &App, key: &Arc<Keypair>, token: &Token) -> Result<(), Shortage> {
    let lamports = app.wallet.fee_budget().await.game;
    secure(app, &Needs { key, token, stake: 0, lamports }).await
}

#[cfg(test)]
mod tests {
    use super::super::testing::{table, Table, ONE, SOL, TIMBA};
    use super::*;
    use crate::testing::ERROR_SHOWN;

    fn token(mint: Address) -> Token {
        let (ticker, decimals) = if mint == TIMBA { ("TIMBA", 6) } else { ("SOL", 9) };
        Token { mint, ticker: ticker.into(), decimals, native: mint == WRAPPED_SOL_MINT }
    }

    async fn check(table: &Table, mint: Address, stake: u64, lamports: u64) -> Result<(), Shortage> {
        let app = &table.test.app;
        app.wallet.forget(&app.wallet.address(7).unwrap());
        let needs = Needs { key: &app.wallet.signer(7).unwrap(), token: &token(mint), stake, lamports };
        secure(app, &needs).await
    }

    fn sol_missing(result: Result<(), Shortage>) -> (u64, Reason) {
        match result {
            Err(Shortage::Sol { lamports, reason }) => (lamports, reason),
            result => panic!("{result:?}"),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_with_everything_pays_nothing() {
        let table = table();
        table.user(7, 100, 5 * ONE);
        assert_eq!(check(&table, TIMBA, 5 * ONE, 100).await, Ok(()));
        assert_eq!(check(&table, TIMBA, 5 * ONE + 1, 100).await, {
            Err(Shortage::Tokens { have: 5 * ONE, after_swap: false })
        });
        assert_eq!(sol_missing(check(&table, TIMBA, 5 * ONE, 130).await), (30, Reason::NoSpareTokens));
        assert!(table.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn spare_tokens_pay_for_missing_sol() {
        let table = table();
        let owner = table.user(7, 100, 5 * ONE);
        table.swaps(Err("no route"));
        assert_eq!(check(&table, TIMBA, 3 * ONE, 130).await, Err(Shortage::Swap("no route".into())));
        assert_eq!(table.answers(|answers| std::mem::take(&mut answers.top_ups)), [(owner, 2 * ONE, 130)]);

        for (lamports, tokens, expected) in [
            (130, 3 * ONE, Ok(())),
            (129, 3 * ONE, Err(Shortage::Sol { lamports: 1, reason: Reason::StillMissing })),
            (130, 3 * ONE - 1, Err(Shortage::Tokens { have: 3 * ONE - 1, after_swap: true })),
        ] {
            table.user(7, 100, 5 * ONE);
            table.swaps(Ok((lamports, tokens)));
            assert_eq!(check(&table, TIMBA, 3 * ONE, 130).await, expected);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_fee_of_a_refund_can_come_from_all_tokens() {
        let table = table();
        let (owner, app) = (table.user(7, 100, ONE), &table.test.app);
        table.swaps(Err("no route"));
        let key = app.wallet.signer(7).unwrap();
        assert_eq!(secure_fee(app, &key, &token(TIMBA)).await, Err(Shortage::Swap("no route".into())));
        let fee = app.wallet.fee_budget().await.game;
        assert_eq!(table.answers(|answers| answers.top_ups.clone()), [(owner, ONE, fee)]);
    }

    #[tokio::test(start_paused = true)]
    async fn without_a_swap_the_wallet_needs_sol() {
        let table = table().with_menus();
        table.user(7, 100, 5 * ONE);
        let prices = [(WRAPPED_SOL_MINT, 150.0), (TIMBA, 0.002)];
        let prices = prices.map(|(mint, usd)| (mint.to_base58(), serde_json::json!({ "usdPrice": usd })));
        table.test.http.json("/price/v3", 200, serde_json::Value::Object(prices.into_iter().collect()));
        let text = "Jupiter could not find a route for the automatic SOL fee top-up. Add a small amount of SOL manually or try again later.";
        assert_eq!(check(&table, TIMBA, ONE, 130).await, Err(Shortage::Swap(text.into())));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stake_in_sol_is_wrapped() {
        let table = table();
        let owner = table.user(7, SOL, 0);
        let (fee, deposit) = (table.test.app.wallet.fee_budget().await.wrap, parity::chain::programs::rent(165));
        assert_eq!(check(&table, WRAPPED_SOL_MINT, SOL / 10, SOL / 10).await, Ok(()));
        assert_eq!((table.tokens(&owner, &WRAPPED_SOL_MINT), table.payments().len()), (SOL / 10, 1));
        assert_eq!(check(&table, WRAPPED_SOL_MINT, SOL / 10, SOL / 10).await, Ok(()), "it is wrapped already");
        assert_eq!(table.payments().len(), 1);
        assert_eq!(check(&table, WRAPPED_SOL_MINT, SOL / 5, SOL / 10).await, Ok(()));
        assert_eq!(table.tokens(&owner, &WRAPPED_SOL_MINT), SOL / 5, "only the missing part is wrapped");
        // The account exists now, so nobody pays its deposit again.
        let rest = SOL - SOL / 5;
        table.chain().ledger.accounts.get_mut(&owner).unwrap().lamports = rest;
        let short = check(&table, WRAPPED_SOL_MINT, SOL / 5 + rest, 0).await;
        assert_eq!(sol_missing(short), (fee, Reason::Stake));

        let needed = SOL / 10 + deposit + fee + SOL / 10;
        for (lamports, is_enough) in [(needed - 1, false), (needed, true)] {
            let table = super::super::testing::table();
            table.user(7, lamports, 0);
            let checked = check(&table, WRAPPED_SOL_MINT, SOL / 10, SOL / 10).await;
            let expected = if is_enough { Ok(()) } else { Err(Shortage::Sol { lamports: 1, reason: Reason::Stake }) };
            assert_eq!(checked, expected);
        }

        let table = super::super::testing::table();
        table.user(7, SOL, 0);
        let short = check(&table, WRAPPED_SOL_MINT, SOL / 2, SOL / 2).await;
        assert_eq!(sol_missing(short), (deposit + fee, Reason::Stake));
        assert!(table.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrap_that_does_not_work_says_so() {
        use super::super::testing::Fate;
        let table = table();
        let owner = table.user(7, SOL, 0);
        table.chain().fates.push_back(Fate::Fails(1));
        let failed = check(&table, WRAPPED_SOL_MINT, SOL / 10, 0).await;
        assert_eq!(
            failed,
            Err(Shortage::Wrap(PaymentProblem::WrapFailed.text(&table.test.app.wallet.last_fee_budget())))
        );
        // The wrap worked, and no node shows it.
        let seat = timba_protocol::contracts::ata(&owner, &WRAPPED_SOL_MINT).to_base58();
        table.test.chain.rpc.on(move |_, method, params| {
            let is_seat = method == "getAccountInfo" && params[0] == seat;
            is_seat.then(|| Ok(serde_json::json!({ "context": { "slot": 1 }, "value": null })))
        });
        let Err(Shortage::Wrap(text)) = check(&table, WRAPPED_SOL_MINT, SOL / 10, 0).await else { panic!("wrapped") };
        assert!(text.starts_with("Wrap completed but WSOL balance is still below"), "{text}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrap_without_a_result_is_not_signed_again() {
        use super::super::testing::Fate;
        // Nothing, a part, and all of the next stake can come from the first wrap.
        for (fate, stake, payments) in [
            (Fate::Lost, SOL / 10, 2),
            (Fate::Late(Duration::from_secs(50)), SOL / 5, 2),
            (Fate::Late(Duration::from_secs(50)), SOL / 10, 1),
        ] {
            let table = table();
            let owner = table.user(7, SOL, 0);
            table.chain().fates.push_back(fate);
            for _ in 0..2 {
                let checked = check(&table, WRAPPED_SOL_MINT, SOL / 10, 0).await;
                let Err(Shortage::Wrapping(text)) = checked else { panic!("{checked:?}") };
                assert!(text.starts_with("⏳ Still confirming"), "{text}");
                assert_eq!(table.payments().len(), 1);
            }
            table.wait(Duration::from_secs(20)).await;
            assert_eq!(check(&table, WRAPPED_SOL_MINT, stake, 0).await, Ok(()));
            assert_eq!((table.tokens(&owner, &WRAPPED_SOL_MINT), table.payments().len()), (stake, payments));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_rpc_can_show_the_wrapped_sol_late() {
        use super::super::testing::Fate;
        for is_unclear in [false, true] {
            let table = table();
            let owner = table.user(7, SOL, 0);
            if is_unclear {
                table.chain().fates.push_back(Fate::Late(Duration::from_secs(50)));
                let checked = check(&table, WRAPPED_SOL_MINT, SOL / 10, 0).await;
                assert!(matches!(checked, Err(Shortage::Wrapping(_))), "{checked:?}");
                table.wait(Duration::from_secs(20)).await;
            }
            // An RPC that shows the account 2 seconds after the wrap landed or the bot sent it.
            let seat = timba_protocol::contracts::ata(&owner, &WRAPPED_SOL_MINT).to_base58();
            let start = std::sync::Mutex::new(is_unclear.then(tokio::time::Instant::now));
            table.test.chain.rpc.on(move |_, method, params| {
                let mut start = start.lock().unwrap();
                if method == "sendTransaction" {
                    *start = Some(tokio::time::Instant::now());
                }
                let is_late = start.is_none_or(|start| start.elapsed() < Duration::from_secs(2));
                let is_seat = method == "getAccountInfo" && params[0] == seat;
                (is_seat && is_late).then(|| Ok(serde_json::json!({ "context": { "slot": 1 }, "value": null })))
            });
            assert_eq!(check(&table, WRAPPED_SOL_MINT, SOL / 10, 0).await, Ok(()));
            assert_eq!((table.tokens(&owner, &WRAPPED_SOL_MINT), table.payments().len()), (SOL / 10, 1));
        }
    }

    #[test]
    fn the_creator_of_a_game_reads_what_is_missing() {
        let text = |shortage: Shortage, mint| shortage.creation_text(&token(mint), 5 * ONE);
        let tokens = |after_swap| Shortage::Tokens { have: ONE / 2, after_swap };
        let sol = |reason| Shortage::Sol { lamports: 12_345_678, reason };
        for (shortage, mint, expected) in [
            (tokens(false), TIMBA, "❌ Not enough TIMBA. You have 0.5 but need 5. Add more TIMBA or lower the amount and try again."),
            (tokens(true), TIMBA, "Swap completed but only 0.5 TIMBA remain, which is below the required 5. Please top up your tokens and try again."),
            (sol(Reason::StillMissing), TIMBA, "💰 You need about 0.012346 SOL more to create this game.\n\nAdd SOL and try again."),
            (sol(Reason::Stake), WRAPPED_SOL_MINT, "💰 You need about 0.012346 SOL more to create this game.\n\nUsing SOL for the stake would leave too little SOL for the transaction.\n\nAdd SOL or create a smaller game."),
            (sol(Reason::NoSpareTokens), TIMBA, "💰 You need about 0.012346 SOL more to create this game.\n\nYour 5 TIMBA balance only covers the stake, so the bot cannot swap extra TIMBA for SOL.\n\nAdd SOL or create a smaller game."),
            (Shortage::Swap("no route".into()), TIMBA, "no route"),
            (Shortage::Wrap("no wrap".into()), TIMBA, "no wrap"),
            (Shortage::Wrapping("wait".into()), TIMBA, "wait"),
        ] {
            assert_eq!(text(shortage, mint).as_deref(), Some(expected));
        }
        let named = Token { ticker: "ERROR".into(), ..token(TIMBA) };
        let text_of_error = tokens(false).creation_text(&named, 5 * ONE).unwrap();
        assert!(text_of_error.starts_with(&format!("❌ Not enough {ERROR_SHOWN}. You have")), "{text_of_error}");
        let unknown = WalletError::Expired { signature: "s".into() };
        assert_eq!(text(Shortage::Wallet(unknown), TIMBA), None);
    }
}
