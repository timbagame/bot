import type { Connection } from "#solana";

export async function getConfirmedTransactionFeeLamports(
  connection: Pick<Connection, "getTransaction">,
  signature: string | undefined,
): Promise<number | null> {
  if (!signature || typeof connection.getTransaction !== "function") return null;

  try {
    const transaction = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const fee: unknown = transaction?.meta?.fee;
    // The Kit-backed client returns bigint. Older connections returned number.
    if (typeof fee !== "bigint" && typeof fee !== "number") return null;
    const lamports = Number(fee);
    return Number.isSafeInteger(lamports) && lamports >= 0 ? lamports : null;
  } catch (error) {
    console.warn(`Unable to read network fee for ${signature}:`, error);
    return null;
  }
}
