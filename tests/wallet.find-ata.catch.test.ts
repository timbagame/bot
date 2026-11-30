import { test, expect } from "bun:test";
import { Keypair, PublicKey, type Connection } from "#solana";
import { fake } from "./helpers/fakes";
import { WalletManager } from "../src/utils/wallet";

class ConnThrow {
  async getAccountInfo(_pk: PublicKey, _cfg?: any) {
    throw new Error("rpc error");
  }
}

test("findOrCreateAssociatedTokenAccount adds create instruction on RPC error", async () => {
  const wm = WalletManager.createForTest(
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    {
      connection: new ConnThrow() as any,
      fetch: globalThis.fetch as any,
      timeNow: () => Date.now(),
    },
  );
  const owner = await Keypair.generate();
  const payer = await Keypair.generate();
  const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const res = await wm.findOrCreateAssociatedTokenAccount(owner.publicKey, mint, payer);
  expect(res.instructions.length).toBe(1);
});

// Two sends that both create the same token account used to race: on a real validator
// the second wrap landed with IllegalOwner and paid its fee for nothing. The idempotent
// create (instruction 1) succeeds when the account already exists.
test.each([
  ["a missing account", fake<Connection>({ getAccountInfo: async () => null })],
  ["an RPC error", fake<Connection>(new ConnThrow())],
])(
  "findOrCreateAssociatedTokenAccount creates idempotently after %s",
  async (_case, connection) => {
    const wm = WalletManager.createForTest(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      { connection, timeNow: () => Date.now() },
    );
    const owner = await Keypair.generate();
    const payer = await Keypair.generate();
    const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const res = await wm.findOrCreateAssociatedTokenAccount(owner.publicKey, mint, payer);
    expect(res.instructions.map((ix) => Array.from(ix.data))).toEqual([[1]]);
  },
);
