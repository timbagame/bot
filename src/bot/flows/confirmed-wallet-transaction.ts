/** A confirmed wallet operation cannot be turned into a transaction error by delivery. */
export async function deliverConfirmedWalletTransaction(
  signature: string,
  refreshWallet: () => void | Promise<void>,
  deliver: () => Promise<void>,
): Promise<boolean> {
  try {
    await refreshWallet();
  } catch (error) {
    console.error("Could not refresh wallet after confirmed transaction:", signature, error);
  }

  try {
    await deliver();
    return true;
  } catch (error) {
    console.error("Could not deliver confirmed transaction result:", signature, error);
    return false;
  }
}

export const confirmedWalletTransactionAlert = (signature: string): string =>
  `Transaction confirmed. Do not retry.\nSignature: ${signature}`;
