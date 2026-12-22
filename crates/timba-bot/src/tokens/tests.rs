use std::os::unix::fs::PermissionsExt;

use serde_json::{json, Value};

use super::testing::{chat_token, settings, tokens, tokens_with, Chain, World};
use super::*;
use crate::http::HttpError;
use crate::testing::FakeHttp;

const TIMBA: Address = LISTED[0].mint;
const BONK: Address = LISTED[7].mint;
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

fn verify(http: &FakeHttp, mints: &[Address]) {
    let list: Vec<Value> = mints.iter().map(|mint| json!({ "id": mint, "symbol": "x", "isVerified": true })).collect();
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
    let world = tokens(chain(&[(WIF, 6, "wif")]));
    world.saw(TWIN, &WIF.to_base58().to_uppercase());
    assert_eq!(world.tokens.find(&WIF.to_base58()).await, Ok(token(WIF, "WIF", 6)));
}

#[tokio::test]
async fn a_ticker_means_the_verified_token_or_the_only_one() {
    let world = tokens(Chain::default());
    assert_eq!(world.tokens.find("wif").await, Err(TokenProblem::Unknown("WIF".into())));
    world.saw(WIF, "WIF");
    assert_eq!(world.tokens.find("wif").await, Ok(token(WIF, "WIF", 6)));
    world.saw(TWIN, "WIF");
    assert_eq!(world.tokens.find("wif").await, Err(TokenProblem::Ambiguous("WIF".into())));
    verify(&world.http, &[WIF]);
    world.tokens.verified.refresh().await.unwrap();
    assert_eq!(world.tokens.find("wif").await, Ok(token(WIF, "WIF", 6)));
    verify(&world.http, &[WIF, TWIN]);
    world.tokens.verified.refresh().await.unwrap();
    assert_eq!(world.tokens.find("wif").await, Err(TokenProblem::Ambiguous("WIF".into())));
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

#[tokio::test]
async fn too_many_decimals_are_not_supported() {
    let world = tokens(chain(&[(WIF, 19, "WIDE"), (OTHER, 18, "FITS")]));
    let wide = WIF.to_base58();
    assert_eq!(world.tokens.find(&wide).await, Err(TokenProblem::Unsupported(wide.to_uppercase())));
    assert_eq!(world.stored(), []);
    assert_eq!(world.tokens.find(&OTHER.to_base58()).await, Ok(token(OTHER, "FITS", 18)));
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
    assert_eq!(choose(chat(WIF, "SOL"), None).await, Ok(token(WIF, "SOL", 6)));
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
    world.saw(WIF, &nameless(&WIF));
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
    verify(&world.http, &[WIF]);
    world.tokens.verified.refresh().await.unwrap();
    let (a, b) = (Address([20; 32]), Address([21; 32]));
    let mut list = [(b, "aaa"), (a, "AAA"), (a, "aaa"), (OTHER, "zed"), (WIF, "wif"), (BONK, "Bonk")];
    world.tokens.sort(&mut list, |(mint, ticker)| (*mint, ticker));
    assert_eq!(list, [(BONK, "Bonk"), (WIF, "wif"), (OTHER, "zed"), (a, "aaa"), (b, "aaa"), (a, "AAA")]);
}

#[tokio::test(start_paused = true)]
async fn the_verified_list_stays_after_a_restart_and_an_error() {
    let world = tokens(Chain::default());
    assert!(!world.tokens.verified.contains(&WIF));
    verify(&world.http, &[WIF, BONK]);
    world.tokens.verified.refresh().await.unwrap();
    let request = world.http.requests.lock().unwrap()[0].clone();
    assert_eq!(request.url, "https://jupiter.example/tokens/v2/tag?query=verified");
    assert_eq!((request.headers, request.timeout), (vec![("x-api-key".into(), "key".into())], Duration::from_secs(3)));

    let path = world.dir.path().join(SNAPSHOT);
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["mints"], json!([WIF.to_base58(), BONK.to_base58()]), "in the order of the text");
    assert!(saved["savedAt"].as_i64().unwrap() > 1_700_000_000_000);
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);

    let failures: [fn(&FakeHttp); 4] = [
        |http| http.json("verified", 500, json!([])),
        |http| http.json("verified", 200, json!([])),
        |http| http.json("verified", 200, json!([{ "id": "broken" }])),
        |http| http.on(|_| Some(Err(HttpError::Timeout { host: "jupiter.example".into() }))),
    ];
    for fail in failures {
        fail(&world.http);
        assert!(world.tokens.verified.refresh().await.is_err());
        assert!(world.tokens.verified.contains(&WIF));
    }
    let world = tokens_with(Chain::default(), settings(), world.dir);
    assert!(world.tokens.verified.contains(&WIF), "from the file");
}

#[tokio::test]
async fn the_verified_list_works_without_a_file_and_without_a_key() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::default());
    let source = |key: Option<&str>| Source {
        http: http.clone(),
        jupiter: "https://j.example".into(),
        key: key.map(Into::into),
    };
    let without_key = Verified::new(source(None), dir.path().join(SNAPSHOT));
    without_key.refresh().await.unwrap();
    assert!(http.requests.lock().unwrap().is_empty());
    let nowhere = Verified::new(source(Some("key")), dir.path().join("missing").join(SNAPSHOT));
    http.json("https://j.example", 200, json!([{ "id": WIF }]));
    nowhere.refresh().await.unwrap();
    assert!(nowhere.contains(&WIF));
}

#[tokio::test(start_paused = true)]
async fn the_verified_list_is_read_every_six_hours_and_sooner_after_an_error() {
    let world = tokens(Chain::default());
    world.http.json("verified", 500, json!([]));
    let asked = || world.http.requests.lock().unwrap().len();
    let check = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(asked(), 1);
        verify(&world.http, &[WIF]);
        tokio::time::sleep(Duration::from_secs(598)).await;
        assert_eq!(asked(), 1);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(asked(), 2);
        tokio::time::sleep(Duration::from_secs(6 * 3600 - 3)).await;
        assert_eq!(asked(), 2);
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(asked(), 3);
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
