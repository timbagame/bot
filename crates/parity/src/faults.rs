//! Refusals, lost answers and other trouble that a scenario orders.

use std::sync::Mutex;

use anyhow::{bail, Result};
use serde::Deserialize;
use serde_json::Value;

use crate::sync::lock;

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Fault {
    /// `telegram`, `rpc` (both nodes), `alpha`, `beta`, `mainnet`, `evm` (both nodes), `evm-alpha`,
    /// `evm-beta`, `oracle`, `jupiter`, `geckoterminal`, `dexscreener` or `fixedfloat`.
    pub service: String,
    /// Method or path. Every call when left out.
    pub call: Option<String>,
    /// Only requests whose body or path has this text.
    pub contains: Option<String>,
    /// How many requests to hit. 0 means until `clear_faults`.
    #[serde(default = "once")]
    pub times: u32,
    /// How many of `times` may find no request, because a bot can also stop asking.
    #[serde(default)]
    spare: u32,
    /// Answers with this error and does nothing: `{ status = 429, retry_after = 3 }`.
    refuse: Option<Refusal>,
    /// Closes the connection before (`request`) or after (`answer`) doing the work.
    lose: Option<Lost>,
    /// Takes the request and never answers.
    #[serde(default)]
    hang: bool,
    /// Kills the bot before (`request`) or after (`answer`) doing the work.
    kill: Option<Lost>,
}

fn once() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    Refuse(Refusal),
    Lose(Lost),
    Hang,
    Kill(Lost),
}

#[derive(Debug, Clone, Deserialize, PartialEq, Default)]
#[serde(deny_unknown_fields)]
pub struct Refusal {
    pub status: Option<u16>,
    pub text: Option<String>,
    pub retry_after: Option<u64>,
    /// Error code inside a JSON-RPC answer.
    pub code: Option<i64>,
    /// Whole answer body.
    pub body: Option<Value>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Lost {
    Request,
    Answer,
}

#[derive(Default)]
pub struct Faults {
    active: Mutex<Vec<(Fault, Effect)>>,
}

fn covers(wanted: &str, service: &str) -> bool {
    wanted == service
        || (wanted == "rpc" && matches!(service, "alpha" | "beta"))
        || (wanted == "evm" && matches!(service, "evm-alpha" | "evm-beta"))
}

impl Fault {
    fn effect(&self) -> Result<Effect> {
        let all = [
            self.refuse.clone().map(Effect::Refuse),
            self.lose.map(Effect::Lose),
            self.hang.then_some(Effect::Hang),
            self.kill.map(Effect::Kill),
        ];
        let mut effects = all.into_iter().flatten();
        match (effects.next(), effects.next()) {
            (Some(effect), None) => Ok(effect),
            _ => bail!("a fault needs exactly one of refuse, lose, hang and kill"),
        }
    }
}

impl Faults {
    pub fn add(&self, fault: Fault) -> Result<()> {
        let effect = fault.effect()?;
        lock(&self.active).push((fault, effect));
        Ok(())
    }

    pub fn clear(&self) {
        lock(&self.active).clear();
    }

    /// Rules that still need a request, but not those that stay until `clear_faults`.
    pub fn unused(&self) -> Vec<String> {
        let active = lock(&self.active);
        let open = active.iter().filter(|(fault, _)| fault.times > fault.spare);
        open.map(|(fault, _)| format!("{} {}", fault.service, fault.call.as_deref().unwrap_or("any call"))).collect()
    }

    pub fn clear_unused(&self) {
        lock(&self.active).retain(|(fault, _)| fault.times == 0);
    }

    /// The effect for this request, if a rule matches. Counts the request.
    pub fn take(&self, service: &str, call: &str, body: &str) -> Option<Effect> {
        let mut active = lock(&self.active);
        let index = active.iter().position(|(fault, _)| {
            covers(&fault.service, service)
                && fault.call.as_ref().is_none_or(|wanted| wanted == call)
                && fault.contains.as_ref().is_none_or(|text| body.contains(text.as_str()))
        })?;
        let (fault, effect) = active.get_mut(index)?;
        let effect = effect.clone();
        match fault.times {
            0 => {}
            1 => {
                active.remove(index);
            }
            _ => fault.times -= 1,
        }
        Some(effect)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fault(text: &str) -> Fault {
        toml::from_str(text).unwrap()
    }

    #[test]
    fn a_rule_hits_and_ends() {
        let faults = Faults::default();
        faults.add(fault("service = 'rpc'\ncall = 'sendTransaction'\ntimes = 2\nlose = 'answer'")).unwrap();
        assert_eq!(faults.take("oracle", "sendTransaction", ""), None);
        assert_eq!(faults.take("alpha", "getSlot", ""), None);
        assert_eq!(faults.take("beta", "sendTransaction", ""), Some(Effect::Lose(Lost::Answer)));
        assert_eq!(faults.take("alpha", "sendTransaction", ""), Some(Effect::Lose(Lost::Answer)));
        assert_eq!(faults.take("alpha", "sendTransaction", ""), None);
    }

    #[test]
    fn a_rule_needs_its_requests_but_not_the_spare_ones() {
        let faults = Faults::default();
        faults.add(fault("service = 'alpha'\ntimes = 3\nspare = 1\nrefuse = { status = 429 }")).unwrap();
        for unused in [vec!["alpha any call"], vec!["alpha any call"], vec![]] {
            assert_eq!(faults.unused(), unused);
            faults.take("alpha", "getSlot", "").unwrap();
        }
        assert_eq!(faults.take("alpha", "getSlot", ""), None);
    }

    #[test]
    fn a_rule_without_an_end_stays_until_it_is_cleared() {
        let faults = Faults::default();
        faults.add(fault("service = 'telegram'\ncontains = 'hello'\ntimes = 0\nrefuse = { status = 403 }")).unwrap();
        assert_eq!(faults.take("telegram", "sendMessage", "bye"), None);
        for _ in 0..3 {
            assert!(matches!(faults.take("telegram", "sendMessage", "hello"), Some(Effect::Refuse(_))));
        }
        faults.clear();
        assert_eq!(faults.take("telegram", "sendMessage", "hello"), None);
    }
}
