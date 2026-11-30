import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type Connection, PublicKey } from "#solana";
import { TOKEN_PROGRAM_ID } from "#token";
import { type KnownTokenDefinition, WalletManager } from "../src/utils/wallet";
import { getSupportedTokens, WSOL_MINT } from "../src/utils/token-registry";
import { __test_setVerifiedTokenMints } from "../src/utils/verified-token-registry";
import { fake, itemAt } from "./helpers/fakes";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TELEGRAM_ID = 4242n;

const mintFromSeed = (seed: number) => {
  const bytes = new Uint8Array(32);
  bytes[0] = seed;
  bytes[31] = seed;
  return new PublicKey(bytes).toBase58();
};
const byMint = (left: string, right: string) => left.localeCompare(right);

const parsedAccount = (mint: string, amount: unknown, decimals: unknown) => ({
  account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } },
});

/** A wallet whose SPL token program holds `accounts` and whose Token-2022 program holds none. */
const walletHolding = (accounts: unknown[]) =>
  WalletManager.createForTest(MNEMONIC, {
    connection: fake<Connection>({
      getParsedTokenAccountsByOwner: async (
        _owner: PublicKey,
        filter: { programId: PublicKey },
      ) => ({
        value: filter.programId.equals(TOKEN_PROGRAM_ID) ? accounts : [],
      }),
    }),
  });

const known = (mint: string, ticker: string, decimals = 6): KnownTokenDefinition => ({
  token_mint: mint,
  token_ticker: ticker,
  decimals,
});

let silenced: Array<ReturnType<typeof spyOn>>;
beforeEach(() => {
  __test_setVerifiedTokenMints([]);
  silenced = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const spy of silenced) spy.mockRestore();
});
// Later files in the same run sort tokens by the verified list, so leave the local mints.
afterAll(() => __test_setVerifiedTokenMints(getSupportedTokens().map((token) => token.mint)));

describe("getWalletTokenBalancePage account checks", () => {
  test("drops non-string amounts, decimals above 255 and zero balances", async () => {
    const [numeric, tooPrecise, maxPrecision, zero, funded] = [1, 2, 3, 4, 5].map(mintFromSeed);
    if (!numeric || !tooPrecise || !maxPrecision || !zero || !funded) throw new Error("mints");
    const wallet = walletHolding([
      parsedAccount(numeric, 5, 6),
      parsedAccount(tooPrecise, "7", 256),
      parsedAccount(maxPrecision, "7", 255),
      parsedAccount(zero, "0", 6),
      parsedAccount(funded, "3", 6),
    ]);
    spyOn(wallet, "getFullTokenMetadata").mockResolvedValue({ decimals: 6 });

    const page = await wallet.getWalletTokenBalancePage(TELEGRAM_ID, [], 0, 10);

    expect(page.heldMints).toEqual([maxPrecision, funded].sort(byMint));
  });

  test("skips an account whose parsed data or token amount is missing", async () => {
    const funded = mintFromSeed(9);
    const wallet = walletHolding([
      { account: { data: {} } },
      { account: { data: { parsed: { info: { mint: mintFromSeed(10) } } } } },
      parsedAccount(funded, "3", 6),
    ]);

    const page = await wallet.getWalletTokenBalancePage(
      TELEGRAM_ID,
      [known(funded, "FUND")],
      0,
      10,
    );

    expect(page.heldMints).toEqual([funded]);
  });
});

describe("getWalletTokenBalancePage order", () => {
  const sortFixture = () => {
    const [low, high] = [mintFromSeed(20), mintFromSeed(21)].sort(byMint);
    const verified = mintFromSeed(22);
    if (!low || !high) throw new Error("mints");
    __test_setVerifiedTokenMints([verified]);
    // The ticker order is the reverse of the mint order.
    const tokens = [known(high, "AAA"), known(low, "ZZZ"), known(verified, "MMM")];
    return { low, high, verified, tokens };
  };

  test("lists verified mints first, then sorts by ticker, whatever the account order", async () => {
    const { low, high, verified, tokens } = sortFixture();
    const orders = [
      [low, high, verified],
      [verified, high, low],
      [high, verified, low],
      [low, verified, high],
    ];

    for (const order of orders) {
      const wallet = walletHolding(order.map((mint) => parsedAccount(mint, "1", 6)));
      const page = await wallet.getWalletTokenBalancePage(TELEGRAM_ID, tokens, 0, 10);
      expect(page.heldMints).toEqual([verified, high, low]);
      expect(page.tokenBalances.map((entry) => entry.ticker)).toEqual(["MMM", "AAA", "ZZZ"]);
    }
  });

  test("breaks a ticker tie by mint", async () => {
    const { low, high } = sortFixture();
    for (const order of [
      [low, high],
      [high, low],
    ]) {
      const wallet = walletHolding(order.map((mint) => parsedAccount(mint, "1", 6)));
      const page = await wallet.getWalletTokenBalancePage(
        TELEGRAM_ID,
        [known(low, "SAME"), known(high, "SAME")],
        0,
        10,
      );
      expect(page.heldMints).toEqual([low, high]);
    }
  });

  test("a requested page past the end shows the last page", async () => {
    const mint = mintFromSeed(30);
    const wallet = walletHolding([parsedAccount(mint, "1", 6)]);

    const page = await wallet.getWalletTokenBalancePage(TELEGRAM_ID, [known(mint, "ONE")], 3, 10);

    expect(page.page).toBe(0);
    expect(page.pageCount).toBe(1);
    expect(page.tokenBalances.map((entry) => entry.mint)).toEqual([mint]);
  });
});

describe("getWalletTokenBalancePage metadata", () => {
  test("loads metadata for unnamed mints together and never for WSOL", async () => {
    const [first, second] = [mintFromSeed(40), mintFromSeed(41)].sort(byMint);
    if (!first || !second) throw new Error("mints");
    const wallet = walletHolding([
      parsedAccount(WSOL_MINT, "5", 9),
      parsedAccount(first, "1", 6),
      parsedAccount(second, "1", 6),
    ]);
    const requested: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    spyOn(wallet, "getFullTokenMetadata").mockImplementation(async (mint) => {
      requested.push(mint);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { decimals: 6 };
    });

    const page = await wallet.getWalletTokenBalancePage(TELEGRAM_ID, [], 0, 10);

    expect(requested.sort(byMint)).toEqual([first, second]);
    expect(maxInFlight).toBe(2);
    const tickers = new Map(page.tokenBalances.map((entry) => [entry.mint, entry.ticker]));
    // An unknown mint whose metadata has no symbol keeps the mint as its ticker.
    expect(tickers.get(first)).toBe(first);
    expect(tickers.get(second)).toBe(second);
    expect(tickers.get(WSOL_MINT)).toBe("WSOL");
  });

  test("keeps the mint as the ticker when metadata fails or reports UNKNOWN", async () => {
    const [failing, unknownSymbol, named] = [50, 51, 52].map(mintFromSeed);
    if (!failing || !unknownSymbol || !named) throw new Error("mints");
    const wallet = walletHolding([
      parsedAccount(failing, "1", 6),
      parsedAccount(unknownSymbol, "1", 6),
      parsedAccount(named, "1", 6),
    ]);
    spyOn(wallet, "getFullTokenMetadata").mockImplementation(async (mint) => {
      if (mint === failing) throw new Error("metadata offline");
      return { decimals: 6, symbol: mint === unknownSymbol ? "UNKNOWN" : "NAMED" };
    });

    const page = await wallet.getWalletTokenBalancePage(TELEGRAM_ID, [], 0, 10);

    const tickers = new Map(page.tokenBalances.map((entry) => [entry.mint, entry.ticker]));
    expect(tickers).toEqual(
      new Map([
        [failing, failing],
        [unknownSymbol, unknownSymbol],
        [named, "NAMED"],
      ]),
    );
  });

  test("shows a known WSOL balance as WSOL even when its ticker is SOL", async () => {
    const wallet = walletHolding([parsedAccount(WSOL_MINT, "5", 9)]);

    const page = await wallet.getWalletTokenBalancePage(
      TELEGRAM_ID,
      [known(WSOL_MINT, "SOL", 9)],
      0,
      10,
    );

    expect(itemAt(page.tokenBalances, 0).ticker).toBe("WSOL");
  });
});

describe("getWalletTokenBalancePage numbers", () => {
  test("rounds the decimal balance to at most 12 fraction digits", async () => {
    const mint = mintFromSeed(60);
    const wallet = walletHolding([parsedAccount(mint, "1", 18)]);

    const page = await wallet.getWalletTokenBalancePage(
      TELEGRAM_ID,
      [known(mint, "TINY", 18)],
      0,
      10,
    );

    expect(itemAt(page.tokenBalances, 0)).toMatchObject({ decimalBalance: 0, truncated: false });
  });

  test("keeps the largest safe integer balance without truncation", async () => {
    const mint = mintFromSeed(61);
    const wallet = walletHolding([parsedAccount(mint, String(Number.MAX_SAFE_INTEGER), 0)]);

    const page = await wallet.getWalletTokenBalancePage(
      TELEGRAM_ID,
      [known(mint, "BIG", 0)],
      0,
      10,
    );

    expect(itemAt(page.tokenBalances, 0)).toMatchObject({
      balance: Number.MAX_SAFE_INTEGER,
      truncated: false,
    });
  });
});
