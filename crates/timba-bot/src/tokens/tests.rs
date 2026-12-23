use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use serde_json::{json, Value};
use timba_runtime::solana::token::TOKEN_PROGRAM_ID;

use super::testing::{chat_token, settings, tokens, tokens_with, Chain, World};
use super::*;
use crate::http::HttpError;
use crate::testing::{FakeHttp, ERROR_SHOWN};
use crate::wallet::testing::{mint_data, FakeChain};

const TIMBA: Address = LISTED[0].mint;
const BONK: Address = LISTED[7].mint;
const USDC: Address = registry::USDC_MINT;
const WIF: Address = Address([1; 32]);
const TWIN: Address = Address([2; 32]);
const OTHER: Address = Address([3; 32]);

fn chain(mints: &[(Address, u8, &str)]) -> Chain {
    let read = |(mint, decimals, symbol): &(Address, u8, &str)| {
        (*mint, (*decimals, Some(symbol.to_string()).filter(|symbol| !symbol.is_empty())))
    };
    Chain { mints: mints.iter().map(read).collect(), ..Chain::default() }
}

fn token(mint: Address, ticker: &str, decimals: u8) -> Token {
    Token { mint, ticker: ticker.into(), decimals, native: false }
}

/// Jupiter's list from now on. USDC is in every complete list.
fn verify(http: &FakeHttp, tokens: &[(Address, &str)]) {
    let entry = |(mint, symbol): &(Address, &str)| json!({ "id": mint, "symbol": symbol, "isVerified": true });
    let list: Vec<Value> = tokens.iter().chain(&[(USDC, " $usdc ")]).map(entry).collect();
    http.json("https://jupiter.example/tokens/v2/tag?query=verified", 200, json!(list));
}

impl World {
    fn saw(&self, mint: Address, ticker: &str) {
        self.tokens.store.add(&mint.to_base58(), ticker, 6, 1).unwrap();
    }

    fn stored(&self) -> Vec<(String, String, u8)> {
        let all = self.tokens.store.all().unwrap().into_iter();
        all.map(|token| (token.token_mint, token.token_ticker, token.decimals)).collect()
    }
}

#[tokio::test]
async fn sol_is_native_and_its_mint_is_wrapped() {
    let world = tokens(Chain::default());
    for text in ["SOL", " sol "] {
        let sol = world.tokens.find(text).await.unwrap();
        assert_eq!((sol.mint, sol.ticker.as_str(), sol.decimals, sol.native), (WRAPPED_SOL_MINT, "SOL", 9, true));
    }
    for text in ["wsol", "So11111111111111111111111111111111111111112"] {
        assert_eq!(world.tokens.find(text).await, Ok(token(WRAPPED_SOL_MINT, "WSOL", 9)));
    }
}

#[tokio::test]
async fn a_ticker_of_the_registry_always_means_its_token() {
    let world = tokens(Chain::default());
    for (byte, ticker) in [(10, "TIMBA"), (11, "BONK"), (12, "SOL"), (13, "USDC")] {
        world.saw(Address([byte; 32]), ticker);
    }
    assert_eq!(world.tokens.find("timba").await, Ok(token(TIMBA, "TIMBA", 6)));
    assert_eq!(world.tokens.find("bonk").await, Ok(token(BONK, "BONK", 5)));
    assert!(world.tokens.find("sol").await.unwrap().native);
    assert_eq!(world.tokens.find("usdc").await, Ok(token(LISTED[2].mint, "USDC", 6)));
    assert!(world.chain.reads.lock().unwrap().is_empty(), "the registry knows its decimals");
}

#[tokio::test]
async fn an_address_is_never_a_ticker() {
    let world = tokens(chain(&[(WIF, 6, "wif"), (OTHER, 6, "other")]));
    let address = WIF.to_base58();
    world.saw(TWIN, &address);
    world.saw(Address([4; 32]), &address.to_uppercase());
    verify(&world.http, &[(OTHER, &address)]);
    assert_eq!(world.tokens.find(&format!(" {address} ")).await, Ok(token(WIF, "WIF", 6)));
    assert!(world.http.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn text_as_long_as_an_address_is_never_a_ticker() {
    let world = tokens(Chain::default());
    let (long, short) = ("0".repeat(32), "0".repeat(31));
    world.saw(WIF, &long);
    world.saw(TWIN, &short);
    verify(&world.http, &[(WIF, &long)]);
    assert_eq!(world.tokens.find(&long).await, Err(TokenProblem::Unknown(long.clone())));
    let chat = chat_token(&WIF.to_base58(), &long);
    let named = world.tokens.choose(Purpose::Transfer, Some(&chat), Some(&long)).await;
    assert_eq!(named, Err(TokenProblem::Unknown(long)));
    assert_eq!(world.tokens.find(&short).await, Ok(token(TWIN, &short, 6)));
}

#[tokio::test]
async fn a_ticker_can_come_from_a_message() {
    let world = tokens(Chain::default());
    world.saw(WIF, "ERROR");
    for text in ["error", ERROR_SHOWN, &format!("${ERROR_SHOWN}")] {
        assert_eq!(world.tokens.find(text).await, Ok(token(WIF, "ERROR", 6)), "{text}");
    }
    let token = token(WIF, "ERROR", 6);
    let amount = Amount { token, units: 1_500_000, usd_price: None, token_named: true };
    assert_eq!(amount.text(), format!("1.5 {ERROR_SHOWN}"));
    let name = || "ERROR".to_string();
    for problem in [TokenProblem::Unknown(name()), TokenProblem::Ambiguous(name()), TokenProblem::Unsupported(name())] {
        let text = problem.html();
        assert!(text.contains(&format!("<code>{ERROR_SHOWN}</code>")) && !text.contains("ERROR"), "{text}");
    }
}

#[tokio::test]
async fn a_ticker_can_have_a_dollar_sign() {
    let world = tokens(Chain::default());
    for (byte, ticker) in [(10, "$TIMBA"), (11, "$BONK"), (12, "$SOL")] {
        world.saw(Address([byte; 32]), ticker);
    }
    for text in ["$timba", "$$TIMBA"] {
        assert_eq!(world.tokens.find(text).await, Ok(token(TIMBA, "TIMBA", 6)));
    }
    assert_eq!(world.tokens.find("$BONK").await, Ok(token(BONK, "BONK", 5)));
    assert!(world.tokens.find("$SOL").await.unwrap().native);

    world.saw(WIF, "$WIF");
    for text in ["wif", "$WIF"] {
        assert_eq!(world.tokens.find(text).await, Ok(token(WIF, "$WIF", 6)));
    }
    assert_eq!(world.tokens.find("$cat").await, Err(TokenProblem::Unknown("$CAT".into())));
    world.saw(OTHER, "$");
    assert_eq!(world.tokens.find("$").await, Err(TokenProblem::Unknown("$".into())));
    world.saw(TWIN, "WIF");
    for text in ["wif", "$WIF"] {
        assert_eq!(world.tokens.find(text).await, Err(TokenProblem::Ambiguous(text.to_uppercase())));
    }
}

#[tokio::test]
async fn without_a_verified_token_a_ticker_means_the_only_one() {
    let world = tokens(Chain::default());
    assert_eq!(world.tokens.find("wif").await, Err(TokenProblem::Unknown("WIF".into())));
    world.saw(WIF, "WIF");
    assert_eq!(world.tokens.find("wif").await, Ok(token(WIF, "WIF", 6)));
    world.saw(TWIN, "WIF");
    assert_eq!(world.tokens.find("wif").await, Err(TokenProblem::Ambiguous("WIF".into())));
}

#[tokio::test]
async fn a_verified_token_wins_also_when_nobody_had_it() {
    let world = tokens(chain(&[(WIF, 9, "$wif")]));
    world.saw(TWIN, "WIF");
    verify(&world.http, &[(WIF, " $Wif "), (OTHER, "HAT")]);
    for text in ["wif", "$WIF"] {
        assert_eq!(world.tokens.find(text).await, Ok(token(WIF, "$WIF", 9)));
    }
}

#[tokio::test]
async fn a_ticker_of_several_verified_tokens_needs_the_address() {
    let world = tokens(Chain::default());
    verify(&world.http, &[(WIF, "META"), (OTHER, "$META"), (TWIN, "CAT"), (TWIN, "$cat")]);
    world.saw(TWIN, "CAT");
    assert_eq!(world.tokens.find("cat").await, Ok(token(TWIN, "CAT", 6)), "the same token twice counts once");
    let ambiguous = Err(TokenProblem::Ambiguous("META".into()));
    assert_eq!(world.tokens.find("meta").await, ambiguous);
    world.saw(OTHER, "META");
    assert_eq!(world.tokens.find("meta").await, ambiguous);
    assert_eq!(world.tokens.find(&OTHER.to_base58()).await, Ok(token(OTHER, "META", 6)));
}

#[tokio::test]
async fn without_the_verified_list_only_the_tickers_of_the_bot_and_the_chat_are_known() {
    let world = tokens(Chain::default());
    world.http.json("verified", 500, json!([]));
    world.saw(WIF, "WIF");
    assert_eq!(world.tokens.find("wif").await, Err(TokenProblem::Unknown("WIF".into())));
    assert_eq!(world.tokens.find("bonk").await, Ok(token(BONK, "BONK", 5)));
    assert_eq!(world.tokens.find(&WIF.to_base58()).await, Ok(token(WIF, "WIF", 6)));
    let chat = chat_token(&WIF.to_base58(), "WIF");
    let named = world.tokens.choose(Purpose::Transfer, Some(&chat), Some("wif")).await;
    assert_eq!(named, Ok(token(WIF, "WIF", 6)));
}

#[tokio::test]
async fn the_ticker_of_the_chat_token_means_that_token_in_the_chat() {
    let world = tokens(Chain::default());
    verify(&world.http, &[(OTHER, "MOON")]);
    for (mint, ticker) in [(WIF, "MOON"), (TWIN, "MOON"), (OTHER, "MOON")] {
        world.saw(mint, ticker);
    }
    let named = async |mint: Address, ticker: &str, named: &'static str| {
        let chat = chat_token(&mint.to_base58(), ticker);
        world.tokens.choose(Purpose::Transfer, Some(&chat), Some(named)).await.unwrap().mint
    };
    for text in ["moon", "$Moon"] {
        assert_eq!(named(WIF, "MOON", text).await, WIF);
        assert_eq!(named(WIF, "$Moon", text).await, WIF);
        assert_eq!(named(WIF, "SUN", text).await, OTHER, "another chat");
    }
    for (ticker, mint) in [("USDC", LISTED[2].mint), ("BONK", BONK), ("TIMBA", TIMBA), ("SOL", WRAPPED_SOL_MINT)] {
        assert_eq!(named(WIF, ticker, ticker).await, mint, "the bot knows {ticker}");
    }
}

#[tokio::test]
async fn only_sol_has_the_tickers_of_sol() {
    let names = ["SOL", " wsol ", "$Sol", "S\u{200b}OL", "ＳＯＬ", "$WSOL"];
    let mints: Vec<Address> = (0..names.len()).map(|at| Address([at as u8 + 40; 32])).collect();
    let world = tokens(chain(&mints.iter().zip(names).map(|(mint, name)| (*mint, 6, name)).collect::<Vec<_>>()));
    let holdings: Vec<(Address, u8)> = mints.iter().map(|mint| (*mint, 6)).collect();
    assert_eq!(world.tokens.tickers(&holdings).await, HashMap::new());
    assert_eq!(world.stored(), []);
    for mint in &mints {
        let found = world.tokens.find(&mint.to_base58()).await;
        assert_eq!(found, Ok(token(*mint, &address_ticker(&mint.to_base58()), 6)));
        // Also when an older version stored it.
        world.saw(*mint, "SOL");
        assert_eq!(world.tokens.find(&mint.to_base58()).await, found);
    }
    assert_eq!(world.tokens.tickers(&holdings).await, HashMap::new());
    assert!(world.tokens.known()[LISTED.len()..].iter().all(|token| token.ticker.starts_with("TOKEN_")));
    let solar = tokens(chain(&[(WIF, 6, "solar")]));
    assert_eq!(solar.tokens.tickers(&[(WIF, 6)]).await, HashMap::from([(WIF, "SOLAR".into())]));
}

#[tokio::test]
async fn a_new_token_is_read_from_the_chain_and_remembered() {
    let world = tokens(chain(&[(WIF, 9, " wif "), (OTHER, 2, "UNKNOWN"), (TWIN, 3, "")]));
    assert_eq!(world.tokens.find(&WIF.to_base58()).await, Ok(token(WIF, "WIF", 9)));
    assert_eq!(world.stored(), [(WIF.to_base58(), "WIF".into(), 9)]);
    let reads = world.chain.reads.lock().unwrap().len();
    assert_eq!(world.tokens.find("wif").await, Ok(token(WIF, "WIF", 9)));
    assert_eq!(world.chain.reads.lock().unwrap().len(), reads, "the second time it is remembered");
    for mint in [OTHER, TWIN] {
        let found = world.tokens.find(&mint.to_base58()).await.unwrap();
        assert_eq!(found.ticker, format!("TOKEN_{}", mint.to_base58().to_uppercase()));
    }
    let missing = Address([8; 32]).to_base58();
    assert_eq!(world.tokens.find(&missing).await, Err(TokenProblem::Unknown(missing.to_uppercase())));
}

#[tokio::test(start_paused = true)]
async fn the_wallet_reads_decimals_and_symbols() {
    let chain = FakeChain::default();
    chain.set_account(&WIF, &TOKEN_PROGRAM_ID, 1, &mint_data(9));
    chain.http.json("tokens/v2/search", 200, json!([{ "id": WIF, "symbol": "$WIF", "name": "dogwifhat" }]));
    let wallet = chain.wallet();
    let mints: &dyn Mints = &wallet;
    assert_eq!(mints.decimals(&WIF).await.unwrap(), 9);
    assert!(mints.decimals(&TWIN).await.is_err());
    assert_eq!(mints.symbols(&[WIF, TWIN]).await, HashMap::from([(WIF, "$WIF".into())]));
}

#[tokio::test]
async fn too_many_decimals_are_not_supported() {
    let world = tokens(chain(&[(WIF, 19, "WIDE"), (OTHER, 18, "FITS")]));
    let wide = WIF.to_base58();
    assert_eq!(world.tokens.find(&wide).await, Err(TokenProblem::Unsupported(wide.to_uppercase())));
    assert_eq!(world.stored(), []);
    assert_eq!(world.tokens.find(&OTHER.to_base58()).await, Ok(token(OTHER, "FITS", 18)));
    assert_eq!(world.stored(), [(OTHER.to_base58(), "FITS".into(), 18)]);
}

#[tokio::test]
async fn games_take_only_their_own_tokens_and_remember_nothing() {
    let world = tokens(chain(&[(WIF, 6, "WIF")]));
    let wif = WIF.to_base58();
    let game = world.tokens.choose(Purpose::Game, None, Some(&wif)).await;
    assert_eq!(game, Err(TokenProblem::Unsupported("WIF".into())));
    assert_eq!(
        world.tokens.choose(Purpose::Game, None, Some("bonk")).await,
        Err(TokenProblem::Unsupported("BONK".into()))
    );
    assert_eq!(world.stored(), []);
    for named in ["sol", "wsol", "timba", "usdc", "usdt", "magaiba"] {
        assert!(world.tokens.choose(Purpose::Game, None, Some(named)).await.is_ok(), "{named}");
    }
    assert_eq!(world.tokens.choose(Purpose::Transfer, None, Some(&wif)).await, Ok(token(WIF, "WIF", 6)));
    assert_eq!(world.stored().len(), 1);

    let settings = TokenSettings { contract_decides: true, ..settings() };
    let world = tokens_with(chain(&[(WIF, 6, "WIF")]), settings, tempfile::tempdir().unwrap());
    assert_eq!(world.tokens.choose(Purpose::Game, None, Some(&wif)).await, Ok(token(WIF, "WIF", 6)));
    assert_eq!(world.stored(), []);
}

#[tokio::test]
async fn a_command_without_a_token_uses_the_default_of_the_chat() {
    let world = tokens(chain(&[(WIF, 6, "wif")]));
    let choose = |chat: Option<ChatToken>, named: Option<&'static str>| {
        let tokens = &world.tokens;
        async move { tokens.choose(Purpose::Transfer, chat.as_ref(), named).await }
    };
    assert_eq!(choose(None, None).await, Ok(token(TIMBA, "TIMBA", 6)));
    let chat = |mint: Address, ticker: &str| Some(chat_token(&mint.to_base58(), ticker));
    assert_eq!(choose(chat(WIF, "WIFHAT"), None).await, Ok(token(WIF, "WIFHAT", 6)));
    assert_eq!(choose(chat(WIF, "WIFHAT"), Some(" ")).await, Ok(token(WIF, "WIFHAT", 6)));
    assert_eq!(choose(chat(WIF, "WIFHAT"), Some("bonk")).await, Ok(token(BONK, "BONK", 5)));
    assert_eq!(choose(chat(WRAPPED_SOL_MINT, "SOL"), None).await, Ok(sol()));
    assert_eq!(choose(chat(WRAPPED_SOL_MINT, "WSOL"), None).await, Ok(token(WRAPPED_SOL_MINT, "WSOL", 9)));
    assert_eq!(choose(chat(WIF, "SOL"), None).await, Ok(token(WIF, "SOL", 6)), "only the mint makes it native");
}

#[tokio::test]
async fn an_unreadable_chat_token_is_not_replaced_by_the_default() {
    let world = tokens(Chain::default());
    for mint in [OTHER.to_base58(), "broken".into()] {
        let chosen = world.tokens.choose(Purpose::Game, Some(&chat_token(&mint, "WIF")), None).await;
        assert_eq!(chosen, Err(TokenProblem::Unknown("WIF".into())));
    }
}

#[tokio::test]
async fn the_default_token_can_be_any_token() {
    let settings = TokenSettings { default_mint: WIF, default_ticker: "Hat".into(), ..settings() };
    let world = tokens_with(chain(&[(WIF, 6, "wif")]), settings, tempfile::tempdir().unwrap());
    world.saw(TWIN, "HAT");
    for named in [None, Some("hat"), Some("HAT")] {
        assert_eq!(world.tokens.choose(Purpose::Game, None, named).await, Ok(token(WIF, "Hat", 6)));
    }
    let names: Vec<&str> = world.tokens.for_games().into_iter().map(|(_, ticker)| ticker).collect();
    assert_eq!(names, ["Hat", "TIMBA", "WSOL", "USDC", "USDT", "MAGAIBA"]);
    let world = tokens(Chain::default());
    let names: Vec<&str> = world.tokens.for_games().into_iter().map(|(_, ticker)| ticker).collect();
    assert_eq!(names, ["TIMBA", "WSOL", "USDC", "USDT", "MAGAIBA"]);
}

#[tokio::test]
async fn the_default_token_can_take_the_tickers_of_timba_and_bonk() {
    for (ticker, mint) in [("TIMBA", WIF), ("BONK", WIF), ("USDC", LISTED[2].mint), ("WSOL", WRAPPED_SOL_MINT)] {
        let settings = TokenSettings { default_mint: WIF, default_ticker: ticker.into(), ..settings() };
        let world = tokens_with(chain(&[(WIF, 6, "wif")]), settings, tempfile::tempdir().unwrap());
        assert_eq!(world.tokens.find(ticker).await.unwrap().mint, mint, "{ticker}");
    }
}

#[tokio::test]
async fn a_page_of_a_wallet_does_not_change_the_order_of_the_next_one() {
    let world = tokens(chain(&[(WIF, 6, "wif"), (OTHER, 6, " ")]));
    world.saw(TWIN, "TWIN");
    world.saw(OTHER, &address_ticker(&OTHER.to_base58()));
    let mints = [WIF, TWIN, OTHER];
    let known = HashMap::from([(TWIN, "TWIN".to_string())]);
    assert_eq!(world.tokens.known_tickers(&mints), known);
    let all = HashMap::from([(TWIN, "TWIN".to_string()), (WIF, "WIF".into())]);
    assert_eq!(world.tokens.page_tickers(&mints).await, all);
    assert_eq!(world.chain.reads.lock().unwrap().as_slice(), [("symbols", vec![WIF, OTHER])]);
    assert_eq!(world.tokens.known_tickers(&mints), known);
    assert_eq!(world.tokens.page_tickers(&[TWIN]).await, known);
    assert_eq!(world.chain.reads.lock().unwrap().len(), 1, "nothing new to ask for");
    world.tokens.tickers(&mints.map(|mint| (mint, 6))).await;
    assert_eq!(world.tokens.known_tickers(&mints), all);
}

#[tokio::test]
async fn a_wallet_gets_the_tickers_of_its_tokens() {
    let world = tokens(chain(&[(WIF, 6, "wif"), (OTHER, 6, ""), (TWIN, 30, "wide")]));
    let holdings = [(WIF, 6), (OTHER, 6), (TWIN, 30), (BONK, 5), (Address([7; 32]), 1)];
    world.saw(Address([7; 32]), "SEVEN");
    world.saw(Address([6; 32]), "NOT HELD");
    let expected: HashMap<Address, String> =
        [(WIF, "WIF"), (TWIN, "WIDE"), (BONK, "BONK"), (Address([7; 32]), "SEVEN")]
            .map(|(mint, ticker)| (mint, ticker.to_string()))
            .into();
    assert_eq!(world.tokens.tickers(&holdings).await, expected);
    assert_eq!(*world.chain.reads.lock().unwrap(), [("symbols", vec![WIF, OTHER, TWIN])]);
    let tickers: Vec<String> = world.stored().into_iter().map(|(_, ticker, _)| ticker).collect();
    assert_eq!(tickers, ["NOT HELD", "SEVEN", "WIF"], "a token that no command takes is not kept");
    world.tokens.tickers(&[(WIF, 6)]).await;
    assert_eq!(world.chain.reads.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_token_without_a_symbol_is_asked_for_again() {
    let world = tokens(chain(&[(WIF, 6, "wif")]));
    world.saw(WIF, &address_ticker(&WIF.to_base58()));
    assert_eq!(world.tokens.tickers(&[(WIF, 6)]).await, HashMap::from([(WIF, "WIF".into())]));
    assert_eq!(world.stored(), [(WIF.to_base58(), "WIF".into(), 6)]);
}

#[tokio::test]
async fn the_known_tokens_include_the_registry_once() {
    let world = tokens(Chain::default());
    world.saw(TIMBA, "RENAMED");
    world.saw(WIF, "WIF");
    world.tokens.store.add("broken", "BROKEN", 6, 1).unwrap();
    let known = world.tokens.known();
    assert_eq!(known.len(), LISTED.len() + 1);
    assert_eq!((known[0].clone(), known[8].clone()), (token(TIMBA, "TIMBA", 6), token(WIF, "WIF", 6)));
}

#[tokio::test]
async fn lists_start_with_the_trusted_tokens() {
    let world = tokens_with(
        Chain::default(),
        TokenSettings { default_mint: OTHER, default_ticker: "ZED".into(), ..settings() },
        tempfile::tempdir().unwrap(),
    );
    verify(&world.http, &[(WIF, "wif")]);
    world.tokens.verified.refresh().await;
    let (a, b) = (Address([20; 32]), Address([21; 32]));
    let mut list = [(b, "aaa"), (a, "AAA"), (a, "aaa"), (OTHER, "zed"), (WIF, "wif"), (BONK, "Bonk")];
    world.tokens.sort(&mut list, |(mint, ticker)| (*mint, ticker));
    // A menu that shows three of them has the trusted ones.
    assert_eq!(list, [(BONK, "Bonk"), (WIF, "wif"), (OTHER, "zed"), (a, "aaa"), (b, "aaa"), (a, "AAA")]);
}

const SIX_HOURS: Duration = Duration::from_secs(6 * 3600);

#[tokio::test(start_paused = true)]
async fn the_verified_list_stays_after_a_restart_and_an_error() {
    let world = tokens(Chain::default());
    let verified = &world.tokens.verified;
    assert!(!verified.contains(&WIF));
    verify(&world.http, &[(WIF, "Wif"), (BONK, "")]);
    verified.refresh().await;
    assert!(verified.contains(&WIF) && verified.contains(&BONK));
    assert_eq!((verified.with_ticker("WIF").await, verified.with_ticker("").await), (Some(vec![WIF]), Some(vec![])));

    let path = world.dir.path().join(SNAPSHOT);
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let mints = [WIF, BONK, USDC].map(|mint| mint.to_base58());
    assert_eq!(saved["mints"], json!(mints), "in the order of the text");
    assert_eq!(saved["mintsByTicker"], json!({ "USDC": [USDC], "WIF": [WIF] }));
    assert!(saved["savedAt"].as_i64().unwrap() > 1_700_000_000_000);
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);

    let usdc = json!({ "id": USDC, "symbol": "USDC" });
    let failures = [
        (500, json!([usdc])),
        (200, json!([])),
        (200, json!([usdc, { "id": "broken", "symbol": "WIF" }])),
        (200, json!([usdc, { "id": TWIN }])),
        (200, json!([usdc, { "id": TWIN, "symbol": null }])),
        (200, json!([{ "id": TWIN, "symbol": "WIF" }])),
        (200, json!([{ "id": TWIN, "symbol": "USDC" }])),
        (200, json!([{ "id": USDC, "symbol": "WIF" }])),
    ];
    let before = std::fs::read(&path).unwrap();
    let check = async |requests: usize| {
        tokio::time::sleep(SIX_HOURS).await;
        verified.refresh().await;
        assert_eq!(world.http.requests.lock().unwrap().len(), requests);
        assert_eq!(verified.with_ticker("WIF").await, Some(vec![WIF]));
        assert!(!verified.contains(&TWIN));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    };
    for (count, (status, list)) in failures.iter().enumerate() {
        world.http.json("verified", *status, list.clone());
        check(count + 2).await;
    }
    world.http.on(|_| Some(Err(HttpError::Timeout { host: "jupiter.example".into() })));
    check(failures.len() + 2).await;
    let world = tokens_with(Chain::default(), settings(), world.dir);
    assert_eq!(world.tokens.verified.with_ticker("WIF").await, Some(vec![WIF]));
    assert!(world.tokens.verified.contains(&BONK));
    assert!(world.http.requests.lock().unwrap().is_empty(), "the file has the list");
}

#[tokio::test]
async fn an_old_file_has_no_tickers() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(SNAPSHOT), json!({ "savedAt": 1, "mints": [BONK] }).to_string()).unwrap();
    let world = tokens_with(Chain::default(), settings(), dir);
    assert!(world.tokens.verified.contains(&BONK));
    verify(&world.http, &[(WIF, "WIF")]);
    assert_eq!(world.tokens.verified.with_ticker("WIF").await, Some(vec![WIF]));
}

#[tokio::test]
async fn jupiter_gets_the_key_only_when_there_is_one() {
    for (key, headers) in [(None, vec![]), (Some("key"), vec![("x-api-key".to_string(), "key".to_string())])] {
        let http = Arc::new(FakeHttp::default());
        verify(&http, &[(WIF, "WIF")]);
        let source =
            Source { http: http.clone(), jupiter: "https://jupiter.example".into(), key: key.map(str::to_string) };
        // The list also works when it cannot be saved.
        let verified = Verified::new(source, "/missing/directory/verified-tokens.json".into());
        verified.refresh().await;
        assert!(verified.contains(&WIF));
        let request = http.requests.lock().unwrap()[0].clone();
        assert_eq!(request.url, "https://jupiter.example/tokens/v2/tag?query=verified");
        assert_eq!((request.headers, request.timeout), (headers, Duration::from_secs(3)));
    }
}

#[tokio::test(start_paused = true)]
async fn the_first_commands_wait_for_one_list_and_ask_again_after_a_minute() {
    let world = tokens(Chain::default());
    world.saw(WIF, "WIF");
    world.http.json("verified", 500, json!([]));
    let asked = || world.http.requests.lock().unwrap().len();
    let (a, b) = tokio::join!(world.tokens.find("wif"), world.tokens.find("wif"));
    let unknown = Err(TokenProblem::Unknown("WIF".into()));
    assert_eq!((&a, &b, asked()), (&unknown, &unknown, 1));
    verify(&world.http, &[(WIF, "WIF")]);
    tokio::time::sleep(Duration::from_secs(59)).await;
    assert_eq!(world.tokens.find("wif").await, unknown);
    assert_eq!(asked(), 1);
    tokio::time::sleep(Duration::from_secs(1)).await;
    world.tokens.find("wif").await.unwrap();
    assert_eq!(asked(), 2);
    tokio::time::sleep(2 * SIX_HOURS).await;
    world.tokens.find("wif").await.unwrap();
    assert_eq!(asked(), 2, "with a list, only the job asks");
}

#[tokio::test(start_paused = true)]
async fn the_verified_list_is_read_every_six_hours_and_sooner_after_an_error() {
    let world = tokens(Chain::default());
    let asked = || world.http.requests.lock().unwrap().len();
    let asks_after = async |seconds: u64| {
        let before = asked();
        tokio::time::sleep(Duration::from_secs(seconds - 2)).await;
        assert_eq!(asked(), before, "before {seconds}");
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(asked(), before + 1, "after {seconds}");
    };
    world.http.json("verified", 500, json!([]));
    let check = async {
        // The checks stay one second away from the requests.
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(asked(), 1);
        asks_after(60).await;
        verify(&world.http, &[(WIF, "WIF")]);
        asks_after(60).await;
        world.http.json("verified", 500, json!([]));
        asks_after(6 * 3600).await;
        asks_after(600).await;
    };
    tokio::select! {
        () = world.tokens.keep_current() => unreachable!(),
        () = check => {}
    }
}

#[tokio::test]
async fn a_broken_row_only_hides_that_token() {
    let world = tokens(chain(&[(WIF, 6, "wif")]));
    world.saw(TWIN, "TWIN");
    let path = world.dir.path().join("tokens.sqlite");
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.execute("INSERT INTO known_tokens VALUES (?, 'WIF', 'six', 1, NULL)", [WIF.to_base58()]).unwrap();
    assert_eq!(world.tokens.find(&WIF.to_base58()).await, Ok(token(WIF, "WIF", 6)), "the chain still knows it");
    assert_eq!(world.tokens.find("twin").await, Ok(token(TWIN, "TWIN", 6)));
}

#[tokio::test]
async fn a_token_that_cannot_be_saved_still_works() {
    let world = tokens(chain(&[(WIF, 6, "wif")]));
    let conn = rusqlite::Connection::open(world.dir.path().join("tokens.sqlite")).unwrap();
    conn.execute_batch("DROP TABLE known_tokens").unwrap();
    assert_eq!(world.tokens.find(&WIF.to_base58()).await, Ok(token(WIF, "WIF", 6)));
}
