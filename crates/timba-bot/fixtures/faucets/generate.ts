/**
 * Writes `messages.json`: faucets and the messages that the TypeScript bot shows for them, for
 * `src/handlers/services/faucets/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/faucets/generate.ts
 */
import { join } from "node:path";
import { buildFaucetKeyboard, buildFaucetMessage } from "../../../../src/handlers/faucet";
import type { FaucetProgress, FaucetRecord } from "../../../../src/utils/faucet-database";

/** The names of the collectors, whose IDs start at 700, one after another. */
const names = [null, "@ana", "Beto & <b>Co</b>", "ñandú 🦤"];
const collectors = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    telegramId: String(700 + index),
    displayName: names[index % names.length]!,
  }));

/** [status, amount, claims, paid, decimals, ticker, display amount] */
const faucets: Array<[FaucetRecord["status"], number, number, number, number, string, string]> = [
  ["active", 3_000_000, 3, 0, 6, "USDC", "3 USDC"],
  ["active", 1_234_567_890, 100, 7, 6, "TIMBA", "$1.5 worth of TIMBA"],
  ["active", 1, 4, 1, 9, "SOL", "0.000000001 SOL"],
  ["active", 90_071_992_547_409, 100, 50, 0, "<A&B>", "90071992547409 <A&B>"],
  ["completed", 20_000_000, 2, 2, 9, "SOL", "0.02 SOL"],
  ["cancelled", 5_000, 21, 21, 3, "BIG", "5 BIG"],
  ["expired", 999_999, 32, 1, 6, "USDC", "0.999999 USDC"],
  ["empty", 1_000_000_000, 5, 2, 6, "USDC", "1000 USDC"],
];
// The bar has 4 to 16 cells and rounds.
for (const claims of [1, 2, 3, 5, 16, 17, 31, 32, 64, 96, 100]) {
  for (const paid of [0, 1, 3, Math.floor(claims / 2), claims - 1, claims]) {
    if (paid <= claims) faucets.push(["active", 1_500_000, claims, paid, 6, "AAA", "1.5 AAA"]);
  }
}

const rows = faucets.map(([status, amount, claims, paid, decimals, ticker, display], index) => {
  const progress: FaucetProgress = {
    faucet: {
      id: index + 1,
      token_ticker: ticker,
      decimals,
      amount_per_claim: String(amount),
      max_claims: claims,
      display_amount: display,
      status,
    } as FaucetRecord,
    paidClaims: paid,
    processingClaims: 0,
    collectors: collectors(paid),
  };
  return {
    status,
    amount,
    claims,
    decimals,
    ticker,
    display,
    paid,
    text: buildFaucetMessage(progress),
    keyboard: buildFaucetKeyboard(progress.faucet).inline_keyboard.filter((row) => row.length > 0),
  };
});
await Bun.write(join(import.meta.dir, "messages.json"), `${JSON.stringify({ names, rows })}\n`);
