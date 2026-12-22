/**
 * Writes `deposits.json`: Lightning markets, deposits and invoices, with what the TypeScript bot
 * makes of them, for `src/handlers/services/deposits/tests.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/deposits/generate.ts
 */
import { join } from "node:path";
import type { InlineKeyboard } from "grammy";
import {
  depositAmountMessage,
  depositMessage,
  depositMethodsMessage,
} from "../../../../src/handlers/lightning";
import {
  invoiceMatchesSats,
  type FixedFloatOrder,
} from "../../../../src/services/lightning/fixedfloat";
import type { Deposit } from "../../../../src/services/lightning/store";
import { usdToSats } from "../../../../src/services/lightning/usd";

const page = ({ text, keyboard }: { text: string; keyboard: InlineKeyboard }) => ({
  text,
  keyboard: keyboard.inline_keyboard.filter((row) => row.length > 0),
});

const attempt = (work: () => string) => {
  try {
    return { sats: work() };
  } catch (error) {
    return { problem: (error as Error).message };
  }
};

/** [price of the sample in USD, sample in sats, minimum in sats, maximum in sats] */
const prices: Array<[string, number, number, number]> = [
  ["100.00", 100_000, 5_000, 10_000_000],
  ["64.1234", 100_000, 7_800, 1_560_000],
  ["99.99999999", 100_000, 9_001, 26_000],
  ["118.5", 100_000, 42_195, 84_388],
  ["31.07", 50_000, 161_000, 40_000_000],
  ["100", 100_000, 105_000, 90_000_000],
  ["250.5", 100_000, 1, 2_000_000_000],
];
const typed = [
  ..."20|$20|20.50| 20.5 |0|0.00|-5|abc||$|1,000|20.123|1e2|.|$$5|5|5.01|7.8|9|10|25|50|99.99".split(
    "|",
  ),
  ..."100|500|1000|10000|10000.01|123456789|99999999999999999999999".split("|"),
];
const markets = prices.map(([usd, sample, minSats, maxSats]) => {
  const market = { btcUsd: Number(usd) / (sample / 1e8), minSats, maxSats };
  return {
    usd,
    sample,
    minSats,
    maxSats,
    page: page(depositAmountMessage(market)),
    refused: page(depositAmountMessage(market, "Pick <another> amount & try again.")),
    typed: typed.map((text) => ({ text, ...attempt(() => usdToSats(text, market)) })),
  };
});

const side = (fields: Partial<FixedFloatOrder["from"]>) => ({
  code: "BTCLN",
  amount: "0.00020000",
  address: "lnbc200u1invoice<&>",
  ...fields,
});
const order = (
  status: FixedFloatOrder["status"],
  expiration: number,
  from: Partial<FixedFloatOrder["from"]> = {},
  to: Partial<FixedFloatOrder["to"]> = {},
): FixedFloatOrder => ({
  id: "ABC123",
  type: "float",
  status,
  time: { expiration },
  from: side(from),
  to: side({ code: "SOL", amount: "0.13200000", address: "wallet", ...to }),
});
/** 2096-10-02T07:06:40Z, and long ago. */
const [open, over] = [4_000_000_000, 1_000_000_000];
const usd = { payUsd: "20.00", receiveUsd: "19.804" };
const deposits: Array<[Deposit["state"], FixedFloatOrder | null, Partial<Deposit>]> = [
  ["quoted", null, usd],
  ["quoted", null, {}],
  ["quoted", null, { sats: "1234567", payUsd: "1234.5", receiveUsd: "1222.155" }],
  ["creating", null, usd],
  ["unknown", null, usd],
  ["unknown", order("NEW", open), usd],
  ["failed", null, usd],
  ["expired", null, usd],
  ["expired", order("EXPIRED", over), usd],
  ["emergency", order("EMERGENCY", over), usd],
  ["active", order("NEW", open), usd],
  ["active", order("NEW", open, { usd: "20.10" }, { usd: "19.9" }), usd],
  ["active", order("NEW", open), {}],
  ["active", order("NEW", over), usd],
  ["active", null, usd],
];
for (const status of ["PENDING", "EXCHANGE", "WITHDRAW"] as const) {
  deposits.push(["active", order(status, open), usd]);
}
for (const to of [
  {},
  { tx: { id: null, amount: null } },
  { tx: { id: "5signature", amount: "0.13100001" } },
  { usd: "19.9", tx: { id: "5signature", amount: "0.13100001" } },
  { amount: "0", tx: { id: "5signature", amount: "0.131" } },
]) {
  deposits.push(["settling", order("DONE", over, {}, to), usd]);
  deposits.push(["completed", order("DONE", over, {}, to), usd]);
}
deposits.push(["completed", order("DONE", over), {}]);
const cards = deposits.map(([state, order, fields]) => {
  const deposit = {
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    owner: "7",
    destination: "wallet",
    sats: "20000",
    quotedSol: "0.13215000",
    payUsd: null,
    receiveUsd: null,
    ...fields,
    state,
    order,
  } as Deposit;
  return { deposit, page: page(depositMessage(deposit)) };
});

const invoices = [
  ["lnbc200u1pj9", "20000"],
  ["LNBC200U1PJ9", "20000"],
  ["lnbc200u1pj9", "20001"],
  ["lnbc200000n1pj9", "20000"],
  ["lnbc200000000p1pj9", "20000"],
  ["lnbc10p1pj9", "1"],
  ["lnbc10000p1pj9", "1"],
  ["lnbc2m1pj9", "200000"],
  ["lnbc21pj9", "200000000"],
  ["lnbc111pj9", "1100000000"],
  ["lnbc11pj9", "100000000"],
  ["lnbc1pj9", "100000000"],
  ["lnbc0200u1pj9", "20000"],
  ["lnbc0u1pj9", "0"],
  ["lnbcu1pj9", "20000"],
  ["lnbc200x1pj9", "20000"],
  ["lnbc200u2pj9", "20000"],
  ["lnbc200uu1pj9", "20000"],
  ["lnbc200", "20000"],
  ["lntb200u1pj9", "20000"],
  ["xlnbc200u1pj9", "20000"],
  ["lnbc200u1pj9 ", "20000"],
  ["lnbc200u1<b>", "20000"],
  ["", "20000"],
  [`lnbc200u1${"q".repeat(2991)}`, "20000"],
  [`lnbc200u1${"q".repeat(2992)}`, "20000"],
  [`lnbc${"9".repeat(40)}u1pj9`, "20000"],
].map(([invoice, sats]) => ({ invoice, sats, matches: invoiceMatchesSats(invoice!, sats!) }));

const methods = [true, false].map((lightning) => page(depositMethodsMessage(lightning)));
await Bun.write(
  join(import.meta.dir, "deposits.json"),
  `${JSON.stringify({ markets, cards, invoices, methods }, null, 1)}\n`,
);
