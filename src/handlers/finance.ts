import { InlineKeyboard, type Context } from "grammy";
import {
  buildFinanceReport,
  resolveFinanceWindow,
  type FinancePeriod,
  type FinanceReport,
  type FinanceReportDependencies,
} from "../services/finance-report";
import type { FinanceLedgerService } from "../services/finance-ledger";
import { escapeHtml } from "../utils/format-amount";
import type { TransactionHistory } from "../utils/transaction-history";

type FinanceHandlerDependencies = {
  financeLedger: Pick<FinanceLedgerService, "getSnapshot">;
  transactionHistory: Pick<TransactionHistory, "getFinanceEvents" | "getReferralFees">;
  resolveTokenMetadata: FinanceReportDependencies["resolveTokenMetadata"];
  resolveTokenPriceUsd: FinanceReportDependencies["resolveTokenPriceUsd"];
  resolveContractCapital?: () => Promise<{ lamports: bigint; estimated?: boolean }>;
  adminIds?: Set<string>;
  monthlyExpenses?: FinanceReportDependencies["monthlyExpenses"];
  now?: () => number;
  trackBackgroundTask?: (task: Promise<void>) => void;
};

type FinanceLoadingMessage = {
  chat: { id: number };
  message_id: number;
};

export const FINANCE_ADMIN_TELEGRAM_IDS = new Set(["5162530"]);
export const FINANCE_MONTHLY_EXPENSES = [
  { category: "hosting", description: "DigitalOcean VPS", amountUsd: 7 },
  // timba.cc renews for $8/year; current expiration date is 2027-05-04.
  { category: "domain", description: "timba.cc domain", amountUsd: 8 / 12 },
] as const;
// Used only when a live account lookup fails.
export const FINANCE_CONTRACT_RENT_LAMPORTS = 2_437_788_720n;

const formatUsd = (amount: number): string => {
  const sign = amount < 0 ? "−" : "";
  return `${sign}$${Math.abs(amount).toFixed(2)}`;
};

const formatTokenAmount = (rawAmount: bigint, decimals: number): string => {
  const value = Number(rawAmount) / 10 ** decimals;
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
};

export function formatFinanceReport(report: FinanceReport): string {
  const tokenLines = (label: string, totals: FinanceReport["gameRevenue"]) =>
    totals.length === 0
      ? []
      : [
          "",
          `<b>${label}</b>`,
          ...totals.map(
            (total) =>
              `${formatTokenAmount(total.rawAmount, total.decimals)} ${escapeHtml(total.ticker)}` +
              `${total.usdValue === null ? " (unpriced)" : ` ≈ ${formatUsd(total.usdValue)}`}`,
          ),
        ];

  const expenseLines = report.monthlyExpenses.map(
    (expense) =>
      `${escapeHtml(expense.description)}: ${formatUsd(expense.amountUsd * report.expenseFactor)}`,
  );

  const estimatedSponsor = report.hasEstimatedSponsorExpenses ? " <i>estimated</i>" : "";

  return [
    `📊 <b>Timba Finance: ${escapeHtml(report.label)}</b>`,
    "",
    `<b>Revenue</b>`,
    `Game fees earned: ${formatUsd(report.gameRevenueUsd)}`,
    `Swap fees earned: ${formatUsd(report.swapRevenueUsd)}`,
    `<b>Total: ${formatUsd(report.grossRevenueUsd)}</b>`,
    "",
    `<b>Expenses</b>`,
    `Game completion transactions: ${formatUsd(report.completionNetworkExpensesUsd)}`,
    `Sponsored swap transactions: ${formatUsd(report.sponsorNetworkExpensesUsd)}${estimatedSponsor}`,
    `Fee collection transactions: ${formatUsd(report.collectionNetworkExpensesUsd)}`,
    ...expenseLines,
    `<b>Total: ${formatUsd(report.totalExpensesUsd)}</b>`,
    "",
    `<b>Result: ${formatUsd(report.netProfitUsd)}</b>`,
    "",
    `<b>Activity</b>`,
    `${report.completedGames} completed games`,
    `${report.feeGeneratingSwaps} fee-generating swaps`,
    "",
    `<b>Fee status</b>`,
    ...tokenLines("Game fees claimable", report.gameClaimable),
    ...tokenLines("Swap fees claimable", report.swapClaimable),
    ...tokenLines("Game fees claimed in this period", report.gameClaimed),
    ...tokenLines("Swap fees claimed in this period", report.swapClaimed),
    "",
    `<b>Capital (not profit)</b>`,
    `Contract deposits: ${formatTokenAmount(report.contractRentLamports, 9)} SOL${
      report.contractRentUsd === null ? "" : ` ≈ ${formatUsd(report.contractRentUsd)}`
    }${report.contractRentEstimated ? " <i>estimated</i>" : ""}`,
    ...tokenLines("Game revenue by token", report.gameRevenue),
    ...tokenLines("Swap revenue by token", report.swapRevenue),
    "",
    `<i>Data coverage: ${
      report.coverage === "complete"
        ? "complete on-chain history"
        : report.backfill.totalSources === 0
          ? "partial; historical backfill has not started"
          : `partial; backfill ${report.backfill.completedSources}/${report.backfill.totalSources} sources, ${report.backfill.processedTransactions} transactions indexed${report.backfill.lastError ? "; retrying after an RPC error" : ""}`
    }.</i>`,
    ...(report.hasUnpricedTokens ? ["<i>Unpriced tokens are excluded from USD totals.</i>"] : []),
    `<i>Token values use current market prices.</i>`,
  ].join("\n");
}

const keyboard = () =>
  new InlineKeyboard()
    .text("7 days", "finance:7d")
    .text("30 days", "finance:30d")
    .text("90 days", "finance:90d");

export function createFinanceHandlers(dependencies: FinanceHandlerDependencies) {
  const adminIds = dependencies.adminIds ?? FINANCE_ADMIN_TELEGRAM_IDS;
  const monthlyExpenses = dependencies.monthlyExpenses ?? [...FINANCE_MONTHLY_EXPENSES];
  const activeReports = new Set<string>();

  const loadContractCapital = async () => {
    if (!dependencies.resolveContractCapital) {
      return { lamports: FINANCE_CONTRACT_RENT_LAMPORTS, estimated: true };
    }
    try {
      return await dependencies.resolveContractCapital();
    } catch (error) {
      console.warn("Unable to load live contract capital; using fallback:", error);
      return { lamports: FINANCE_CONTRACT_RENT_LAMPORTS, estimated: true };
    }
  };

  const isAuthorized = (ctx: Context): boolean =>
    ctx.chat?.type === "private" && ctx.from?.id !== undefined && adminIds.has(String(ctx.from.id));

  const buildReportText = async (period: FinancePeriod): Promise<string> => {
    const now = dependencies.now?.() ?? Date.now();
    const window = resolveFinanceWindow(period, now);
    const [snapshot, contractCapital] = await Promise.all([
      dependencies.financeLedger.getSnapshot(),
      loadContractCapital(),
    ]);
    const report = await buildFinanceReport(period, {
      now,
      financeEvents: dependencies.transactionHistory.getFinanceEvents(
        window.startTimeMs,
        window.endTimeMs,
      ),
      sponsorRecords: dependencies.transactionHistory.getReferralFees(
        window.startTimeMs,
        window.endTimeMs,
      ),
      gameClaimable: snapshot.gameClaimable,
      swapClaimable: snapshot.swapClaimable,
      coverage: snapshot.coverage,
      backfill: snapshot.backfill,
      monthlyExpenses,
      contractRentLamports: contractCapital.lamports,
      contractRentEstimated: contractCapital.estimated,
      resolveTokenMetadata: dependencies.resolveTokenMetadata,
      resolveTokenPriceUsd: dependencies.resolveTokenPriceUsd,
    });
    return formatFinanceReport(report);
  };

  const reportOptions = () => ({ parse_mode: "HTML" as const, reply_markup: keyboard() });

  /** The /finance command: the 30-day report replaces the loading message. */
  const showInLoadingMessage = async (
    ctx: Context,
    loadingMessage: FinanceLoadingMessage,
  ): Promise<void> => {
    const text = await buildReportText("30d");
    await ctx.api.editMessageText(
      loadingMessage.chat.id,
      loadingMessage.message_id,
      text,
      reportOptions(),
    );
  };

  /** A period button: the report replaces the card that has the button. */
  const showInCard = async (ctx: Context, period: FinancePeriod): Promise<void> => {
    const text = await buildReportText(period);
    try {
      await ctx.editMessageText(text, reportOptions());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/message is not modified/i.test(message)) throw error;
    }
  };

  const runInBackground = (
    ctx: Context,
    key: string,
    task: Promise<void>,
    loadingMessage?: FinanceLoadingMessage,
  ) => {
    activeReports.add(key);
    const guardedTask = task
      .catch(async (error) => {
        console.error("Unable to build finance report:", error);
        const text = "❌ Unable to build the finance report right now. Please try again later.";
        try {
          if (loadingMessage) {
            await ctx.api.editMessageText(loadingMessage.chat.id, loadingMessage.message_id, text);
          } else {
            await ctx.reply(text);
          }
        } catch (replyError) {
          console.error("Unable to report finance background failure:", replyError);
        }
      })
      .finally(() => activeReports.delete(key));

    dependencies.trackBackgroundTask?.(guardedTask);
  };

  const handleCommand = async (ctx: Context): Promise<void> => {
    if (!isAuthorized(ctx)) return;

    const key = String(ctx.from!.id);
    if (activeReports.has(key)) {
      await ctx.reply("⏳ Your finance report is already being built.");
      return;
    }

    const loadingMessage = await ctx.reply(
      "⏳ Building the finance report. You can continue using the bot.",
    );
    runInBackground(ctx, key, showInLoadingMessage(ctx, loadingMessage), loadingMessage);
  };

  const handleCallback = async (ctx: Context, period: FinancePeriod): Promise<void> => {
    if (!isAuthorized(ctx)) {
      await ctx.answerCallbackQuery();
      return;
    }

    const key = String(ctx.from!.id);
    if (activeReports.has(key)) {
      await ctx.answerCallbackQuery("Your finance report is already being built.");
      return;
    }

    await ctx.answerCallbackQuery("Refreshing finance report…");
    runInBackground(ctx, key, showInCard(ctx, period));
  };

  return {
    handleCommand,
    handleCallback,
    isAuthorized,
  };
}
