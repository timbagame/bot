import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createBuyAlertPublisher } from "../src/services/buy-alerts/publisher";
import type { BuyEvent, PairStats } from "../src/services/buy-alerts/types";
import { ChatDatabase } from "../src/utils/chat-database";
import { resetTestDatabase } from "./helpers/database";

const TIMBA_MINT = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";
const HOUR_MS = 60 * 60 * 1000;

const event = (signature: string): BuyEvent => ({
  signature,
  mint: TIMBA_MINT,
  trader: "Trader11111111111111111111111111111111111",
  solAmount: 0.5,
  tokenAmount: 1000,
  dex: "pump",
});

const tokenManager = {
  getChatDefaultToken: () => null,
  getDefaultToken: () => ({ tokenMint: TIMBA_MINT, tokenTicker: "TIMBA" }),
};

let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  resetTestDatabase("chat-settings.sqlite");
  ChatDatabase.resetForTesting();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
});

/** The string keys that `Map.prototype[method]` gets while `run` runs. */
async function mapKeys(
  method: "delete" | "set",
  signatures: readonly string[],
  run: () => Promise<unknown>,
): Promise<string[]> {
  const spy = spyOn(Map.prototype, method);
  try {
    await run();
    return spy.mock.calls
      .map((call: unknown[]) => call[0])
      .filter((key: unknown): key is string => typeof key === "string" && signatures.includes(key));
  } finally {
    spy.mockRestore();
  }
}

test("drops expired delivery records at most once a minute, and on each missed lookup", async () => {
  const chatDb = ChatDatabase.getInstance();
  chatDb.upsertChatBuyAlerts(-1, { enabled: true });
  let clock = 0;
  const publisher = createBuyAlertPublisher({
    chatDb,
    tokenManager,
    sendHtml: async () => {},
    fetchPairStats: async () => null,
    now: () => clock,
  });
  const signatures = ["a", "b", "c", "d", "e", "f"];
  const publishAt = async (time: number, signature: string) => {
    clock = time;
    return mapKeys("delete", signatures, async () => {
      expect((await publisher.publish(event(signature))).posted).toBe(1);
    });
  };

  // A lookup that finds no record also clears that key.
  expect(await publishAt(0, "a")).toEqual(["a"]);
  expect(await publishAt(59_999, "b")).toEqual(["b"]);
  expect(await publishAt(60_000, "c")).toEqual(["c"]);
  // "a" expired at one hour. The next prune comes at most a minute later.
  expect(await publishAt(HOUR_MS, "d")).toEqual(["a", "d"]);
  // "b" expired here, but the last prune was less than a minute ago.
  expect(await publishAt(HOUR_MS + 59_999, "e")).toEqual(["e"]);
  expect(await publishAt(HOUR_MS + 60_000, "f")).toEqual(["b", "c", "f"]);
});

test("keeps no delivery record for a signature that no chat received", async () => {
  const chatDb = ChatDatabase.getInstance();
  chatDb.upsertChatBuyAlerts(-1, { enabled: true });
  let fail = true;
  const publisher = createBuyAlertPublisher({
    chatDb,
    tokenManager,
    sendHtml: async () => {
      if (fail) throw new Error("blocked");
    },
    fetchPairStats: async () => null,
  });

  expect(
    await mapKeys("set", ["lost"], async () => {
      expect((await publisher.publish(event("lost"))).posted).toBe(0);
    }),
  ).toEqual([]);
  fail = false;
  expect(
    await mapKeys("set", ["kept"], async () => {
      expect((await publisher.publish(event("kept"))).posted).toBe(1);
    }),
  ).toEqual(["kept"]);
});

test("a limit of one alert a minute lets the first alert of a chat through", async () => {
  const chatDb = ChatDatabase.getInstance();
  chatDb.upsertChatBuyAlerts(-1, { enabled: true });
  let clock = 1_000;
  const publisher = createBuyAlertPublisher({
    chatDb,
    tokenManager,
    sendHtml: async () => {},
    fetchPairStats: async () => null,
    now: () => clock,
    maxAlertsPerMinute: 1,
  });

  expect(await publisher.publish(event("first"))).toEqual({ posted: 1, skipped: [] });
  clock += 1;
  expect(await publisher.publish(event("second"))).toEqual({ posted: 0, skipped: ["rate:-1"] });
});

test("the test alert shows Pump.fun unless the pair is on Raydium", async () => {
  const chatDb = ChatDatabase.getInstance();
  const sent: string[] = [];
  const pairOn = (dexId: string): PairStats => ({
    priceUsd: null,
    marketCapUsd: null,
    priceChangeH24: null,
    url: null,
    dexId,
    quoteSymbol: "SOL",
    pairAddress: null,
    tokenName: null,
  });
  for (const dexId of ["orca", "Raydium-CLMM"]) {
    const publisher = createBuyAlertPublisher({
      chatDb,
      tokenManager,
      sendHtml: async (_chatId, text) => {
        sent.push(text.split("\n").find((line) => line.startsWith("DEX:")) ?? "");
      },
      fetchPairStats: async () => pairOn(dexId),
    });
    await publisher.sendTest(-4);
  }
  expect(sent).toEqual(["DEX: 💊 Pump.fun SOL", "DEX: ⚡ Raydium AMM SOL"]);
});
