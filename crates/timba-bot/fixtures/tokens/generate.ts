/**
 * Writes `amounts.json`: how the TypeScript bot reads the amount and the token of a command, for
 * the tests in `src/tokens/amount.rs`.
 *
 * Run from the repository root: bun crates/timba-bot/fixtures/tokens/generate.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env["BOT_DB_DIR"] = mkdtempSync(join(tmpdir(), "timba-tokens-"));
process.env["JUPITER_PRICE_URL"] = "https://prices.example/price/v3";
for (const level of ["log", "warn", "error"] as const) console[level] = () => {};

const { TokenManager, formatParseAmountError } =
  await import("../../../../src/utils/token-manager");
const { __test_resetPriceCache } = await import("../../../../src/utils/prices");
const { __test_clearPriceServiceCache } = await import("../../../../src/utils/price-service");
const { formatAmount } = await import("../../../../src/utils/format-amount");

const TIMBA = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";
const WSOL = "So11111111111111111111111111111111111111112";
/** Mints that only the chain knows: symbol and decimals. */
const CHAIN: Record<string, { symbol?: string; decimals: number }> = {
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": { symbol: "ray", decimals: 6 },
  "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr": { symbol: " Popcat ", decimals: 9 },
  "5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC": { symbol: "PONKE", decimals: 0 },
  "6ogzHhzdrQr9Pgv6hZ2MNze7UrzBMAFyBBWUYp1Fhitx": { symbol: "RETARDIO", decimals: 18 },
  A8C3xuqscfmyLrte3VmTqrAq8kgMASius9AFNANwpump: { decimals: 6 },
  "8x5VqbHA8D7NkD52uNuS5nnt3PwA8pLD34ymskeSo2Wn": { symbol: "UNKNOWN", decimals: 2 },
  DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7: { symbol: "WIDE", decimals: 19 },
};
const [RAY = "", POPCAT = "", PONKE = "", DEEP = "", NAMELESS = "", ODD = "", WIDE = ""] =
  Object.keys(CHAIN);
const LISTED: Record<string, { symbol: string; decimals: number }> = {
  [TIMBA]: { symbol: "TIMBA", decimals: 6 },
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: { symbol: "Bonk", decimals: 5 },
};

const lookUp = (mint: string) => {
  const found = CHAIN[mint] ?? LISTED[mint];
  if (!found) throw new Error("no such mint");
  return found;
};
const wallet = {
  getTokenMetadata: async (mint: string) => ({ decimals: lookUp(mint).decimals }),
  getFullTokenMetadata: async (mint: string) => lookUp(mint),
  formatTokenBalance: (amount: number, decimals: number) => formatAmount(amount, decimals),
};
const manager = TokenManager.getInstance(wallet as never, TIMBA, "TIMBA");

let price: number | null = null;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  // Jupiter verified a token that no command names.
  if (url.pathname === "/tokens/v2/tag") return Response.json([{ id: NAMELESS, symbol: "OTHER" }]);
  const mint = url.searchParams.get("ids") ?? "";
  return Response.json(price === null ? {} : { [mint]: { usdPrice: price } });
}) as typeof fetch;

/** The default tokens of three chats. Chat 0 has none. */
const CHATS = [
  null,
  { mint: RAY, ticker: "RAY" },
  { mint: WSOL, ticker: "WSOL" },
  { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", ticker: "USDC" },
];
CHATS.forEach((token, chat) => {
  if (token) manager.setChatDefaultToken(chat, token.mint, token.ticker, "7");
});

const read = async (context: "game" | "tip", chat: number, args: string[], usd: number | null) => {
  __test_resetPriceCache();
  __test_clearPriceServiceCache();
  price = usd;
  // Each command starts with the same known tokens.
  for (const token of manager.getAllKnownTokens()) manager.removeToken(token.token_mint);
  await manager.addToken(TIMBA, "TIMBA");
  await manager.addToken(PONKE, "PONKE");
  const result = await manager.parseAmount(["/x", ...args], 1, chat, context);
  const asked = { context, chat, args, price: usd };
  if (!result.success) return { ...asked, error: formatParseAmountError(result, "USAGE") };
  const { amount, tokenMint, tokenTicker, decimals, isSol, tokenWasSpecified } = result.data;
  return {
    ...asked,
    units: String(amount),
    mint: tokenMint === "SOL" ? WSOL : tokenMint,
    ticker: tokenTicker,
    decimals,
    native: isSol || result.data.requestedNativeSol === true,
    named: tokenWasSpecified,
    text: result.data.formattedAmount,
    usdPrice: result.data.priceLookup?.price ?? null,
  };
};

const AMOUNTS = [
  ...["10", "0.5", ".5", "5.", "0", "0.0000001", "1e3", "-1", "+1", "abc", "", "1,5", "max", "50%"],
  ...["$", "$$", "$5", "5$", "$5$", "$ 5", "$0", "$0.0000001", "$0.000001", "$99999999999"],
  ...["9007199254", "9007199254740991", "9007199254740992", "99999999999999999999", "٣"],
];
const TOKENS = [
  undefined,
  ...["", "SOL", "sol", "wSol", "timba", "USDC", "ponke", "BONK", "ETH", "popcat", "nope", "<b>"],
  ...[RAY, ` ${POPCAT} `, DEEP, NAMELESS, ODD, WIDE, WSOL, TIMBA],
  ...["USD", "usd", "$", "us$", "3", "3.5", "3x", "@bob", "11111111111111111111111111111112"],
  ...["1234567890.12345678", "1234567890.123456789"],
];

// A generator with a seed, so that the fixture stays the same.
let seed = 20261222;
const random = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 2 ** 32;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

const rows = [];
for (const context of ["game", "tip"] as const) {
  for (const amount of AMOUNTS) {
    rows.push(await read(context, 0, [amount], 0.02));
    rows.push(await read(context, 0, [amount, "USD"], 0.02));
    rows.push(await read(context, 0, [amount, "SOL"], 57.956892179958615));
  }
  for (const token of TOKENS) {
    const args = (amount: string) => (token === undefined ? [amount] : [amount, token]);
    rows.push(await read(context, 0, args("10"), 0.02));
    rows.push(await read(context, 1, args("$1.25"), 1.5));
    rows.push(await read(context, 2, args("2"), null));
    rows.push(await read(context, 3, args("3$"), null));
  }
  rows.push(await read(context, 0, [], null));
}
for (let index = 0; index < 1500; index++) {
  const digits = (count: number) => String(Math.floor(random() * 10 ** count));
  const dollars = `$${digits(1 + Math.floor(random() * 6))}.${digits(1 + Math.floor(random() * 6))}`;
  const usd = random() * 10 ** Math.floor(random() * 20 - 14);
  const token = pick(["TIMBA", "SOL", "PONKE", "USDC", RAY, POPCAT, DEEP]);
  rows.push(await read("tip", 0, [dollars, token], usd));
}

const amounts = rows.map((row) => `    ${JSON.stringify(row)}`).join(",\n");
await Bun.write(
  join(import.meta.dir, "amounts.json"),
  `{\n  "amounts": [\n${amounts}\n  ],\n  "chain": ${JSON.stringify(CHAIN)},\n  "chats": ${JSON.stringify(CHATS)}\n}\n`,
);
