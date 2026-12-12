import { describe, expect, test } from "bun:test";
import {
  AddressLookupTableAccount,
  Keypair,
  PublicKey,
  SystemProgram,
  type Connection,
  type VersionedTransaction,
} from "#solana";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AccountLayout,
  AccountState,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "#token";
import { REFERRAL_PROGRAM_ID, ReferralProvider } from "../src/utils/referral-client";
import { fake } from "./helpers/fakes";

const REFERRAL_ACCOUNT_DISCRIMINATOR = Buffer.from([237, 162, 80, 78, 196, 233, 91, 2]);
const PROJECT_DISCRIMINATOR = Buffer.from([205, 168, 189, 202, 181, 247, 142, 19]);
const REFERRAL_LOOKUP_TABLE = "GBzQG2iFrPwXjGtCnwNt9S5eHd8xAR8jUMt3QDJpnjud";

const newKey = async (): Promise<PublicKey> => (await Keypair.generate()).publicKey;

/** An address with no private key, like the program-owned accounts that Jupiter referral uses. */
const newOffCurveKey = async (): Promise<PublicKey> => {
  const [address] = await PublicKey.findProgramAddress(
    [(await newKey()).toBuffer()],
    REFERRAL_PROGRAM_ID,
  );
  expect(PublicKey.isOnCurve(address.toBytes())).toBe(false);
  return address;
};

const accountInfo = (owner: PublicKey, data: Uint8Array) => ({
  data,
  executable: false,
  lamports: 1n,
  owner,
  rentEpoch: 0n,
});

const twoKeyAccount = (discriminator: Buffer, first: PublicKey, second: PublicKey): Buffer => {
  const data = Buffer.alloc(72);
  discriminator.copy(data);
  first.toBuffer().copy(data, 8);
  second.toBuffer().copy(data, 40);
  return data;
};

const tokenAccount = async (
  owner: PublicKey,
  amount: bigint,
  state: AccountState = AccountState.Initialized,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
) => {
  const pubkey = await newKey();
  const mint = await newKey();
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint, owner, amount, state }, data);
  return { pubkey, mint, account: accountInfo(tokenProgram, data) };
};

type TokenAccountFixture = Awaited<ReturnType<typeof tokenAccount>>;

interface Chain {
  payer: PublicKey;
  referral: PublicKey;
  partner: PublicKey;
  project: PublicKey;
  projectBase: PublicKey;
  projectAdmin: PublicKey;
  provider: ReferralProvider;
  /** The commitment of every account and blockhash read, in call order. */
  commitments: unknown[];
  lookupTableReads: string[];
}

const chainWith = async (
  options: {
    tokens?: (referral: PublicKey) => Promise<TokenAccountFixture[]>;
    token2022?: (referral: PublicKey) => Promise<TokenAccountFixture[]>;
    lookupTable?: (
      addresses: Omit<Chain, "provider" | "commitments" | "lookupTableReads">,
    ) => unknown;
    referralData?: (data: Buffer) => Uint8Array;
    projectData?: (data: Buffer) => Uint8Array;
  } = {},
): Promise<Chain> => {
  const addresses = {
    payer: await newKey(),
    referral: await newOffCurveKey(),
    partner: await newOffCurveKey(),
    project: await newKey(),
    projectBase: await newKey(),
    projectAdmin: await newOffCurveKey(),
  };
  const tokens = (await options.tokens?.(addresses.referral)) ?? [];
  const token2022 = (await options.token2022?.(addresses.referral)) ?? [];
  const referralData = twoKeyAccount(
    REFERRAL_ACCOUNT_DISCRIMINATOR,
    addresses.partner,
    addresses.project,
  );
  const projectData = twoKeyAccount(
    PROJECT_DISCRIMINATOR,
    addresses.projectBase,
    addresses.projectAdmin,
  );
  const commitments: unknown[] = [];
  const lookupTableReads: string[] = [];
  const connection = fake<Connection>({
    getAccountInfo: async (address: PublicKey, commitment: unknown) => {
      commitments.push(commitment);
      if (address.equals(addresses.referral)) {
        return accountInfo(
          REFERRAL_PROGRAM_ID,
          options.referralData?.(referralData) ?? referralData,
        );
      }
      if (address.equals(addresses.project)) {
        return accountInfo(REFERRAL_PROGRAM_ID, options.projectData?.(projectData) ?? projectData);
      }
      return null;
    },
    getTokenAccountsByOwner: async (_owner: PublicKey, filter: { programId: PublicKey }) => ({
      value: filter.programId.equals(TOKEN_PROGRAM_ID) ? tokens : token2022,
    }),
    getLatestBlockhash: async (commitment: unknown) => {
      commitments.push(commitment);
      return { blockhash: (await newKey()).toBase58(), lastValidBlockHeight: 1n };
    },
    getAddressLookupTable: async (address: PublicKey) => {
      lookupTableReads.push(address.toBase58());
      return { value: options.lookupTable?.(addresses) ?? null };
    },
  });
  return {
    ...addresses,
    provider: new ReferralProvider(connection),
    commitments,
    lookupTableReads,
  };
};

const claim = (chain: Chain): Promise<VersionedTransaction[]> =>
  chain.provider.claimAllV2({ payerPubKey: chain.payer, referralAccountPubKey: chain.referral });

/** The accounts of one instruction, in order, without address lookup tables. */
const instructionAccounts = (transaction: VersionedTransaction, index: number): string[] => {
  const { message } = transaction;
  const instruction = message.compiledInstructions[index];
  if (!instruction) throw new Error(`The transaction has no instruction ${index}`);
  return instruction.accountKeyIndexes.map((key) => {
    const address = message.staticAccountKeys[key];
    if (!address) throw new Error(`Account index ${key} is not a static key`);
    return address.toBase58();
  });
};

/** The static accounts that the whole transaction marks as signer or as writable. */
const accountsWithRole = (
  transaction: VersionedTransaction,
  role: "isAccountSigner" | "isAccountWritable",
): string[] =>
  transaction.message.staticAccountKeys
    .filter((_address, index) => transaction.message[role](index))
    .map((address) => address.toBase58())
    .sort();

const lookupsOf = (transaction: VersionedTransaction) => {
  const { message } = transaction;
  if (!("addressTableLookups" in message)) throw new Error("The claim is not a version 0 message");
  return message.addressTableLookups;
};

const base58 = (addresses: PublicKey[]): string[] => addresses.map((address) => address.toBase58());

describe("the Jupiter referral claim transaction", () => {
  test("passes each account to the referral program in the documented order", async () => {
    let token: TokenAccountFixture | undefined;
    const chain = await chainWith({
      tokens: async (referral) => [(token = await tokenAccount(referral, 10n))],
    });
    if (!token) throw new Error("The token account fixture was not built");
    const [projectAuthority] = await PublicKey.findProgramAddress(
      [Buffer.from("project_authority"), chain.projectBase.toBuffer()],
      REFERRAL_PROGRAM_ID,
    );
    const partnerTokenAccount = await getAssociatedTokenAddress(
      token.mint,
      chain.partner,
      true,
      TOKEN_PROGRAM_ID,
    );
    const projectAdminTokenAccount = await getAssociatedTokenAddress(
      token.mint,
      chain.projectAdmin,
      true,
      TOKEN_PROGRAM_ID,
    );

    const [transaction, ...rest] = await claim(chain);

    expect(rest).toEqual([]);
    if (!transaction) throw new Error("No claim transaction was built");
    expect(instructionAccounts(transaction, 1)).toEqual(
      base58([
        chain.project,
        projectAuthority,
        chain.projectAdmin,
        projectAdminTokenAccount,
        token.mint,
        SystemProgram.programId,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ]),
    );
    expect(instructionAccounts(transaction, 2)).toEqual(
      base58([
        chain.payer,
        chain.project,
        chain.projectAdmin,
        projectAdminTokenAccount,
        chain.referral,
        token.pubkey,
        chain.partner,
        partnerTokenAccount,
        token.mint,
        SystemProgram.programId,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ]),
    );
    // Only the fee payer signs, and only the accounts that receive or pay tokens or rent change.
    expect(accountsWithRole(transaction, "isAccountSigner")).toEqual(base58([chain.payer]));
    expect(accountsWithRole(transaction, "isAccountWritable")).toEqual(
      base58([
        chain.payer,
        partnerTokenAccount,
        projectAuthority,
        projectAdminTokenAccount,
        token.pubkey,
      ]).sort(),
    );
    expect(transaction.message.header).toEqual({
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 9,
    });
    expect(lookupsOf(transaction)).toEqual([]);
    expect(chain.commitments).toEqual(["confirmed", "confirmed", "confirmed"]);
    expect(chain.lookupTableReads).toEqual([REFERRAL_LOOKUP_TABLE]);
  });

  test("loads accounts through the referral lookup table when the chain has it", async () => {
    const chain = await chainWith({
      tokens: async (referral) => [await tokenAccount(referral, 10n)],
      lookupTable: ({ project }) =>
        new AddressLookupTableAccount({
          key: new PublicKey(REFERRAL_LOOKUP_TABLE),
          state: {
            deactivationSlot: 2n ** 64n - 1n,
            lastExtendedSlot: 0n,
            lastExtendedSlotStartIndex: 0,
            authority: undefined,
            addresses: [project],
          },
        }),
    });

    const [transaction] = await claim(chain);

    if (!transaction) throw new Error("No claim transaction was built");
    const [lookup, ...otherLookups] = lookupsOf(transaction);
    expect(otherLookups).toEqual([]);
    expect<string | undefined>(lookup?.accountKey.toBase58()).toBe(REFERRAL_LOOKUP_TABLE);
    expect(lookup?.writableIndexes).toEqual([]);
    expect(lookup?.readonlyIndexes).toEqual([0]);
    expect(base58(transaction.message.staticAccountKeys)).not.toContain(chain.project.toBase58());
  });

  test("still builds the claim when the lookup table cannot be read", async () => {
    const chain = await chainWith({
      tokens: async (referral) => [await tokenAccount(referral, 10n)],
    });
    Object.assign(chain.provider["connection"], {
      getAddressLookupTable: async () => {
        throw new Error("lookup table RPC failed");
      },
    });

    const transactions = await claim(chain);

    expect(transactions).toHaveLength(1);
    const [transaction] = transactions;
    if (!transaction) throw new Error("No claim transaction was built");
    expect(lookupsOf(transaction)).toEqual([]);
    expect(transactions[0]?.message.compiledInstructions).toHaveLength(3);
  });

  test("claims only accounts that hold tokens and are not frozen", async () => {
    let funded: TokenAccountFixture | undefined;
    const chain = await chainWith({
      tokens: async (referral) => [
        await tokenAccount(referral, 0n),
        await tokenAccount(referral, 10n, AccountState.Frozen),
        await tokenAccount(referral, 0n, AccountState.Frozen),
        (funded = await tokenAccount(referral, 1n)),
      ],
    });

    const transactions = await claim(chain);

    expect(transactions).toHaveLength(1);
    const [transaction] = transactions;
    if (!transaction || !funded) throw new Error("No claim transaction was built");
    expect(transaction.message.compiledInstructions).toHaveLength(3);
    expect(instructionAccounts(transaction, 2)[5]).toBe(funded.pubkey.toBase58());
  });

  test("builds no transaction when no account can be claimed", async () => {
    const chain = await chainWith({
      tokens: async (referral) => [await tokenAccount(referral, 0n)],
      token2022: async (referral) => [
        await tokenAccount(referral, 5n, AccountState.Frozen, TOKEN_2022_PROGRAM_ID),
      ],
    });

    expect(await claim(chain)).toEqual([]);
  });

  test("claims a Token-2022 account with the Token-2022 program", async () => {
    let token: TokenAccountFixture | undefined;
    const chain = await chainWith({
      token2022: async (referral) => [
        (token = await tokenAccount(referral, 3n, AccountState.Initialized, TOKEN_2022_PROGRAM_ID)),
      ],
    });
    if (!token) throw new Error("The token account fixture was not built");
    const partnerTokenAccount = await getAssociatedTokenAddress(
      token.mint,
      chain.partner,
      true,
      TOKEN_2022_PROGRAM_ID,
    );

    const [transaction] = await claim(chain);

    if (!transaction) throw new Error("No claim transaction was built");
    const accounts = instructionAccounts(transaction, 2);
    expect(accounts[7]).toBe(partnerTokenAccount.toBase58());
    expect(accounts[10]).toBe(TOKEN_2022_PROGRAM_ID.toBase58());
  });
});

describe("account data that is too short", () => {
  test("a referral account one byte short is rejected as invalid", async () => {
    const chain = await chainWith({ referralData: (data) => data.subarray(0, 71) });

    await expect(claim(chain)).rejects.toThrow("Invalid Jupiter referral account");
  });

  test("a project account one byte short is rejected as invalid", async () => {
    const chain = await chainWith({ projectData: (data) => data.subarray(0, 71) });

    await expect(claim(chain)).rejects.toThrow("Invalid Jupiter referral project");
  });
});

describe("the referral token account setup", () => {
  test("reads the mint at confirmed commitment and accepts a program-owned referral account", async () => {
    const payer = await newKey();
    const referral = await newOffCurveKey();
    const mint = await newKey();
    const reads: unknown[][] = [];
    const provider = new ReferralProvider(
      fake<Connection>({
        getAccountInfo: async (...args: unknown[]) => {
          reads.push(args);
          return accountInfo(TOKEN_PROGRAM_ID, Buffer.alloc(82));
        },
      }),
    );

    const { tokenAccount: created } = await provider.initializeReferralTokenAccountV2({
      payerPubKey: payer,
      referralAccountPubKey: referral,
      mint,
    });

    expect(created.toBase58()).toBe(
      (await getAssociatedTokenAddress(mint, referral, true, TOKEN_PROGRAM_ID)).toBase58(),
    );
    expect(reads).toEqual([[mint, "confirmed"]]);
  });
});
