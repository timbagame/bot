import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair } from "#solana";
import type { TokenPolicy } from "@timbagame/protocol/oracle";
import {
  answers,
  botModule,
  callsTo,
  failApiMethod,
  overrideApiMethod,
  press,
  resetCalls,
  restoreStubs,
  sendText,
  stub,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { fake, itemAt } from "./helpers/fakes";
import {
  FinanceLedgerService,
  type FinanceBackfillBatchResult,
  type FinanceLedgerSnapshot,
} from "../src/services/finance-ledger";
import type { GameData } from "../src/types";
import type { PendingGameCreationRecord } from "../src/utils/game-database";
import type { TimbaProgram } from "../src/utils/timba-program";
import type { TokenManager } from "../src/utils/token-manager";
import * as contractCapital from "../src/services/contract-capital";
import { contractCapabilities } from "../src/utils/contract-idl";
import * as priceService from "../src/utils/price-service";
import { OracleClient } from "../src/utils/oracle";

useBotHarness();

// The finance report is restricted to this admin (see FINANCE_ADMIN_TELEGRAM_IDS).
const ADMIN = 5_162_530;
const TIMBA = "TimbaMint1111111111111111111111111111111111";

let savedTokenManager: TokenManager;
let snapshotSpy: ReturnType<typeof spyOn>;
let backfillSpy: ReturnType<typeof spyOn>;
let capitalSpy: ReturnType<typeof spyOn>;
let policiesSpy: ReturnType<typeof spyOn>;
let priceSpy: ReturnType<typeof spyOn>;
let fetchSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;

/** A fetch stub that answers every request with a new `response()`. */
const answerFetch = (response: () => Response): typeof fetch =>
  Object.assign(async () => response(), { preconnect: fetch.preconnect });

beforeEach(async () => {
  resetCalls();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
  const operator = await Keypair.generate();
  stub(wallet, "getOperatorKeypair", async () => operator);
  snapshotSpy = spyOn(FinanceLedgerService.prototype, "getSnapshot").mockResolvedValue(
    fake<FinanceLedgerSnapshot>({
      gameClaimable: [{ mint: TIMBA, amountRaw: 2_000_000n }],
      swapClaimable: [],
      coverage: "complete",
      backfill: { totalSources: 1, completedSources: 1, processedTransactions: 3, lastError: null },
    }),
  );
  backfillSpy = spyOn(FinanceLedgerService.prototype, "backfillNextBatch").mockResolvedValue(
    fake<FinanceBackfillBatchResult>({ complete: true }),
  );
  capitalSpy = spyOn(contractCapital, "getContractCapitalLamports").mockResolvedValue(5_000_000n);
  policiesSpy = spyOn(OracleClient.prototype, "getTokenPolicies").mockResolvedValue([
    fake<TokenPolicy>({ mint: TIMBA }),
  ]);
  priceSpy = spyOn(priceService, "getUsdPrice").mockResolvedValue(
    fake<priceService.CachedPriceLookup>({ price: 0.5 }),
  );
  savedTokenManager = botModule.__test_getTokenManager();
  botModule.__test_setTokenManager(
    fake<TokenManager>({
      autoDiscoverTokenInfo: async (mint: string) =>
        mint === TIMBA ? { ticker: "TIMBA", decimals: 6 } : null,
    }),
  );
});

afterEach(() => {
  botModule.__test_setTokenManager(savedTokenManager);
  restoreStubs();
  for (const spy of [snapshotSpy, backfillSpy, capitalSpy, policiesSpy, priceSpy]) {
    spy.mockRestore();
  }
  fetchSpy?.mockRestore();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

const settle = () => Bun.sleep(20);

describe("/finance", () => {
  test("is silently ignored for other users", async () => {
    await sendText("/finance", { userId: ADMIN + 1 });
    await settle();

    expect(callsTo("sendMessage")).toHaveLength(0);
    expect(snapshotSpy).not.toHaveBeenCalled();
  });

  test("builds the report in the background with priced claimable fees", async () => {
    await sendText("/finance", { userId: ADMIN });
    await settle();

    expect(callsTo("sendMessage")[0]?.payload.text).toBe(
      "⏳ Building the finance report. You can continue using the bot.",
    );
    const report = itemAt(callsTo("editMessageText"), -1).payload.text as string;
    expect(report).toContain("📊 <b>Timba Finance: Last 30 days</b>");
    expect(report.split("\n")).toContain("2 TIMBA ≈ $1.00");
    expect(priceSpy).toHaveBeenCalledWith({ tokenMint: TIMBA });
    expect(capitalSpy).toHaveBeenCalledTimes(1);
    // Contract 0.3.0 has no game token accounts: the capital is read for the policy mints.
    // Contract 0.2.0 has them, and no policy mints.
    expect(capitalSpy.mock.calls[0]?.slice(2)).toEqual(
      contractCapabilities.oracleTokenPolicy ? [[TIMBA], false] : [[], true],
    );
  });

  test("tokens without metadata or price are still reported", async () => {
    botModule.__test_setTokenManager(
      fake<TokenManager>({ autoDiscoverTokenInfo: async () => null }),
    );
    priceSpy.mockResolvedValue(null);

    await sendText("/finance", { userId: ADMIN });
    await settle();

    expect(callsTo("editMessageText")).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("a token without a price is reported as unpriced", async () => {
    priceSpy.mockResolvedValue(null);

    await sendText("/finance", { userId: ADMIN });
    await settle();

    expect(itemAt(callsTo("editMessageText"), -1).payload.text.split("\n")).toContain(
      "2 TIMBA (unpriced)",
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("failing to send the loading message is a command error", async () => {
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await sendText("/finance", { userId: ADMIN });

    expect(errorSpy).toHaveBeenCalledWith("Error in finance command:", expect.anything());
  });

  test("period buttons refresh the report in place", async () => {
    await press("finance:7d", { userId: ADMIN });
    await settle();

    expect(answers()).toContain("Refreshing finance report…");
    expect(itemAt(callsTo("editMessageText"), -1).payload.text).toContain("TIMBA");
  });

  test.each(["7d", "30d", "90d"] as const)("the %s button shows that period", async (period) => {
    await press(`finance:${period}`, { userId: ADMIN });
    await settle();

    expect(itemAt(callsTo("editMessageText"), -1).payload.text).toStartWith(
      `📊 <b>Timba Finance: Last ${period.slice(0, -1)} days</b>`,
    );
  });

  test.each(["xfinance:7d", "finance:7dx"])("%s is not a period button", async (data) => {
    await press(data, { userId: ADMIN });
    await settle();

    expect(answers()).not.toContain("Refreshing finance report…");
    expect(snapshotSpy).not.toHaveBeenCalled();
  });

  test("a failed period button is logged and answered", async () => {
    let attempts = 0;
    overrideApiMethod("answerCallbackQuery", () => {
      attempts += 1;
      return attempts === 1
        ? { ok: false, error_code: 400, description: "Bad Request: query is too old" }
        : true;
    });

    await press("finance:7d", { userId: ADMIN });

    expect(errorSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "Error in finance report:",
    ]);
    expect(answers()).toEqual(["Refreshing finance report…", "Unable to load finance report"]);
  });
});

describe("finance ledger wiring", () => {
  afterEach(() => {
    botModule.__test_resetFinanceServices();
  });

  test("the reader uses its own confirmed connection that does not retry rate limits", async () => {
    // The connection reads globalThis.fetch when it is created.
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      answerFetch(() => new Response("", { status: 429 })),
    );
    botModule.__test_resetFinanceServices();
    const finance = botModule.__test_getFinanceReadContext();

    expect(botModule.__test_getFinanceReadContext()).toBe(finance);
    expect(finance.connection).not.toBe(wallet.getConnection());
    expect(finance.connection.rpcEndpoint).toBe(wallet.getConnection().rpcEndpoint);
    expect(finance.connection.commitment).toBe("confirmed");
    expect(finance.program).toBeDefined();

    await expect(finance.connection.getSlot()).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("the ledger service is created once, even for concurrent first requests", async () => {
    botModule.__test_resetFinanceServices();
    const operator = await Keypair.generate();
    let keypairRequests = 0;
    stub(wallet, "getOperatorKeypair", async () => {
      keypairRequests += 1;
      return operator;
    });

    const [first, second] = await Promise.all([
      botModule.__test_getFinanceLedgerService(),
      botModule.__test_getFinanceLedgerService(),
    ]);
    expect(second).toBe(first);
    expect(keypairRequests).toBe(2);

    expect(await botModule.__test_getFinanceLedgerService()).toBe(first);
    expect(keypairRequests).toBe(2);
  });

  test("a reset drops the read context and the ledger service", async () => {
    const context = botModule.__test_getFinanceReadContext();
    const service = await botModule.__test_getFinanceLedgerService();

    botModule.__test_resetFinanceServices();

    expect(botModule.__test_getFinanceReadContext()).not.toBe(context);
    expect(await botModule.__test_getFinanceLedgerService()).not.toBe(service);
  });

  test("the backfill worker indexes the last 90 days", async () => {
    await botModule.__test_financeBackfillWorker.runOnce();

    const startTime = backfillSpy.mock.calls[0]?.[0] as number;
    const ninetyDays = 90 * 86_400_000;
    expect(Math.abs(Date.now() - ninetyDays - startTime)).toBeLessThan(10 * 60_000);
  });

  test("completed games resolve their token mint from the game database", async () => {
    const service: any = await botModule.__test_getFinanceLedgerService();
    const gameDb = botModule.__test_getGameDatabase();
    stub(gameDb, "getGame", (address: string) =>
      address === "KnownGame" ? fake<GameData>({ token_mint: TIMBA }) : null,
    );

    expect(service.resolveGameMint("KnownGame")).toBe(TIMBA);
    expect(service.resolveGameMint("UnknownGame")).toBeUndefined();
    // The ledger service is created once and reused.
    expect(await botModule.__test_getFinanceLedgerService()).toBe(service);
  });
});

describe("/status", () => {
  const originalNetwork = process.env["SOLANA_NETWORK"];

  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      answerFetch(
        () =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 123 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
  });

  afterEach(() => {
    if (originalNetwork === undefined) Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
    else process.env["SOLANA_NETWORK"] = originalNetwork;
  });

  const statusText = () => String(itemAt(callsTo("sendMessage"), -1).payload.text);

  test("admins get a health report probing the configured endpoints", async () => {
    process.env["SOLANA_NETWORK"] = "https://rpc-a.example,https://rpc-b.example";

    await sendText("/status", { userId: ADMIN });

    const text = statusText();
    expect(text).toContain("rpc-a.example");
    expect(text).toContain("rpc-b.example");
    // The wallet's active endpoint is listed even when not configured.
    expect(text).toContain(new URL(wallet.getConnection().rpcEndpoint).host);
  });

  test("an unparsable SOLANA_NETWORK still reports the active endpoint", async () => {
    process.env["SOLANA_NETWORK"] = "[not json]";

    await sendText("/status", { userId: ADMIN });

    expect(
      warnSpy.mock.calls.some(
        (call: unknown[]) => call[0] === "Unable to parse SOLANA_NETWORK for /status:",
      ),
    ).toBe(true);
    expect(statusText()).toContain(new URL(wallet.getConnection().rpcEndpoint).host);
  });

  test("the active endpoint is not duplicated when it is configured", async () => {
    process.env["SOLANA_NETWORK"] = wallet.getConnection().rpcEndpoint;

    await sendText("/status", { userId: ADMIN });

    const host = new URL(wallet.getConnection().rpcEndpoint).host;
    expect(statusText().split(host).length - 1).toBe(1);
  });

  test("without SOLANA_NETWORK the default mainnet endpoint is probed", async () => {
    Reflect.deleteProperty(process.env, "SOLANA_NETWORK");

    await sendText("/status", { userId: ADMIN });

    const lines = statusText().split("\n");
    expect(lines.some((line) => line.startsWith("✅ 2. api.mainnet-beta.solana.com"))).toBe(true);
  });

  test("an unparsable SOLANA_NETWORK lists only the active endpoint", async () => {
    process.env["SOLANA_NETWORK"] = "[not json]";

    await sendText("/status", { userId: ADMIN });

    const lines = statusText().split("\n");
    const host = new URL(wallet.getConnection().rpcEndpoint).host;
    expect(lines.filter((line) => /^\S+ \d+\. /u.test(line))).toEqual([
      expect.stringMatching(new RegExp(`^✅ 1\\. ${host.replaceAll(".", "\\.")}.* \\(active\\): `)),
    ]);
  });

  test("a configured active endpoint keeps its place and is marked active", async () => {
    const active = wallet.getConnection().rpcEndpoint;
    process.env["SOLANA_NETWORK"] = `https://rpc-a.example,${active}`;

    await sendText("/status", { userId: ADMIN });

    const lines = statusText().split("\n");
    expect(lines.some((line) => line.startsWith("✅ 1. rpc-a.example:"))).toBe(true);
    expect(
      lines.some(
        (line) => line.startsWith(`✅ 2. ${new URL(active).host}`) && line.includes(" (active): "),
      ),
    ).toBe(true);
  });

  test("shows game locks and pending game creations", async () => {
    const gameDb = botModule.__test_getGameDatabase();
    stub(gameDb, "getPendingGameCreationAuditRecords", () => [
      fake<PendingGameCreationRecord>({ state: "submitted", recovery_paused_at: null }),
      fake<PendingGameCreationRecord>({ state: "prepared", recovery_paused_at: 1 }),
    ]);

    await sendText("/status", { userId: ADMIN });

    const lines = statusText().split("\n");
    expect(lines).toContain("Active game locks: 0");
    expect(lines).toContain("Pending game creations: 2 (1 prepared, 1 submitted, 1 paused)");
  });

  test("other users get no reply", async () => {
    await sendText("/status", { userId: ADMIN + 1 });
    expect(callsTo("sendMessage")).toHaveLength(0);
  });

  test("a failed reply is reported as a command error", async () => {
    failApiMethod("sendMessage", "Forbidden: bot was blocked by the user", 403);

    await sendText("/status", { userId: ADMIN });

    expect(errorSpy).toHaveBeenCalledWith("Error in status command:", expect.anything());
  });
});

describe("/oracle", () => {
  afterEach(() => {
    botModule.__test_resetProgram();
  });

  test("shows the fee, timeouts and player limits from the oracle account", async () => {
    const operator = (await Keypair.generate()).publicKey;
    const fetched: unknown[] = [];
    botModule.__test_setProgram(
      fake<TimbaProgram>({
        programId: (await Keypair.generate()).publicKey,
        account: {
          oracle: {
            fetch: async (pda: unknown) => {
              fetched.push(pda);
              return {
                feePercentage: 5,
                minTimeout: 300,
                maxTimeout: 86_400,
                maxTickets: 50,
                oracleBufferTime: 60,
                operator,
              };
            },
          },
        },
      }),
    );

    const id = await sendText("/oracle", { userId: ADMIN + 7 });

    const reply = itemAt(callsTo("sendMessage"), -1);
    expect(reply.payload).toMatchObject({ reply_to_message_id: id, parse_mode: "HTML" });
    expect(reply.payload.text).toBe(
      [
        "🔮 <b>Fees and game limits</b>",
        "",
        "💸 Fee: 5% of each prize pool",
        "⏱️ Game timeout: 5m to 1d",
        "👥 Max players: 50",
        "⏳ Grace period after expiry: 1m",
        "",
        `Oracle: <code>${operator.toBase58()}</code>`,
      ].join("\n"),
    );
    expect(fetched).toHaveLength(1);
  });

  test("a failed oracle fetch is reported as a command error", async () => {
    botModule.__test_setProgram(
      fake<TimbaProgram>({
        programId: (await Keypair.generate()).publicKey,
        account: {
          oracle: {
            fetch: async () => {
              throw new Error("Account does not exist");
            },
          },
        },
      }),
    );

    await sendText("/oracle", { userId: ADMIN + 7 });

    expect(errorSpy).toHaveBeenCalledWith("Error in oracle command:", expect.any(Error));
  });
});
