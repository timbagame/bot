use alloy_primitives::{hex, Address, U256};
use serde_json::{json, Value};

use super::*;

/// The first account of `test test test … junk`, and what viem signs with it.
const OWNER: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const CONTRACT: Address = Address::repeat_byte(0x11);

fn chain() -> Evm {
    let mut evm = Evm::new(31337, CONTRACT, 1_800_000_000).unwrap();
    evm.add_token("TEST", 6, U256::from(100));
    evm
}

#[test]
fn a_node_answers_like_the_others() {
    let mut evm = chain();
    let mut ask = |method: &str, params: Value| evm.rpc(&json!({ "id": 5, "method": method, "params": params }));
    assert_eq!(ask("eth_chainId", json!([])), json!({ "jsonrpc": "2.0", "id": 5, "result": "0x7a69" }));
    assert_eq!(ask("eth_getBalance", json!([OWNER, "latest"]))["result"], "0x0");
    assert_eq!(ask("eth_fillTransaction", json!([]))["error"]["code"], -32601);
    // A call without a contract, with which some libraries look for a way to check signatures.
    assert_eq!(ask("eth_call", json!([{ "data": "0x60" }, "latest"]))["error"]["code"], -32000);
    let unknown = json!([{ "to": CONTRACT, "data": "0x12345678" }, "latest"]);
    assert_eq!(ask("eth_call", unknown)["error"]["code"], 3);
}

#[test]
fn time_makes_blocks() {
    let mut evm = chain();
    evm.move_to(1_800_000_007);
    assert_eq!((evm.block, evm.time), (103, 1_800_000_006));
    evm.mine(2);
    assert_eq!((evm.block, evm.time), (105, 1_800_000_010));
    assert!(hex::decode(OWNER).is_ok());
}
