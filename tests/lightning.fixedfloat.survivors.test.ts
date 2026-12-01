import { describe, expect, test } from "bun:test";
import {
  FixedFloatClient,
  FixedFloatError,
  invoiceMatchesSats,
} from "../src/services/lightning/fixedfloat";

const config = { key: "fake-key", secret: "fake-secret", refcode: "fake-ref" };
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

function client(answer: (url: string) => Response): FixedFloatClient {
  const fetcher = Object.assign(async (url: Parameters<typeof fetch>[0]) => answer(String(url)), {
    preconnect: () => {},
  });
  return new FixedFloatClient(config, fetcher);
}

/** The error a failed call throws, so a test can read its retry flag. */
async function failure(call: Promise<unknown>): Promise<FixedFloatError> {
  try {
    await call;
  } catch (error) {
    if (error instanceof FixedFloatError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

describe("FixedFloat response envelope", () => {
  test("an HTTP error is an ambiguous failure even with a valid body", async () => {
    const failed = client(() => Response.json({ code: 0, data: order }, { status: 500 }));
    expect((await failure(failed.order("TEST01", "test-token"))).retrySafe).toBe(false);
  });

  test("a provider error code is a failure that is safe to retry", async () => {
    const refused = client(() => Response.json({ code: 301, data: order }));
    expect((await failure(refused.order("TEST01", "test-token"))).retrySafe).toBe(true);
  });
});

describe("FixedFloat orders", () => {
  test.each(["EXPIRED", "EMERGENCY"])("reads an order with status %s", async (status) => {
    const read = client(() => Response.json({ code: 0, data: { ...order, status } }));
    expect((await read.order("TEST01", "test-token")).status).toBe(status);
  });

  test("a created order without its access token is an ambiguous failure", async () => {
    const { token: _token, ...withoutToken } = order;
    const created = client(() => Response.json({ code: 0, data: withoutToken }));
    expect((await failure(created.create("10000", "synthetic-destination"))).retrySafe).toBe(false);
  });
});

describe("FixedFloat market", () => {
  test("an unknown quote error is a failure that is safe to retry", async () => {
    const market = client((url) =>
      Response.json({
        code: 0,
        data: url.endsWith("/ccies") ? currencies : { ...price, errors: ["MAINTENANCE"] },
      }),
    );
    expect((await failure(market.getMarket())).retrySafe).toBe(true);
  });
});

describe("invoiceMatchesSats", () => {
  test("refuses an invoice with a character that is not a letter or digit inside it", () => {
    expect(invoiceMatchesSats("lnbc100u1synthetic", "10000")).toBe(true);
    expect(invoiceMatchesSats("lnbc100u1synth-etic", "10000")).toBe(false);
  });
});
