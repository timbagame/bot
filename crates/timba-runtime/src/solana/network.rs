//! The Solana clusters, and links to Solscan that respect them.

use url::{form_urlencoded, Url};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Network {
    Mainnet,
    Devnet,
    Testnet,
    Localnet,
}

impl Network {
    /// The cluster that an RPC endpoint serves, from its host. Credentials, paths and queries
    /// never decide it. A host that names no cluster counts as mainnet, as private mainnet
    /// endpoints often do not name it.
    pub fn of_endpoint(endpoint: &str) -> Self {
        let Ok(url) = Url::parse(endpoint) else { return Self::Mainnet };
        let host = url.host_str().unwrap_or_default().trim_end_matches('.');
        if ["localhost", "127.0.0.1", "[::1]"].contains(&host) {
            return Self::Localnet;
        }
        // Providers use a cluster label, such as `solana-devnet`.
        let named = |name: &str| host.split(['.', '-']).any(|label| label == name);
        if named("devnet") {
            Self::Devnet
        } else if named("testnet") {
            Self::Testnet
        } else {
            Self::Mainnet
        }
    }

    /// Reads a stored cluster name or an endpoint URL.
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim().to_lowercase();
        match text.as_str() {
            "mainnet" | "mainnet-beta" => Some(Self::Mainnet),
            "devnet" => Some(Self::Devnet),
            "testnet" => Some(Self::Testnet),
            "localnet" | "localhost" => Some(Self::Localnet),
            url if url.starts_with("http://") || url.starts_with("https://") => Some(Self::of_endpoint(url)),
            _ => None,
        }
    }

    /// The name that the databases store.
    pub fn id(self) -> &'static str {
        match self {
            Self::Mainnet => "mainnet",
            Self::Devnet => "devnet",
            Self::Testnet => "testnet",
            Self::Localnet => "localnet",
        }
    }

    /// Jupiter trades on mainnet only.
    pub fn has_jupiter(self) -> bool {
        self == Self::Mainnet
    }

    /// The Solscan page of a transaction, or `None` on a cluster that Solscan cannot show.
    pub fn transaction_url(self, signature: &str) -> Option<String> {
        self.solscan("tx", signature)
    }

    /// The Solscan page of an account.
    pub fn account_url(self, address: &str) -> Option<String> {
        self.solscan("account", address)
    }

    fn solscan(self, page: &str, id: &str) -> Option<String> {
        let cluster = match self {
            Self::Localnet => return None,
            Self::Mainnet => String::new(),
            other => format!("?cluster={}", other.id()),
        };
        let id: String = form_urlencoded::byte_serialize(id.as_bytes()).collect();
        Some(format!("https://solscan.io/{page}/{id}{cluster}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_cluster_in_the_host_only() {
        for (endpoint, network) in [
            ("https://api.mainnet-beta.solana.com", Network::Mainnet),
            ("https://api.solana.com", Network::Mainnet),
            ("https://solana-devnet.g.alchemy.com/v2/key", Network::Devnet),
            ("https://API.DEVNET.solana.com.", Network::Devnet),
            ("https://api.testnet.solana.com", Network::Testnet),
            ("http://localhost:8899", Network::Localnet),
            ("http://127.0.0.1:8899", Network::Localnet),
            ("http://[::1]:8899", Network::Localnet),
            ("https://rpc.example.com/devnet?cluster=testnet", Network::Mainnet),
            ("https://devnet:testnet@rpc.example.com", Network::Mainnet),
            ("https://notdevnet.example.com", Network::Mainnet),
            ("not a url", Network::Mainnet),
        ] {
            assert_eq!(Network::of_endpoint(endpoint), network, "{endpoint}");
        }
    }

    #[test]
    fn reads_stored_names_and_urls() {
        for network in [Network::Mainnet, Network::Devnet, Network::Testnet, Network::Localnet] {
            assert_eq!(Network::parse(network.id()), Some(network));
            assert_eq!(network.has_jupiter(), network == Network::Mainnet);
        }
        assert_eq!(Network::parse(" Mainnet-Beta "), Some(Network::Mainnet));
        assert_eq!(Network::parse("localhost"), Some(Network::Localnet));
        assert_eq!(Network::parse("https://api.devnet.solana.com"), Some(Network::Devnet));
        assert_eq!(Network::parse("http://api.testnet.solana.com"), Some(Network::Testnet));
        assert_eq!(Network::parse("ftp://api.testnet.solana.com"), None);
        assert_eq!(Network::parse(""), None);
    }

    #[test]
    fn links_to_solscan() {
        assert_eq!(Network::Mainnet.transaction_url("5x").unwrap(), "https://solscan.io/tx/5x");
        assert_eq!(Network::Devnet.account_url("7a").unwrap(), "https://solscan.io/account/7a?cluster=devnet");
        assert_eq!(Network::Testnet.transaction_url("5x").unwrap(), "https://solscan.io/tx/5x?cluster=testnet");
        assert_eq!(Network::Localnet.transaction_url("5x"), None);
        // Text that is no signature cannot leave the link.
        assert_eq!(Network::Mainnet.transaction_url("a\"/><b>").unwrap(), "https://solscan.io/tx/a%22%2F%3E%3Cb%3E");
    }
}
