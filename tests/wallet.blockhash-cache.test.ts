import { expect, mock, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { WalletManager } from "../src/utils/wallet";
import { WSOL_MINT } from "../src/utils/constants";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

class FakeConnection implements Partial<Connection> {
  private i = 0;
  async getLatestBlockhash() {
    this.i += 1;
    return { blockhash: `BH_${this.i}`, lastValidBlockHeight: 1000 + this.i } as any;
  }
}

test.each([
  ["in the same millisecond", 0, false, 1],
  ["before expiry", 9_999, false, 1],
  ["at expiry", 10_000, false, 2],
  ["after a clock rollback", -1, false, 2],
  ["with a forced refresh", 9_999, true, 2],
] as const)("gets the expected confirmed blockhash %s", async (_case, age, forceFresh, count) => {
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    let read = 0;
    const getLatestBlockhash = mock(async (_commitment: string) => {
      read += 1;
      return { blockhash: `hash-${read}`, lastValidBlockHeight: 1000n + BigInt(read) };
    });
    const wallet = WalletManager.createForTest(mnemonic, {
      connection: { getLatestBlockhash } as unknown as Connection,
      // Skip the ordinary RPC spacing. The cache still uses the fake wall clock.
      timeNow: () => 2_000_000 + 20_000 * read,
    });
    expect(await wallet.getLatestBlockhash()).toEqual({
      blockhash: "hash-1",
      lastValidBlockHeight: 1001,
    });

    now += age;
    expect(await wallet.getLatestBlockhash(forceFresh)).toEqual({
      blockhash: `hash-${count}`,
      lastValidBlockHeight: 1000 + count,
    });
    expect(getLatestBlockhash.mock.calls).toEqual(
      Array.from({ length: count }, () => ["confirmed"]),
    );
  } finally {
    clock.mockRestore();
  }
});

test("getTokenMetadata uses known token shortcuts", async () => {
  const conn = new FakeConnection() as any as Connection;
  const wm = WalletManager.createForTest(mnemonic, {
    connection: conn,
    fetch: globalThis.fetch as any,
    timeNow: () => Date.now(),
    tokenMetadataResolver: (mint) => (mint === WSOL_MINT ? { decimals: 9 } : null),
  });
  const wsol = await wm.getTokenMetadata("So11111111111111111111111111111111111111112");
  expect(wsol.decimals).toBe(9);
});
