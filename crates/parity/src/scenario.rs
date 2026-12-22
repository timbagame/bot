//! The scenario files. The README explains every field with examples.

use std::path::Path;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::Value;

use crate::cast::{Group, User};
use crate::faults::Fault;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    #[serde(skip)]
    pub name: String,
    pub title: String,
    /// Things of the coverage list that the steps do not show, such as background jobs.
    #[serde(default)]
    pub covers: Vec<String>,
    #[serde(default = "default_contract")]
    pub contract: String,
    /// Extra environment variables. An empty value removes the variable.
    #[serde(default)]
    pub env: IndexMap<String, String>,
    #[serde(default)]
    pub users: IndexMap<String, UserPatch>,
    /// Money of the operator, who pays for completed games and gets the fees.
    #[serde(default)]
    pub operator: Operator,
    #[serde(default)]
    pub groups: IndexMap<String, Group>,
    #[serde(default)]
    pub tokens: IndexMap<String, Token>,
    /// The bot also has games on an EVM chain.
    pub evm: Option<EvmChain>,
    pub steps: Vec<Step>,
}

fn default_contract() -> String {
    "0.2.0".into()
}

/// Changes one of the usual people, or adds a new one.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct UserPatch {
    pub id: Option<i64>,
    pub first_name: Option<String>,
    pub username: Option<String>,
    pub sol: Option<String>,
    pub tokens: Option<IndexMap<String, String>>,
    pub blocked: Option<bool>,
}

impl UserPatch {
    pub fn apply(&self, user: &mut User) {
        if let Some(id) = self.id {
            user.id = id;
        }
        if let Some(name) = &self.first_name {
            user.first_name.clone_from(name);
        }
        if let Some(username) = &self.username {
            user.username = Some(username.clone()).filter(|name| !name.is_empty());
        }
        if let Some(sol) = &self.sol {
            user.sol = Some(sol.clone());
        }
        if let Some(tokens) = &self.tokens {
            user.tokens.clone_from(tokens);
        }
        if let Some(blocked) = self.blocked {
            user.blocked = blocked;
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct EvmChain {
    /// Money in whole coins, by person and name: `ana = { ETH = "1", GOLD = "20" }`.
    pub wallets: IndexMap<String, IndexMap<String, String>>,
    /// The operator of the contract is a contract itself, see ERC-1271.
    pub operator_is_contract: bool,
    /// A chain from before EIP-1559.
    pub old_fees: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Operator {
    pub sol: String,
    pub tokens: IndexMap<String, String>,
}

impl Default for Operator {
    fn default() -> Self {
        Self { sol: "10".into(), tokens: IndexMap::new() }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct Token {
    /// Left out: an address made from the ticker.
    pub mint: Option<String>,
    pub name: Option<String>,
    pub decimals: u8,
    /// US dollars. Left out: the price services do not know the token.
    pub price: Option<f64>,
    /// The oracle accepts games with this token.
    pub playable: bool,
    /// Smallest stake in whole coins.
    pub minimum: Option<String>,
    pub verified: bool,
    pub token_2022: bool,
    pub transfer_fee_bps: u16,
    pub non_transferable: bool,
    pub permanent_delegate: bool,
    pub transfer_hook: bool,
    /// No metadata on the chain.
    pub nameless: bool,
    /// Jupiter does not know the token.
    pub unlisted: bool,
}

/// One thing that happens. Exactly one of the action fields is set.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct Step {
    /// Heading in the transcript. Left out: made from the action.
    pub title: Option<String>,

    // Who and where, for messages and buttons.
    pub from: Option<String>,
    /// A group. Left out: the private chat with the bot.
    pub chat: Option<String>,

    // Actions of people.
    /// Sends a message.
    pub say: Option<String>,
    /// Sends a message as an answer to the newest message with this text.
    pub to: Option<String>,
    /// Answers the newest question of the bot.
    pub reply: Option<String>,
    /// Presses a button: its label, or `data:` and the start of its callback data. `raw:` sends any
    /// callback data from the message with the text in `to`, like a button that is gone by now.
    pub press: Option<String>,
    /// Sends `photo`, `video`, `animation` or `document`. `reply` or `say` is the caption.
    pub media: Option<String>,
    /// Extra fields of the message as JSON text, for service messages: `{"migrate_to_chat_id": -5}`.
    /// `{request}` is the newest question of the bot for a group.
    pub fields: Option<String>,
    /// Several people act at the same moment.
    pub together: Vec<Step>,
    /// Delivers the update this many times with the same update id.
    pub deliveries: Option<u32>,
    /// Any update, as JSON text.
    pub raw_update: Option<String>,

    // Time and the bot process.
    /// Moves the clock: `"90s"`, `"15m"`, `"2h"`, `"1d"`.
    pub advance: Option<String>,
    /// `clean` (SIGTERM) or `crash` (SIGKILL).
    pub restart: Option<Restart>,

    // Trouble.
    pub fault: Option<Fault>,
    pub clear_faults: bool,

    // The world around the bot.
    pub chain: Option<ChainStep>,
    pub evm: Option<EvmStep>,
    pub market: Option<MarketStep>,
    pub lightning: Option<LightningStep>,
    /// Calls the internal HTTP server of the bot.
    pub http: Option<HttpStep>,

    /// The step fails when no Telegram call of the step has this text.
    pub expect: Vec<String>,
    /// Number of transactions that this step sends to the chain.
    pub transactions: Option<usize>,
    /// How long nothing may happen before the step ends. Left out: 7 seconds of bot time.
    pub settle: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Restart {
    Clean,
    Crash,
    /// Stops the bot and leaves it off until the next `start`.
    Stop,
    Kill,
    Start,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct ChainStep {
    /// What happens to the next transaction: `drop`, `fail` or `wait`.
    pub next: Option<Fate>,
    /// Lands the transactions that wait.
    pub land_waiting: bool,
    /// Blocks that pass at once. 200 makes every blockhash expire.
    pub skip_blocks: Option<u64>,
    /// Sends money from outside: `{ to = "ana", sol = "1" }` or `{ to = "ana", token = "USDC", amount = "5" }`.
    pub deposit: Option<Deposit>,
    /// The oracle settles a game: `newest` or a number that counts from 1.
    pub complete: Option<String>,
    /// The oracle settles the game, but its call to the bot is lost.
    pub silent: bool,
    /// The operator closes an empty game (contract 0.3.0).
    pub operator_close: Option<String>,
    /// Someone acts on a game without the bot: `{ user = "beto", game = "newest", do = "join" }`.
    pub outside: Option<Outside>,
    /// Closes every WebSocket connection.
    pub drop_sockets: bool,
    /// Changes the policy of a token: `{ token = "USDC", playable = false }`.
    pub policy: Option<Policy>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct EvmStep {
    /// What happens to the next transaction on the EVM chain: `drop`, `fail` or `wait`.
    pub next: Option<Fate>,
    /// Lands the transactions that wait.
    pub land_waiting: bool,
    /// Another program of this person uses the nonce of the transaction that waits.
    pub replace: Option<String>,
    /// The oracle settles the newest game.
    pub complete: bool,
    /// The oracle knows a settled game, but not its winner yet.
    pub results_are_late: Option<bool>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Fate {
    /// The node accepts it, and it never lands.
    Drop,
    /// It lands with an error.
    Fail,
    /// It lands when a step says `land_waiting`.
    Wait,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Deposit {
    pub to: String,
    pub sol: Option<String>,
    pub token: Option<String>,
    pub amount: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Outside {
    pub user: String,
    pub game: String,
    #[serde(rename = "do")]
    pub action: OutsideAction,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OutsideAction {
    Join,
    Refund,
    Close,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub token: String,
    pub playable: Option<bool>,
    pub minimum: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct MarketStep {
    /// Prices in US dollars by ticker. 0 removes the price.
    pub prices: IndexMap<String, f64>,
    /// Somebody buys a token on an exchange.
    pub buy: Option<Buy>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Buy {
    pub token: String,
    /// Tokens received, in whole coins.
    pub amount: f64,
    /// SOL paid.
    pub sol: f64,
    /// Name of the buyer. Left out: a stranger.
    pub trader: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct LightningStep {
    /// New status of the newest order: `PENDING`, `EXCHANGE`, `WITHDRAW`, `DONE`, `EXPIRED` or `EMERGENCY`.
    pub status: Option<String>,
    /// Send the SOL to the user on the chain.
    pub pay: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HttpStep {
    pub method: String,
    pub path: String,
    /// JSON text. `{game}`, `{ana}` and `{tx}` become the newest game, a wallet and the newest transaction.
    pub body: Option<String>,
    /// `{hmac}` becomes the signature of the body with `WRAPPED_SHARE_KEY`.
    #[serde(default)]
    pub headers: IndexMap<String, String>,
}

pub fn duration(text: &str) -> Result<Duration> {
    let split = text.find(|c: char| !c.is_ascii_digit()).context("a time needs a unit: s, m, h or d")?;
    let (number, unit) = text.split_at(split);
    let seconds = match unit {
        "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86_400,
        _ => bail!("unknown time unit in {text:?}"),
    };
    Ok(Duration::from_secs(number.parse::<u64>().with_context(|| format!("bad time {text:?}"))? * seconds))
}

/// Whole coins as text to base units.
pub fn units(amount: &str, decimals: u8) -> Result<u64> {
    let value = timba_protocol::amounts::parse_token_amount(amount, u32::from(decimals))
        .map_err(|error| anyhow::anyhow!("bad amount {amount:?}: {error}"))?;
    Ok(u64::try_from(value)?)
}

impl Step {
    /// A person does something in this step.
    pub fn is_personal(&self) -> bool {
        self.say.is_some()
            || self.reply.is_some()
            || self.press.is_some()
            || self.media.is_some()
            || self.fields.is_some()
    }

    pub fn heading(&self) -> String {
        if let Some(title) = &self.title {
            return title.clone();
        }
        let who = self.from.as_deref().unwrap_or("nobody");
        let place = self.chat.as_ref().map(|chat| format!(" in {chat}")).unwrap_or_default();
        if let Some(label) = &self.press {
            format!("{who} presses {label:?}{place}")
        } else if let Some(text) = &self.reply {
            format!("{who} replies {text:?}{place}")
        } else if let Some(text) = &self.say {
            format!("{who} says {text:?}{place}")
        } else if let Some(media) = &self.media {
            format!("{who} sends a {media}{place}")
        } else if self.fields.is_some() {
            format!("{who} sends a service message{place}")
        } else if !self.together.is_empty() {
            format!("at once: {}", self.together.iter().map(Step::heading).collect::<Vec<_>>().join("; "))
        } else if let Some(time) = &self.advance {
            format!("{time} pass")
        } else if let Some(restart) = &self.restart {
            format!("bot: {restart:?}").to_lowercase()
        } else if let Some(fault) = &self.fault {
            format!("trouble: {} {}", fault.service, fault.call.as_deref().unwrap_or("every call"))
        } else if self.clear_faults {
            "trouble ends".into()
        } else if let Some(http) = &self.http {
            format!("{} {}", http.method, http.path)
        } else if self.raw_update.is_some() {
            "raw update".into()
        } else if self.chain.is_some() {
            "chain".into()
        } else if self.evm.is_some() {
            "evm chain".into()
        } else if self.market.is_some() {
            "market".into()
        } else if self.lightning.is_some() {
            "lightning".into()
        } else {
            "wait".into()
        }
    }

    fn check(&self) -> Result<()> {
        ensure!(!self.is_personal() || self.from.is_some(), "{:?} needs `from`", self.heading());
        self.together.iter().try_for_each(Step::check)
    }
}

impl Scenario {
    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
        let mut scenario: Self = toml::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
        scenario.name = path.file_stem().and_then(|name| name.to_str()).context("scenario file name")?.to_owned();
        scenario.steps.iter().try_for_each(Step::check).with_context(|| format!("in {}", path.display()))?;
        Ok(scenario)
    }
}

pub fn json_text(text: &str) -> Result<Value> {
    serde_json::from_str(text).with_context(|| format!("not JSON: {text}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_and_amounts_are_read() {
        assert_eq!(duration("90s").unwrap(), Duration::from_secs(90));
        assert_eq!(duration("2h").unwrap(), Duration::from_secs(7200));
        assert!(duration("5").is_err() && duration("5w").is_err());
        assert_eq!(units("1.5", 9).unwrap(), 1_500_000_000);
    }

    #[test]
    fn a_typo_in_a_scenario_is_an_error() {
        let text = "title = 'x'\n[[steps]]\nfrm = 'ana'";
        assert!(toml::from_str::<Scenario>(text).is_err());
    }
}
