import { afterEach, expect, spyOn, test } from "bun:test";
import { Connection, Keypair } from "#solana";
import { WalletManager } from "../src/utils/wallet";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const THIRTY_MINUTES_MS = 30 * 60 * 1000;

const newWallet = () => WalletManager.createForTest(mnemonic, { connection: fakeConnection() });
const fakeConnection = (): Connection => {
  const rpc: Partial<Connection> = {};
  return rpc as Connection;
};

let restoreClock: (() => void) | undefined;
afterEach(() => {
  restoreClock?.();
  restoreClock = undefined;
});

/** Drives Date.now, which the default keypair cache reads. */
function useDateNow(start: number) {
  let now = start;
  const spy = spyOn(Date, "now").mockImplementation(() => now);
  restoreClock = () => spy.mockRestore();
  return {
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("the default keypair cache keeps a derived keypair for 30 minutes of idle time", async () => {
  const clock = useDateNow(1_000_000);
  const wallet = newWallet();

  const first = await wallet.getKeyPair(11n);
  clock.advance(THIRTY_MINUTES_MS);
  // Exactly the TTL is still a hit: only an idle time over 30 minutes expires.
  expect(await wallet.getKeyPair(11n)).toBe(first);
  clock.advance(THIRTY_MINUTES_MS);
  expect(await wallet.getKeyPair(11n)).toBe(first);
});

test("the default keypair cache drops a keypair after more than 30 idle minutes", async () => {
  const clock = useDateNow(1_000_000);
  const wallet = newWallet();

  const first = await wallet.getKeyPair(12n);
  clock.advance(THIRTY_MINUTES_MS + 1);
  const second = await wallet.getKeyPair(12n);

  expect(second).not.toBe(first);
  expect(second.publicKey.toBase58()).toBe(first.publicKey.toBase58());
});

test("a configured TTL replaces the default and keeps reading Date.now", async () => {
  const clock = useDateNow(5_000_000);
  const wallet = newWallet();
  wallet.__test_setKeypairCacheConfig({ ttlMs: 100 });

  const first = await wallet.getKeyPair(13n);
  clock.advance(100);
  expect(await wallet.getKeyPair(13n)).toBe(first);
  clock.advance(101);
  expect(await wallet.getKeyPair(13n)).not.toBe(first);
});

test("a configured clock decides expiry instead of Date.now", async () => {
  let now = 0;
  const wallet = newWallet();
  wallet.__test_setKeypairCacheConfig({ ttlMs: 1_000, timeNow: () => now });

  const first = await wallet.getKeyPair(14n);
  now = 1_001;
  const second = await wallet.getKeyPair(14n);

  expect(second).not.toBe(first);
});

test("an expired keypair leaves the cache when it is read", async () => {
  let now = 0;
  const wallet = newWallet();
  wallet.__test_setKeypairCacheConfig({ ttlMs: 1_000, timeNow: () => now });
  const cache = wallet["keypairCache"];
  const keypair = await Keypair.generate();

  cache.set("expired", keypair);
  now = 1_001;

  expect(cache.get("expired")).toBeUndefined();
  expect(cache["cache"].size).toBe(0);
});

test("setting a cached key again makes it the newest entry for eviction", async () => {
  const wallet = newWallet();
  wallet.__test_setKeypairCacheConfig({ capacity: 2, timeNow: () => 0 });
  const cache = wallet["keypairCache"];
  const [a, b, c] = await Promise.all([Keypair.generate(), Keypair.generate(), Keypair.generate()]);

  cache.set("a", a);
  cache.set("b", b);
  cache.set("a", a);
  cache.set("c", c);

  expect(cache.get("a")).toBe(a);
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("c")).toBe(c);
});

test("concurrent requests for one user share a single derivation", async () => {
  const wallet = newWallet();
  const fromSeed = spyOn(Keypair, "fromSeed");
  try {
    const [first, second] = await Promise.all([wallet.getKeyPair(15n), wallet.getKeyPair(15n)]);

    expect(second).toBe(first);
    expect(fromSeed).toHaveBeenCalledTimes(1);
  } finally {
    fromSeed.mockRestore();
  }
});

test("a keypair cached while a derivation runs wins over the derived copy", async () => {
  const wallet = newWallet();
  const cached = await Keypair.generate();

  const pending = wallet.getKeyPair(16n);
  wallet["keypairCache"].set("16", cached);

  expect(await pending).toBe(cached);
  expect(await wallet.getKeyPair(16n)).toBe(cached);
});
