//! The JSON file that `EVM_BOT_CONFIG_FILE` names.

use std::path::{Path, PathBuf};

use anyhow::Context;
use serde_json::Value;
use timba_protocol::evm::client::{EvmDeployment, EVM_CONTRACT_VERSION};
use timba_protocol::evm::schema::{address, fail, integer, required, strict_object, string, SchemaResult};
use timba_protocol::evm::schema::{join, MAX_SAFE_INTEGER};
use url::Url;

const FIELDS: &[&str] = &[
    "chainId",
    "address",
    "version",
    "name",
    "rpcUrls",
    "oracleUrl",
    "oracleTokenFile",
    "database",
    "webUrl",
    "confirmations",
];
const DEFAULT_CONFIRMATIONS: i64 = 2;

/// One deployment of the contract, and how the bot reaches it. It has no `Debug`, because the URLs
/// can hold API keys.
pub struct Config {
    pub deployment: EvmDeployment,
    /// What messages call the network.
    pub name: String,
    /// The first node that answers counts.
    pub rpc_urls: Vec<Url>,
    pub oracle_url: Url,
    pub oracle_token_file: String,
    pub database: PathBuf,
    pub web_url: String,
    /// Blocks until a transaction counts, its own included.
    pub confirmations: u32,
}

impl Config {
    pub fn load(file: &Path) -> anyhow::Result<Self> {
        let text = std::fs::read(file).context("EVM_BOT_CONFIG_FILE could not be read")?;
        let value: Value = serde_json::from_slice(&text).context("EVM_BOT_CONFIG_FILE is not JSON")?;
        Self::parse(&value).context("EVM_BOT_CONFIG_FILE is not valid")
    }

    pub fn parse(value: &Value) -> SchemaResult<Self> {
        let object = strict_object(value, "", FIELDS)?;
        let get = |field: &str| required(object, "", field);
        let text = |field: &str| string(get(field)?, field).and_then(|text| not_empty(text, field));
        let version = text("version")?;
        if version != EVM_CONTRACT_VERSION {
            return fail("version", "Unsupported EVM contract version");
        }
        let name = text("name")?;
        let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b' ' | b'-');
        if name.len() > 40 || !name.bytes().all(is_plain) {
            return fail("name", "Use up to 40 letters, digits, spaces and hyphens");
        }
        let Some(nodes) = get("rpcUrls")?.as_array().filter(|nodes| !nodes.is_empty()) else {
            return fail("rpcUrls", "Name at least one URL");
        };
        let nodes = nodes.iter().enumerate().map(|(index, node)| url(node, &join("rpcUrls", &index.to_string())));
        let confirmations = object.get("confirmations").map(|blocks| integer(blocks, "confirmations", 1, 256));
        Ok(Self {
            deployment: EvmDeployment {
                chain_id: integer(get("chainId")?, "chainId", 1, MAX_SAFE_INTEGER)?.unsigned_abs(),
                address: address(get("address")?, "address")?,
                version: version.into(),
            },
            name: name.into(),
            rpc_urls: nodes.collect::<SchemaResult<_>>()?,
            oracle_url: url(get("oracleUrl")?, "oracleUrl")?,
            oracle_token_file: text("oracleTokenFile")?.into(),
            database: text("database")?.into(),
            web_url: {
                url(get("webUrl")?, "webUrl")?;
                text("webUrl")?.into()
            },
            confirmations: confirmations.unwrap_or(Ok(DEFAULT_CONFIRMATIONS))?.unsigned_abs() as u32,
        })
    }

    /// The name of the deployment in the database.
    pub fn identity(&self) -> String {
        let EvmDeployment { chain_id, address, .. } = &self.deployment;
        format!("{chain_id}:{address:#x}")
    }
}

fn not_empty<'a>(text: &'a str, path: &str) -> SchemaResult<&'a str> {
    if text.is_empty() {
        return fail(path, "This is empty");
    }
    Ok(text)
}

fn url(value: &Value, path: &str) -> SchemaResult<Url> {
    // The error of the parser does not say what is wrong with the URL, and neither does this.
    Url::parse(string(value, path)?).or_else(|_| fail(path, "This is not a URL"))
}
