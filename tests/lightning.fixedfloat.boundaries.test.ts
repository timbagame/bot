import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixedFloatConfig,
  FixedFloatClient,
  invoiceMatchesSats,
  OrderSchema,
} from "../src/services/lightning/fixedfloat";

const config = { key: "fake-key", secret: "fake-secret", refcode: "fake-ref" };
const env = {
  FIXEDFLOAT_ENABLED: "true",
  FIXEDFLOAT_API_KEY: " fake-key ",
  FIXEDFLOAT_API_SECRET: " fake-secret ",
  FIXEDFLOAT_REFCODE: " fake-ref ",
};
const currencies = [
  { code: "BTCLN", coin: "BTC", network: "LN", recv: 1, send: 1 },
  { code: "SOL", coin: "SOL", network: "SOL", recv: 1, send: 1 },
];
const price = {
  from: { code: "BTCLN", amount: "0.001", min: "0.0001", max: "0.002", usd: "100" },
  to: { code: "SOL", amount: "0.02", usd: "100" },
  errors: [] as string[],
};
const order = {
  id: "TEST01",
  token: "test-token",
  type: "float",
  status: "NEW",
  time: { expiration: 1 },
  from: { code: "BTCLN", amount: "0.0001", address: "synthetic-invoice" },
  to: { code: "SOL", amount: "0.02", address: "synthetic-destination" },
};

function useFetch(fn: (url: string, init?: RequestInit) => Response): typeof fetch {
  return Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => fn(String(url), init),
    {
      preconnect: () => {},
    },
  );
}

function marketClient(available: typeof currencies = currencies, quote = price) {
  return new FixedFloatClient(
    config,
    useFetch((url) =>
      Response.json({
        code: 0,
        data: url.endsWith("/ccies") ? available : quote,
      }),
    ),
  );
}

test("reads protected fixture credentials first, and trims environment values", () => {
  expect(fixedFloatConfig(env)).toEqual(config);
  expect(() => fixedFloatConfig({ ...env, FIXEDFLOAT_API_KEY: undefined })).toThrow(
    "credentials are required",
  );
  expect(() => fixedFloatConfig({ ...env, FIXEDFLOAT_API_SECRET: undefined })).toThrow(
    "credentials are required",
  );
  for (const FIXEDFLOAT_REFCODE of [undefined, "!ref", "ref!", "r".repeat(65)]) {
    expect(() => fixedFloatConfig({ ...env, FIXEDFLOAT_REFCODE })).toThrow(
      "FIXEDFLOAT_REFCODE is required",
    );
  }

  const folder = mkdtempSync(join(tmpdir(), "synthetic-ff-credentials-"));
  try {
    const file = join(folder, "key.txt");
    writeFileSync(file, " fake-file-key\n", { mode: 0o600 });
    expect(fixedFloatConfig({ ...env, FIXEDFLOAT_API_KEY_FILE: file })).toEqual({
      ...config,
      key: "fake-file-key",
    });
    const empty = join(folder, "empty.txt");
    writeFileSync(empty, "", { mode: 0o600 });
    expect(() => fixedFloatConfig({ ...env, FIXEDFLOAT_API_SECRET_FILE: empty })).toThrow(
      "FIXEDFLOAT_API_SECRET",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("validates the entire order ID, decimal text, rate type, and provider status", () => {
  for (const id of ["!TEST01", "TEST01!", "TEST010"]) {
    expect(OrderSchema.safeParse({ ...order, id }).success).toBe(false);
  }
  for (const amount of ["junk0.02", "0.02 coins"]) {
    expect(OrderSchema.safeParse({ ...order, to: { ...order.to, amount } }).success).toBe(false);
  }
  expect(OrderSchema.parse({ ...order, type: "fixed", status: "WITHDRAW" })).toMatchObject({
    type: "fixed",
    status: "WITHDRAW",
  });
  expect(OrderSchema.parse({ ...order, status: "PENDING" }).status).toBe("PENDING");
  expect(OrderSchema.parse({ ...order, status: "EXCHANGE" }).status).toBe("EXCHANGE");
});

test("accepts exact whole sats in long invoices but refuses invalid boundaries and partial sats", () => {
  const prefix = "lnbc1u1";
  const max = prefix + "x".repeat(3000 - prefix.length);
  expect(invoiceMatchesSats(max, "100")).toBe(true);
  expect(invoiceMatchesSats(max + "x", "100")).toBe(false);
  expect(invoiceMatchesSats("!" + max.slice(0, 2999), "100")).toBe(false);
  expect(invoiceMatchesSats(prefix + "x!", "100")).toBe(false);
  expect(invoiceMatchesSats("x" + prefix + "x", "100")).toBe(false);
  expect(invoiceMatchesSats("lnbc11synthetic", "100000000")).toBe(true);
  expect(invoiceMatchesSats("lnbc10000p1synthetic", "1")).toBe(true);
  expect(invoiceMatchesSats("lnbc10001p1synthetic", "1")).toBe(false);
});

test("requires the advertised route and checks response asset codes", async () => {
  const [btc, sol] = currencies;
  if (!btc || !sol) throw new Error("Expected currencies");
  for (const rows of [
    [{ ...btc, code: "BTC" }, sol],
    [{ ...btc, coin: "ETH" }, sol],
    [btc, { ...sol, code: "XSOL" }],
    [btc, { ...sol, coin: "ETH" }],
    [btc, { ...sol, send: 0 }],
  ])
    await expect(marketClient(rows).getMarket()).rejects.toThrow(
      "deposits are temporarily unavailable",
    );

  for (const invalid of [
    { ...price, from: { ...price.from, code: "BTC" } },
    { ...price, to: { ...price.to, code: "ETH" } },
  ])
    await expect(marketClient(currencies, invalid).getMarket()).rejects.toMatchObject({
      retrySafe: true,
    });
});

test("accepts both limit notices for market discovery and includes exact quote boundaries", async () => {
  const market = marketClient(currencies, { ...price, errors: ["LIMIT_MIN", "LIMIT_MAX"] });
  await expect(market.getMarket()).resolves.toEqual({
    btcUsd: 100_000,
    minSats: 10_000,
    maxSats: 200_000,
  });
  await expect(market.getQuote("10000")).rejects.toMatchObject({ retrySafe: true });
  for (const sats of ["10000", "200000"])
    await expect(marketClient().getQuote(sats)).resolves.toEqual(price);

  const fixedLimit = { ...price, from: { ...price.from, max: price.from.min } };
  await expect(marketClient(currencies, fixedLimit).getMarket()).resolves.toEqual({
    btcUsd: 100_000,
    minSats: 10_000,
    maxSats: 10_000,
  });
  for (const fields of [{ usd: "0" }, { min: "0" }, { min: "0.003" }]) {
    const invalid = { ...price, from: { ...price.from, ...fields } };
    await expect(marketClient(currencies, invalid).getMarket()).rejects.toMatchObject({
      retrySafe: true,
    });
  }
});

test("sends signed JSON without redirects and resets the budget at the exact minute boundary", async () => {
  let now = 1_000;
  const fetcher = useFetch((url, init) => {
    expect(url).toBe("https://ff.io/api/v2/order");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json; charset=UTF-8");
    expect(new Headers(init?.headers).get("X-API-KEY")).toBe("fake-key");
    return Response.json({ code: 0, data: order });
  });
  const client = new FixedFloatClient(config, fetcher, () => now);
  await Promise.all(Array.from({ length: 200 }, () => client.order("TEST01", "test-token")));
  await expect(client.order("TEST01", "test-token")).rejects.toThrow(
    "FixedFloat is temporarily unavailable",
  );
  now += 60_000;
  await expect(client.order("TEST01", "test-token")).resolves.toMatchObject({ id: "TEST01" });
});
