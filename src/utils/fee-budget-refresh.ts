import { applyDynamicFeeBudgets } from "./constants";
import type { FeeBudgetProvider } from "./fee-budget";

export type DynamicFeeBudgetSnapshot = {
  singleTransactionLamports: number;
  gameSafetyBufferLamports: number;
  jitSwapBufferLamports: number;
};

export const refreshDynamicFeeBudgets = async (
  feeBudget: Pick<
    FeeBudgetProvider,
    "getSingleTransactionLamports" | "getGameSafetyBufferLamports" | "getJitSwapFeeBufferLamports"
  >,
): Promise<DynamicFeeBudgetSnapshot> => {
  const [singleTransactionLamports, gameSafetyBufferLamports, jitSwapBufferLamports] =
    await Promise.all([
      feeBudget.getSingleTransactionLamports(),
      feeBudget.getGameSafetyBufferLamports(),
      feeBudget.getJitSwapFeeBufferLamports(),
    ]);

  const snapshot = {
    singleTransactionLamports,
    gameSafetyBufferLamports,
    jitSwapBufferLamports,
  };
  applyDynamicFeeBudgets(snapshot);
  return snapshot;
};
