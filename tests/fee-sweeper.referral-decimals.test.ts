import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Keypair, type PublicKey } from "#solana";
import { __test_runReferralSweep } from "../src/services/fee-sweeper";

const referral = "11111111111111111111111111111111";
type SweepInputs = Parameters<typeof __test_runReferralSweep>;

let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
});
const logged = (text: string) =>
  logSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes(text));

const setup = async (decimalsOrAccount: number | { value: unknown }, amount: bigint) => {
  const payer = await Keypair.generate();
  const mint = (await Keypair.generate()).publicKey;
  const accountKey = (await Keypair.generate()).publicKey;
  const requestedMints: string[] = [];
  const connection = {
    getParsedAccountInfo: async (requestedMint: PublicKey) => {
      requestedMints.push(requestedMint.toBase58());
      return typeof decimalsOrAccount === "number"
        ? {
            value: {
              data: { program: "spl-token", parsed: { info: { decimals: decimalsOrAccount } } },
            },
          }
        : decimalsOrAccount;
    },
  };
  const claimCalls: unknown[] = [];
  const provider = {
    getReferralTokenAccountsV2: async () => ({
      tokenAccounts: [{ pubkey: accountKey, account: { mint, amount } }],
      token2022Accounts: [],
    }),
    claimAllV2: async (args: unknown) => {
      claimCalls.push(args);
      return [];
    },
  };
  const price: NonNullable<SweepInputs[3]> = async () => ({
    price: 1,
    identifier: "x",
    resolvedAt: Date.now(),
  });
  const sweep = (priceResolver = price, referralProvider = provider) =>
    __test_runReferralSweep(
      connection as unknown as SweepInputs[0],
      payer,
      referral,
      priceResolver,
      () => referralProvider as unknown as ReturnType<NonNullable<SweepInputs[4]>>,
    );
  return { mint, accountKey, provider, claimCalls, requestedMints, sweep };
};

describe("referral sweep uses on-chain mint decimals", () => {
  test("values the balance with the parsed decimals and proceeds to claim", async () => {
    // 10 tokens at 6 decimals * $1 = $10, above the $5 threshold. With the 9-decimal
    // fallback the same raw amount would be worth $0.01 and be skipped.
    const s = await setup(6, 10_000_000n);

    const claimed = await s.sweep();

    expect(claimed).toBe(0);
    expect(s.claimCalls).toHaveLength(1);
    expect(logged("Collecting Jupiter referral fees (~$10.00)")).toBe(true);
  });

  test("skips the claim when the parsed decimals make the balance tiny", async () => {
    // 10_000_000 raw at 9 decimals is 0.01 tokens, below the $5 threshold.
    const s = await setup(9, 10_000_000n);

    const claimed = await s.sweep();

    expect(claimed).toBe(0);
    expect(s.claimCalls).toHaveLength(0);
    expect(logged("Skipping referral claim: total value ≈ $0.01")).toBe(true);
  });

  test("distinguishes a valid zero-decimal mint from the nine-decimal fallback", async () => {
    const s = await setup(0, 5n);
    await s.sweep();
    expect(s.claimCalls).toHaveLength(1);
    expect(logged("Collecting Jupiter referral fees (~$5.00)")).toBe(true);
  });

  test.each([
    ["no account", { value: null }],
    ["no parsed value", { value: { data: { parsed: null } } }],
    ["no parsed info", { value: { data: { parsed: {} } } }],
    ["no precision", { value: { data: { parsed: { info: {} } } } }],
    ["negative precision", -1],
    ["fractional precision", 0.5],
    ["a numeric string", { value: { data: { parsed: { info: { decimals: "0" } } } } }],
  ] as const)("uses nine decimals for %s", async (_case, account) => {
    const s = await setup(account, 10_000_000n);
    await s.sweep();
    expect(s.claimCalls).toEqual([]);
    expect(logged("Skipping referral claim: total value ≈ $0.01")).toBe(true);
  });

  test.each([
    ["no quote", null],
    ["a zero quote", 0],
  ] as const)("skips %s without reading that mint's decimals", async (_label, otherPrice) => {
    const s = await setup(0, 5n);
    const otherMint = (await Keypair.generate()).publicKey;
    const otherAccount = (await Keypair.generate()).publicKey;
    const provider = {
      ...s.provider,
      getReferralTokenAccountsV2: async () => ({
        tokenAccounts: [
          { pubkey: otherAccount, account: { mint: otherMint, amount: 10n } },
          { pubkey: s.accountKey, account: { mint: s.mint, amount: 5n } },
        ],
        token2022Accounts: [],
      }),
    };
    await s.sweep(async ({ tokenMint }) => {
      if (tokenMint === s.mint.toBase58()) {
        return { price: 1, identifier: tokenMint, resolvedAt: Date.now() };
      }
      return otherPrice === null
        ? null
        : { price: otherPrice, identifier: "other", resolvedAt: Date.now() };
    }, provider);
    expect(s.requestedMints).toEqual([s.mint.toBase58()]);
    expect(s.claimCalls).toHaveLength(1);
  });

  test("ignores a negative quote without reducing another mint below the claim threshold", async () => {
    const s = await setup(0, 5n);
    const invalidMint = (await Keypair.generate()).publicKey;
    const invalidAccount = (await Keypair.generate()).publicKey;
    const provider = {
      ...s.provider,
      getReferralTokenAccountsV2: async () => ({
        tokenAccounts: [
          { pubkey: s.accountKey, account: { mint: s.mint, amount: 5n } },
          { pubkey: invalidAccount, account: { mint: invalidMint, amount: 10n } },
        ],
        token2022Accounts: [],
      }),
    };
    await s.sweep(
      async ({ tokenMint }) => ({
        price: tokenMint === s.mint.toBase58() ? 1 : -1,
        identifier: tokenMint ?? "missing",
        resolvedAt: Date.now(),
      }),
      provider,
    );
    expect(s.claimCalls).toHaveLength(1);
    expect(s.requestedMints).toEqual([s.mint.toBase58()]);
    expect(logged("Collecting Jupiter referral fees (~$5.00)")).toBe(true);
  });
});
