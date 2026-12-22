/**
 * Writes `finance.json`: the income of the bot, with the report that the TypeScript bot makes of
 * it, for `src/handlers/services/finance/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/finance/generate.ts
 */
import { join } from "node:path";
import { FINANCE_MONTHLY_EXPENSES, formatFinanceReport } from "../../../../src/handlers/finance";
import type { FinanceBalance } from "../../../../src/services/finance-ledger";
import { buildFinanceReport, type FinancePeriod } from "../../../../src/services/finance-report";
import type { FinanceEventRecord } from "../../../../src/utils/transaction-history";

const NOW = 1_800_000_000_000;
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TIMBA = "TimbaMBiQDFvK4oqNUHSoc4dPp9QmtFh3xKfr9CbFgz";
const ODD = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const tokens: Record<string, { ticker: string; decimals: number; usd: number | null }> = {
  [SOL]: { ticker: "SOL", decimals: 9, usd: 150.25 },
  [USDC]: { ticker: "USDC", decimals: 6, usd: 1 },
  [TIMBA]: { ticker: "TIM<BA>", decimals: 6, usd: 0.0021 },
  [ODD]: { ticker: "ODD", decimals: 0, usd: null },
};

let count = 0;
const event = (
  category: FinanceEventRecord["category"],
  kind: FinanceEventRecord["kind"],
  mint: string,
  amountRaw: string,
  fields: Partial<FinanceEventRecord> = {},
): FinanceEventRecord => ({
  eventId: `event-${(count += 1)}`,
  source: category === "game_fee" ? "program" : "jupiter",
  category,
  kind,
  signature: `signature-${count}`,
  account: null,
  mint,
  amountRaw,
  networkFeeLamports: null,
  timestamp: NOW - 1_000,
  slot: 1,
  ...fields,
});

type Case = {
  period?: FinancePeriod;
  events?: FinanceEventRecord[];
  sponsors?: Array<[string | null, string | null, number | null]>;
  games?: FinanceBalance[];
  swaps?: FinanceBalance[];
  sources?: [completed: number, total: number, transactions: number, error: string | null];
  deposits?: [lamports: string, estimated: boolean];
  solUsd?: number | null;
};

const all = [
  event("game_fee", "earned", USDC, "400000", { networkFeeLamports: "5000" }),
  event("game_fee", "earned", SOL, "123456789", { networkFeeLamports: "1000000" }),
  event("game_fee", "earned", USDC, "1234567890123"),
  event("game_fee", "earned", TIMBA, "0"),
  event("swap_fee", "earned", TIMBA, "987654321000", { signature: "swap" }),
  event("swap_fee", "earned", ODD, "7", { signature: "swap" }),
  event("swap_fee", "earned", SOL, "18446744073709551615"),
  event("game_fee", "claimed", USDC, "500000", { signature: "claim", networkFeeLamports: "9000" }),
  event("swap_fee", "claimed", SOL, "2000000", { signature: "claim", networkFeeLamports: "9000" }),
  event("swap_fee", "claimed", ODD, "3", { networkFeeLamports: "12000000" }),
];

const cases: Case[] = [
  {},
  { period: "7d", sources: [0, 0, 0, null] },
  { period: "90d", sources: [1, 3, 40, null], deposits: ["2437788720", true] },
  { sources: [2, 3, 40, "timeout"], solUsd: null },
  { events: all, sources: [3, 3, 120, null] },
  { events: all, period: "90d", solUsd: null },
  {
    period: "7d",
    events: all.slice(0, 1),
    sponsors: [
      ["3000000", "1000000", 0],
      ["500000", null, null],
      [null, null, null],
    ],
  },
  { sponsors: [["1000000", "3000000", 1]] },
  {
    games: [
      { mint: USDC, amountRaw: 400_000n },
      { mint: TIMBA, amountRaw: 5_000_000_000n },
      { mint: USDC, amountRaw: 1n },
    ],
    swaps: [
      { mint: SOL, amountRaw: 1_000n },
      { mint: ODD, amountRaw: 9n },
    ],
  },
];

const reports = await Promise.all(
  cases.map(async (one) => {
    const period = one.period ?? "30d";
    const [completedSources, totalSources, processedTransactions, lastError] = one.sources ?? [
      2,
      2,
      20,
      null,
    ];
    const [lamports, estimated] = one.deposits ?? ["3012514000", false];
    const solUsd = one.solUsd === undefined ? tokens[SOL]!.usd : one.solUsd;
    const price = (mint: string) => (mint === SOL ? solUsd : (tokens[mint]?.usd ?? null));
    const report = await buildFinanceReport(period, {
      now: NOW,
      financeEvents: one.events ?? [],
      sponsorRecords: (one.sponsors ?? []).map(([cost, reimbursement, isEstimated]) => ({
        feeMint: SOL,
        inputMint: SOL,
        outputMint: USDC,
        amountIn: "1",
        amountOut: "1",
        feeAmount: "1",
        feeBps: 50,
        sponsorCostLamports: cost,
        sponsorReimbursementLamports: reimbursement,
        sponsorCostEstimated: isEstimated,
      })),
      gameClaimable: one.games ?? [],
      swapClaimable: one.swaps ?? [],
      coverage: totalSources > 0 && completedSources === totalSources ? "complete" : "partial",
      backfill: { completedSources, totalSources, processedTransactions, lastError },
      monthlyExpenses: [...FINANCE_MONTHLY_EXPENSES],
      contractRentLamports: BigInt(lamports),
      contractRentEstimated: estimated,
      resolveTokenMetadata: async (mint) => tokens[mint] ?? null,
      resolveTokenPriceUsd: async (mint) => price(mint),
    });
    const balances = (list: FinanceBalance[] = []) =>
      list.map(({ mint, amountRaw }) => [mint, String(amountRaw)]);
    return {
      days: Number.parseInt(period, 10),
      events: one.events ?? [],
      sponsors: one.sponsors ?? [],
      games: balances(one.games),
      swaps: balances(one.swaps),
      sources: [completedSources, totalSources, processedTransactions, lastError],
      deposits: [lamports, estimated],
      tokens: Object.entries(tokens).map(([mint, token]) => ({ mint, ...token, usd: price(mint) })),
      solUsd,
      text: formatFinanceReport(report),
    };
  }),
);

await Bun.write(join(import.meta.dir, "finance.json"), `${JSON.stringify({ reports }, null, 2)}\n`);
