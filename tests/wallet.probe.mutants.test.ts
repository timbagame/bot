import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Connection } from "#solana";
import { WalletManager } from "../src/utils/wallet";
import { fake, type FakeMembers } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const signature = "probe-mutants-signature";
const context = { slot: 1n };

let timers: ReturnType<typeof stubInstantTimers>;
let warn: ReturnType<typeof spyOn<Console, "warn">>;
let log: ReturnType<typeof spyOn<Console, "log">>;
let error: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(() => {
  timers = stubInstantTimers();
  warn = spyOn(console, "warn").mockImplementation(() => {});
  log = spyOn(console, "log").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  timers.restore();
  warn.mockRestore();
  log.mockRestore();
  error.mockRestore();
});

const walletWith = (rpc: FakeMembers<Connection>) =>
  WalletManager.createForTest(mnemonic, { connection: fake<Connection>(rpc) });

const probe = (wallet: WalletManager) =>
  withinTestDeadline(wallet["probeTransactionAfterTimeout"](signature), "post-timeout probe");

test("a rate-limited transaction lookup is retried until the last attempt, then the status is read", async () => {
  let lookups = 0;
  let statusReads = 0;
  const wallet = walletWith({
    getTransaction: async () => {
      lookups++;
      if (lookups > 3) throw new Error("Unexpected fourth transaction lookup");
      throw new Error("429 Too Many Requests");
    },
    getSignatureStatus: async () => {
      statusReads++;
      return { context, value: null };
    },
  });

  await expect(probe(wallet)).resolves.toBe("missing");

  expect(lookups).toBe(3);
  expect(statusReads).toBe(1);
  // Only the first two failures wait before the next attempt.
  expect(timers.delays).toEqual([250, 250]);
  expect(warn.mock.calls).toEqual([
    [
      `⚠️ getTransaction probe for ${signature} failed (attempt 1): 429 Too Many Requests; retrying`,
    ],
    [
      `⚠️ getTransaction probe for ${signature} failed (attempt 2): 429 Too Many Requests; retrying`,
    ],
    [`⚠️ getTransaction probe for ${signature} failed: 429 Too Many Requests`],
  ]);
});

test("a thrown rate-limit string is retried like an Error", async () => {
  let lookups = 0;
  const wallet = walletWith({
    getTransaction: async () => {
      lookups++;
      if (lookups === 1) throw "429";
      return { meta: { err: null } };
    },
  });

  await expect(probe(wallet)).resolves.toBe("found");
  expect(lookups).toBe(2);
});

test("a transaction without metadata counts as confirmed", async () => {
  const wallet = walletWith({
    getTransaction: async () => ({ meta: null }),
    getSignatureStatus: async () => {
      throw new Error("The status lookup must not run");
    },
  });

  await expect(probe(wallet)).resolves.toBe("found");
  expect(log.mock.calls).toEqual([
    [`🔎 Post-timeout getTransaction found confirmed signature ${signature}`],
  ]);
  expect(warn).not.toHaveBeenCalled();
});

test("the status lookup searches the transaction history", async () => {
  const configs: unknown[] = [];
  const wallet = walletWith({
    getTransaction: async () => null,
    getSignatureStatus: async (_signature: string, config: unknown) => {
      configs.push(config);
      return { context, value: null };
    },
  });

  await expect(probe(wallet)).resolves.toBe("missing");
  expect(configs).toEqual([{ searchTransactionHistory: true }]);
});

test.each([
  ["a null status response", null],
  ["a status response without a value", { context, value: null }],
])("%s with no transaction is missing, not a probe failure", async (_name, response) => {
  const wallet = walletWith({
    getTransaction: async () => null,
    getSignatureStatus: async () => response,
  });

  await expect(probe(wallet)).resolves.toBe("missing");
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});
