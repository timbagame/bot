import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import {
  JupiterClient,
  JupiterReferralUnavailableError,
  type JupiterQuoteResponse,
} from "../src/utils/jupiter";
import type { FetchLike } from "../src/types";

const MINT_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_B = "So11111111111111111111111111111111111111112";

type Call = { url: URL; init: RequestInit | undefined };

/** A fetch that records each request and answers with the next queued response. */
const recordingFetch = (...responses: Array<() => Response>) => {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    calls.push({ url: new URL(String(input)), init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (!next) throw new Error("no response queued");
    return next();
  };
  return { calls, fetchFn };
};

const json =
  (body: unknown, status = 200, statusText = "OK") =>
  () =>
    new Response(JSON.stringify(body), { status, statusText });
const text = (body: string, status: number, statusText: string) => () =>
  new Response(body, { status, statusText });

const callAt = (calls: Call[], index = 0): Call => {
  const call = calls[index];
  if (!call) throw new Error(`no request ${index}`);
  return call;
};

const routeStep = {
  swapInfo: {
    ammKey: "amm",
    label: "Meteora",
    inputMint: MINT_A,
    outputMint: MINT_B,
    inAmount: "1000",
    outAmount: "2000",
    feeAmount: "1",
    feeMint: MINT_A,
  },
  percent: 100,
  bps: 10_000,
};

const order = (overrides: Record<string, unknown> = {}) => ({
  inputMint: MINT_A,
  outputMint: MINT_B,
  inAmount: "1000",
  outAmount: "2000",
  otherAmountThreshold: "1990",
  swapMode: "ExactIn",
  slippageBps: 50,
  routePlan: [],
  ...overrides,
});

const instruction = (programId: string) => ({
  programId,
  accounts: [{ pubkey: MINT_A, isSigner: true, isWritable: false }],
  data: "AQ==",
});

const build = (overrides: Record<string, unknown> = {}) => ({
  inputMint: MINT_A,
  outputMint: MINT_B,
  inAmount: "1000",
  outAmount: "2000",
  otherAmountThreshold: "1990",
  swapMode: "ExactIn",
  slippageBps: 50,
  routePlan: [],
  computeBudgetInstructions: [],
  setupInstructions: [],
  swapInstruction: instruction("swap"),
  cleanupInstruction: null,
  otherInstructions: [],
  tipInstruction: null,
  addressesByLookupTableAddress: null,
  blockhashWithMetadata: { blockhash: [1, 2, 3], lastValidBlockHeight: 10 },
  ...overrides,
});

const client = (fetchFn: FetchLike, apiKey?: string) =>
  new JupiterClient("https://jup.test", fetchFn, apiKey);

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`rejected with a non-Error: ${String(error)}`, { cause: error });
  }
  throw new Error("expected a rejection");
};

let errorLog: ReturnType<typeof spyOn<Console, "error">>;
let debugLog: ReturnType<typeof spyOn<Console, "debug">>;
const savedApiKey = process.env.JUPITER_API_KEY;

beforeEach(() => {
  delete process.env.JUPITER_API_KEY;
  errorLog = spyOn(console, "error").mockImplementation(() => {});
  debugLog = spyOn(console, "debug").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedApiKey === undefined) delete process.env.JUPITER_API_KEY;
  else process.env.JUPITER_API_KEY = savedApiKey;
});

describe("JupiterClient base URL", () => {
  test("defaults to the public Jupiter API", async () => {
    const { calls, fetchFn } = recordingFetch(json(order()));
    await new JupiterClient(undefined, fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
    });
    expect(callAt(calls).url.origin + callAt(calls).url.pathname).toBe(
      "https://api.jup.ag/swap/v2/order",
    );
  });

  test("drops one trailing slash from a configured base URL", async () => {
    const { calls, fetchFn } = recordingFetch(json(order()));
    await new JupiterClient("https://jup.test/", fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
    });
    expect(callAt(calls).url.href).toStartWith("https://jup.test/swap/v2/order?");
  });
});

describe("JupiterClient order request", () => {
  test("a plain quote sends only the swap fields, as a JSON GET, and logs no URL", async () => {
    const { calls, fetchFn } = recordingFetch(json(order()));
    await client(fetchFn).getQuote({ inputMint: MINT_A, outputMint: MINT_B, amount: "1000" });

    const { url, init } = callAt(calls);
    expect([...url.searchParams.entries()]).toEqual([
      ["inputMint", MINT_A],
      ["outputMint", MINT_B],
      ["amount", "1000"],
    ]);
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({ Accept: "application/json" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(debugLog).not.toHaveBeenCalled();
  });

  test("a referral quote sends every integrator field and logs the order URL", async () => {
    const { calls, fetchFn } = recordingFetch(
      json(order({ feeBps: 150, platformFee: { feeBps: 150 } })),
    );
    await client(fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
      taker: "taker",
      referralAccount: "ref",
      referralFee: 150,
      payer: "payer",
      closeAuthority: "close",
    });

    const { url } = callAt(calls);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
      taker: "taker",
      referralAccount: "ref",
      referralFee: "150",
      payer: "payer",
      closeAuthority: "close",
    });
    expect(debugLog.mock.calls).toEqual([["Jupiter order URL:", url.toString()]]);
  });

  test("getSwapTransaction asks for the quoted route with the user as taker", async () => {
    const { calls, fetchFn } = recordingFetch(
      json(order({ transaction: "dHg=", requestId: "req", feeBps: 100 })),
    );
    await client(fetchFn).getSwapTransaction({
      userPublicKey: "user",
      quoteResponse: {
        inputMint: MINT_A,
        inAmount: "1000",
        outputMint: MINT_B,
        outAmount: "2000",
        otherAmountThreshold: "0",
        swapMode: "ExactIn",
        slippageBps: 50,
        priceImpactPct: "0",
        routePlan: [],
      },
      amountOverride: "777",
      referralAccount: "ref",
      referralFee: 100,
      payer: "payer",
      closeAuthority: "close",
    });

    expect(Object.fromEntries(callAt(calls).url.searchParams)).toEqual({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "777",
      taker: "user",
      referralAccount: "ref",
      referralFee: "100",
      payer: "payer",
      closeAuthority: "close",
    });
  });
});

describe("JupiterClient order response", () => {
  test("keeps the route plan, string price impact and total fee rate", async () => {
    const { fetchFn } = recordingFetch(
      json(
        order({
          routePlan: [routeStep],
          priceImpactPct: "1.25",
          priceImpact: 3,
          feeBps: 150,
          platformFee: { feeBps: 120, amount: "5" },
        }),
      ),
    );
    const quote = await client(fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
    });

    expect(quote.routePlan).toEqual([routeStep]);
    expect(quote.priceImpactPct).toBe("1.25");
    expect(quote.feeBps).toBe(150);
    expect(quote.platformFee).toEqual({ feeBps: 120, amount: "5" });
  });

  test("uses the platform fee rate when the total fee rate is missing", async () => {
    const { fetchFn } = recordingFetch(json(order({ platformFee: { feeBps: 120 } })));
    const quote = await client(fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
    });
    expect(quote.feeBps).toBe(120);
  });

  test("reports a referral that Jupiter says it applied, even when none was required", async () => {
    const { fetchFn } = recordingFetch(json(order({ referralApplied: true })));
    const quote = await client(fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
    });
    expect(quote.referralApplied).toBe(true);
  });

  test("rejects a platform fee rate that Jupiter sends as text", async () => {
    const { fetchFn } = recordingFetch(json(order({ platformFee: { feeBps: "30" } })));
    const error = await rejection(
      client(fetchFn).getQuote({ inputMint: MINT_A, outputMint: MINT_B, amount: "1000" }),
    );
    expect(error.message).toStartWith("Failed to request Jupiter order:");
  });

  test("rejects an order without an output amount", async () => {
    const { fetchFn } = recordingFetch(json(order({ outAmount: undefined })));
    const error = await rejection(
      client(fetchFn).getQuote({ inputMint: MINT_A, outputMint: MINT_B, amount: "1000" }),
    );
    expect(error.message).toStartWith("Failed to request Jupiter order:");
  });

  test("rejects a route step whose label is not text", async () => {
    const badStep = { ...routeStep, swapInfo: { ...routeStep.swapInfo, label: 7 } };
    const { fetchFn } = recordingFetch(json(order({ routePlan: [badStep] })));
    const error = await rejection(
      client(fetchFn).getQuote({ inputMint: MINT_A, outputMint: MINT_B, amount: "1000" }),
    );
    expect(error.message).toStartWith("Failed to request Jupiter order:");
  });

  test("getSwapTransaction returns the order fields and the order in order mode", async () => {
    const { fetchFn } = recordingFetch(
      json(
        order({
          transaction: "dHg=",
          requestId: "req",
          quoteId: "quote",
          router: "metis",
          expireAt: "soon",
          priceImpactPct: "0.3",
          priceImpact: 0.3,
          routePlan: [routeStep],
        }),
      ),
    );
    const response = await client(fetchFn).getSwapTransaction({
      userPublicKey: "user",
      quoteResponse: {
        inputMint: MINT_A,
        inAmount: "1000",
        outputMint: MINT_B,
        outAmount: "2000",
        otherAmountThreshold: "0",
        swapMode: "ExactIn",
        slippageBps: 50,
        priceImpactPct: "0",
        routePlan: [],
      },
    });

    expect(response).toMatchObject({
      swapTransaction: "dHg=",
      requestId: "req",
      quoteId: "quote",
      router: "metis",
      expireAt: "soon",
      priceImpactPct: "0.3",
      priceImpact: 0.3,
      routePlan: [routeStep],
    });
    expect(response.order?.mode).toBe("order");
  });

  test("getSwapTransaction leaves out a price impact text that the order lacks", async () => {
    const { fetchFn } = recordingFetch(
      json(order({ transaction: "dHg=", requestId: "req", priceImpact: 0.3 })),
    );
    const response = await client(fetchFn).getSwapTransaction({
      userPublicKey: "user",
      quoteResponse: {
        inputMint: MINT_A,
        inAmount: "1000",
        outputMint: MINT_B,
        outAmount: "2000",
        otherAmountThreshold: "0",
        swapMode: "ExactIn",
        slippageBps: 50,
        priceImpactPct: "0",
        routePlan: [],
      },
    });
    expect(response.priceImpactPct).toBeUndefined();
    expect(response.priceImpact).toBe(0.3);
  });
});

describe("JupiterClient order errors", () => {
  const quote = (fetchFn: FetchLike, referral = false) =>
    client(fetchFn).getQuote({
      inputMint: MINT_A,
      outputMint: MINT_B,
      amount: "1000",
      ...(referral ? { referralAccount: "ref", referralFee: 100 } : {}),
    });

  test("an HTTP error shows the trimmed Jupiter message, logs it and keeps the cause", async () => {
    const { fetchFn } = recordingFetch(
      text(JSON.stringify({ error: "  boom  " }), 400, "Bad Request"),
    );
    const error = await rejection(quote(fetchFn));
    expect(error.message).toBe(
      "Failed to request Jupiter order: Jupiter order failed: 400 Bad Request - boom",
    );
    expect(error.cause).toEqual(new Error("Jupiter order failed: 400 Bad Request - boom"));
    expect(errorLog.mock.calls).toEqual([["Error requesting Jupiter order:", error.cause]]);
  });

  test("a blank JSON message falls back to the whole trimmed body", async () => {
    const { fetchFn } = recordingFetch(text(' {"error":"   "} ', 500, "Oops"));
    const error = await rejection(quote(fetchFn));
    expect(error.message).toBe(
      'Failed to request Jupiter order: Jupiter order failed: 500 Oops - {"error":"   "}',
    );
  });

  test("a JSON message that is not text falls back to the whole body", async () => {
    const { fetchFn } = recordingFetch(text('{"error":5}', 500, "Oops"));
    const error = await rejection(quote(fetchFn));
    expect(error.message).toBe(
      'Failed to request Jupiter order: Jupiter order failed: 500 Oops - {"error":5}',
    );
  });

  test("a JSON null body falls back to its text", async () => {
    const { fetchFn } = recordingFetch(text("null", 500, "Oops"));
    const error = await rejection(quote(fetchFn));
    expect(error.message).toBe(
      "Failed to request Jupiter order: Jupiter order failed: 500 Oops - null",
    );
  });

  test("a plain text body is trimmed, and a blank body becomes an unknown error", async () => {
    const plain = await rejection(quote(recordingFetch(text("  down  ", 503, "Busy")).fetchFn));
    expect(plain.message).toBe(
      "Failed to request Jupiter order: Jupiter order failed: 503 Busy - down",
    );

    const blank = await rejection(quote(recordingFetch(text("   ", 503, "Busy")).fetchFn));
    expect(blank.message).toBe(
      "Failed to request Jupiter order: Jupiter order failed: 503 Busy - Unknown Jupiter error",
    );
  });

  test("only a 'Failed to get quotes' error with referral parameters is a referral error", async () => {
    const unavailable = await rejection(
      quote(recordingFetch(text('{"error":"Failed to get quotes"}', 400, "Bad")).fetchFn, true),
    );
    expect(unavailable).toBeInstanceOf(JupiterReferralUnavailableError);
    expect(unavailable.message).toBe(
      "Jupiter could not quote this route with referral parameters.",
    );
    expect(errorLog).not.toHaveBeenCalled();

    const other = await rejection(
      quote(recordingFetch(text('{"error":"Route not found"}', 400, "Bad")).fetchFn, true),
    );
    expect(other).not.toBeInstanceOf(JupiterReferralUnavailableError);
    expect(other.message).toBe(
      "Failed to request Jupiter order: Jupiter order failed: 400 Bad - Route not found",
    );
  });

  test("an OK error payload shows its code only when Jupiter sends a numeric one", async () => {
    const coded = await rejection(
      quote(recordingFetch(json({ errorMessage: "too small", errorCode: 3 })).fetchFn),
    );
    expect(coded.message).toBe(
      "Failed to request Jupiter order: Jupiter order error (code 3): too small",
    );

    const plain = await rejection(quote(recordingFetch(json({ error: "no route" })).fetchFn));
    expect(plain.message).toBe("Failed to request Jupiter order: Jupiter order error: no route");
  });
});

describe("JupiterClient build", () => {
  const request = { inputMint: MINT_A, outputMint: MINT_B, amount: "1000" };

  test("a plain build request sends only the swap fields as a JSON GET", async () => {
    const { calls, fetchFn } = recordingFetch(json(build()));
    await client(fetchFn).getBuildInstructions(request);

    const { url, init } = callAt(calls);
    expect(url.pathname).toBe("/swap/v2/build");
    expect([...url.searchParams.entries()]).toEqual([
      ["inputMint", MINT_A],
      ["outputMint", MINT_B],
      ["amount", "1000"],
    ]);
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({ Accept: "application/json" });
  });

  test("keeps instruction accounts", async () => {
    const { fetchFn } = recordingFetch(json(build()));
    const result = await client(fetchFn).getBuildInstructions(request);
    expect(result.swapInstruction).toEqual(instruction("swap"));
  });

  test("rejects a build without a swap instruction", async () => {
    const { fetchFn } = recordingFetch(json(build({ swapInstruction: undefined })));
    const error = await rejection(client(fetchFn).getBuildInstructions(request));
    expect(error.message).toStartWith("Failed to request Jupiter build:");
  });

  test("an OK error payload shows its code only when Jupiter sends a numeric one", async () => {
    const coded = await rejection(
      client(recordingFetch(json({ error: "bad", errorCode: 7 })).fetchFn).getBuildInstructions(
        request,
      ),
    );
    expect(coded.message).toBe(
      "Failed to request Jupiter build: Jupiter build error (code 7): bad",
    );

    const plain = await rejection(
      client(recordingFetch(json({ errorMessage: "worse" })).fetchFn).getBuildInstructions(request),
    );
    expect(plain.message).toBe("Failed to request Jupiter build: Jupiter build error: worse");
    expect(plain.cause).toBeInstanceOf(Error);
    expect(errorLog).toHaveBeenLastCalledWith("Error requesting Jupiter build:", plain.cause);
  });
});

describe("JupiterClient execute", () => {
  const execute = (fetchFn: FetchLike, apiKey?: string) =>
    client(fetchFn, apiKey).executeOrder({ requestId: "req", signedTransaction: "c2ln" });

  test("posts JSON with the API key and returns the signature status", async () => {
    const status = { slot: 9, confirmations: 2, confirmationStatus: "confirmed" };
    const { calls, fetchFn } = recordingFetch(
      json({ status: "Success", signature: "sig", signatureStatus: status }),
    );
    const result = await execute(fetchFn, "key");

    const { init } = callAt(calls);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-api-key": "key",
    });
    expect(init?.body).toBe(JSON.stringify({ requestId: "req", signedTransaction: "c2ln" }));
    expect(result.signatureStatus).toEqual(status);
  });

  test("rejects a signature that is not text", async () => {
    const error = await rejection(execute(recordingFetch(json({ signature: 5 })).fetchFn));
    expect(error.message).toStartWith("Failed to execute Jupiter order:");
  });

  test("an OK error payload is logged and keeps its cause", async () => {
    const error = await rejection(
      execute(recordingFetch(json({ error: "", errorMessage: "slippage" })).fetchFn),
    );
    expect(error.message).toBe("Failed to execute Jupiter order: slippage");
    expect(error.cause).toBeInstanceOf(Error);
    expect(errorLog.mock.calls).toEqual([
      [
        "Jupiter execute response",
        JSON.stringify({ error: "", errorMessage: "slippage" }, null, 2),
      ],
      ["Error executing Jupiter order:", error.cause],
    ]);

    const fromError = await rejection(execute(recordingFetch(json({ error: "expired" })).fetchFn));
    expect(fromError.message).toBe("Failed to execute Jupiter order: expired");
  });
});

describe("JupiterClient.formatQuoteForDisplay", () => {
  const quote = (overrides: Partial<JupiterQuoteResponse> = {}): JupiterQuoteResponse => ({
    inputMint: MINT_A,
    inAmount: "2000000",
    outputMint: MINT_B,
    outAmount: "5000000",
    otherAmountThreshold: "0",
    swapMode: "ExactIn",
    slippageBps: 50,
    priceImpactPct: "0.123",
    routePlan: [],
    ...overrides,
  });
  const format = (value: JupiterQuoteResponse) =>
    new JupiterClient("https://jup.test", recordingFetch().fetchFn).formatQuoteForDisplay(
      value,
      6,
      6,
      "IN",
      "OUT",
    );

  test("shows every line of a full quote", () => {
    expect(
      format(
        quote({
          feeBps: 30,
          platformFee: { feeBps: 20, amount: "1500000" },
          routePlan: [routeStep],
          totalTime: 42,
        }),
      ),
    ).toBe(
      "🔄 <b>Swap Preview</b>\n\n" +
        "📥 <b>You pay:</b> 2.000000 IN\n" +
        "📤 <b>You receive:</b> 5.000000 OUT\n" +
        "💹 <b>Rate:</b> 1 IN = 2.5 OUT\n" +
        "📊 <b>Price Impact:</b> 0.12%\n" +
        "🎯 <b>Slippage:</b> 0.5%\n" +
        "💸 <b>Fee:</b> 0.30%\n" +
        "💰 <b>Platform Fee:</b> 1.500000 IN\n" +
        "🛣️ <b>Route:</b> Meteora\n" +
        "\n⏱️ <b>Time taken:</b> 42ms",
    );
  });

  test("a bare quote has no fee, route or time lines", () => {
    expect(format(quote())).toBe(
      "🔄 <b>Swap Preview</b>\n\n" +
        "📥 <b>You pay:</b> 2.000000 IN\n" +
        "📤 <b>You receive:</b> 5.000000 OUT\n" +
        "💹 <b>Rate:</b> 1 IN = 2.5 OUT\n" +
        "📊 <b>Price Impact:</b> 0.12%\n" +
        "🎯 <b>Slippage:</b> 0.5%\n",
    );
  });

  test("a zero input shows a zero rate", () => {
    expect(format(quote({ inAmount: "0" }))).toContain("💹 <b>Rate:</b> 1 IN = 0 OUT\n");
  });

  test("a negative input shows a zero rate, even when the ratio is positive", () => {
    expect(format(quote({ inAmount: "-2000000", outAmount: "-5000000" }))).toContain(
      "💹 <b>Rate:</b> 1 IN = 0 OUT\n",
    );
  });

  test("an unnamed route shows Unknown", () => {
    const unnamed = { ...routeStep, swapInfo: { ...routeStep.swapInfo, label: "" } };
    expect(format(quote({ routePlan: [unnamed] }))).toContain("🛣️ <b>Route:</b> Unknown\n");
  });

  test("a quote without a route plan from an untyped caller has no route line", () => {
    const value = quote();
    Reflect.deleteProperty(value, "routePlan");
    expect(format(value)).not.toContain("Route:");
  });

  test("shows the time taken only for a finite positive time", () => {
    for (const totalTime of [0, -5, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(format(quote({ totalTime }))).not.toContain("Time taken");
    }
    expect(format(quote({ totalTime: 1 }))).toEndWith("\n⏱️ <b>Time taken:</b> 1ms");
  });
});

describe("JupiterClient.validateSwapParams", () => {
  const jc = new JupiterClient("https://jup.test", recordingFetch().fetchFn);

  test("returns the exact reason for each refusal", () => {
    expect(jc.validateSwapParams("not-a-mint", MINT_B, "1")).toEqual({
      valid: false,
      error: "Invalid token mint address",
    });
    expect(jc.validateSwapParams(MINT_A, "not-a-mint", "0")).toEqual({
      valid: false,
      error: "Invalid token mint address",
    });
    expect(jc.validateSwapParams(MINT_A, MINT_B, "0")).toEqual({
      valid: false,
      error: "Invalid amount",
    });
    expect(jc.validateSwapParams(MINT_A, MINT_A, "1")).toEqual({
      valid: false,
      error: "Cannot swap the same token",
    });
    expect(jc.validateSwapParams(MINT_A, MINT_B, "1")).toEqual({ valid: true });
  });
});
