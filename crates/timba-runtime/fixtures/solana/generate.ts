/**
 * Records how the TypeScript libraries read and write Solana data. The tests in `src/solana`
 * must agree with these files.
 *
 * Run from the repository root:
 *   bun crates/timba-runtime/fixtures/solana/generate.ts
 *
 * `mainnet.json` is the input for the last part. It holds two Jupiter swaps with the lookup
 * tables they read, and some mints, balances and Metaplex accounts, as the public RPC returned
 * them on 2026-12-22 (`getTransaction` and `getMultipleAccounts` with base64 encoding).
 */
import { deserializeMetadata } from "@metaplex-foundation/mpl-token-metadata";
import {
  extension,
  getMintEncoder,
  getTokenEncoder,
  type ExtensionArgs,
} from "@solana-program/token-2022";
import { none, some, type Address } from "@solana/kit";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  asBlockhash,
} from "../../../../src/utils/solana";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddress,
  getDefaultAccountState,
  getNonTransferable,
  getPermanentDelegate,
  getTransferFeeConfig,
  getTransferHook,
  unpackAccount,
  unpackMint,
} from "../../../../src/utils/token-kit";
import mainnet from "./mainnet.json";

/** A small random generator, so that every run writes the same files. */
function randomNumbers(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 8;
  };
  const below = (limit: number) => next() % limit;
  const bytes = (length: number) => Uint8Array.from({ length }, () => next() & 0xff);
  return {
    below,
    bytes,
    key: () => new PublicKey(bytes(32)),
    u64: () => Buffer.from(bytes(8)).readBigUInt64LE(),
    pick: <T>(items: readonly T[]): T => items[below(items.length)]!,
  };
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** One line for each entry of a list, so that a change shows up as a small diff. */
async function write(name: string, content: Record<string, unknown>) {
  const parts = Object.entries(content).map(([key, value]) => {
    const text = Array.isArray(value)
      ? `[\n${value.map((entry) => JSON.stringify(entry)).join(",\n")}\n]`
      : JSON.stringify(value);
    return `${JSON.stringify(key)}: ${text}`;
  });
  await Bun.write(new URL(name, import.meta.url), `{\n${parts.join(",\n")}\n}\n`);
}

/** `[program, [[account, "s" for a signer and "w" for writable]], data]` */
function describe(instruction: TransactionInstruction) {
  const accounts = instruction.keys.map((key) => [
    key.pubkey.toBase58(),
    `${key.isSigner ? "s" : ""}${key.isWritable ? "w" : ""}`,
  ]);
  const data = Buffer.from(instruction.data).toString("hex");
  return [instruction.programId.toBase58(), accounts, data];
}

function lookupTable(key: PublicKey, addresses: PublicKey[]): AddressLookupTableAccount {
  const state = {
    deactivationSlot: 0xffffffffffffffffn,
    lastExtendedSlot: 0n,
    lastExtendedSlotStartIndex: 0,
    addresses,
  };
  return new AddressLookupTableAccount({ key, state });
}

// -- messages -----------------------------------------------------------------

type Meta = [key: number, flags: "" | "s" | "w" | "sw"];
type MessageCase = {
  name: string;
  payer: number;
  instructions: [program: number, accounts: Meta[], data: string][];
  tables: [address: number, addresses: number[]][];
};

function messages() {
  const random = randomNumbers(11);
  // Few keys, so that the same account shows up in many roles.
  const keys = Array.from({ length: 300 }, () => random.key());
  const cases: MessageCase[] = [
    { name: "nothing to do", payer: 0, instructions: [], tables: [[9, [1, 2]]] },
    {
      name: "the payer is also a read-only account",
      payer: 0,
      instructions: [[1, [[0, ""]], ""]],
      tables: [[9, [0, 1]]],
    },
    {
      name: "the payer is in a lookup table",
      payer: 0,
      instructions: [[1, [[2, "w"]], "01"]],
      tables: [[9, [0, 2]]],
    },
    {
      name: "programs and signers stay out of lookup tables",
      payer: 0,
      instructions: [
        [
          1,
          [
            [2, "sw"],
            [3, "s"],
            [4, "w"],
            [5, ""],
            [6, ""],
          ],
          "0102",
        ],
        [6, [[1, "w"]], ""],
      ],
      tables: [[9, [1, 2, 3, 4, 5, 6]]],
    },
    {
      name: "a later use makes an account writable",
      payer: 0,
      instructions: [
        [
          1,
          [
            [2, ""],
            [3, ""],
          ],
          "",
        ],
        [
          1,
          [
            [3, "w"],
            [2, "s"],
          ],
          "",
        ],
      ],
      tables: [[9, [2, 3]]],
    },
    {
      name: "an address in two tables, and twice in one",
      payer: 0,
      instructions: [
        [
          1,
          [
            [2, "w"],
            [3, "w"],
            [4, ""],
            [5, ""],
          ],
          "",
        ],
      ],
      tables: [
        [8, [7, 3, 3, 5]],
        [9, [2, 3, 4, 5]],
      ],
    },
    {
      name: "a table that nothing uses",
      payer: 0,
      instructions: [[1, [[2, "w"]], ""]],
      tables: [
        [8, [7]],
        [9, [2]],
        [10, []],
      ],
    },
    {
      name: "the last positions of a full table",
      payer: 0,
      instructions: [
        [
          1,
          [
            [127, ""],
            [128, "w"],
            [255, ""],
            [254, "w"],
            [12, ""],
          ],
          "",
        ],
      ],
      tables: [[299, Array.from({ length: 256 }, (_, index) => index)]],
    },
    {
      name: "long data and many accounts",
      payer: 0,
      instructions: [
        [
          1,
          Array.from({ length: 140 }, (_, index): Meta => [index + 2, index % 2 ? "w" : ""]),
          base16(random.bytes(300)),
        ],
        [1, [[2, ""]], base16(random.bytes(127))],
        [1, [[2, ""]], base16(random.bytes(128))],
      ],
      tables: [[299, Array.from({ length: 200 }, (_, index) => index + 2)]],
    },
  ];
  const flags = ["", "", "", "w", "w", "w", "s", "sw"] as const;
  for (let index = 0; index < 60; index++) {
    const pool = 4 + random.below(24);
    const list = (length: number) => Array.from({ length }, () => random.below(pool));
    cases.push({
      name: `random ${index}`,
      payer: random.below(pool),
      instructions: Array.from({ length: 1 + random.below(6) }, () => [
        random.below(pool),
        list(random.below(12)).map((key): Meta => [key, random.pick(flags)]),
        base16(random.bytes(random.below(20))),
      ]),
      tables: Array.from({ length: random.below(4) }, (_, table) => [
        290 + table,
        list(random.below(16)),
      ]),
    });
  }
  const blockhash = random.key().toBase58();
  return {
    blockhash,
    keys: keys.map((key) => key.toBase58()),
    cases: cases.map((entry) => {
      const message = new TransactionMessage({
        payerKey: keys[entry.payer]!,
        recentBlockhash: asBlockhash(blockhash),
        instructions: entry.instructions.map(
          ([program, accounts, data]) =>
            new TransactionInstruction({
              programId: keys[program]!,
              keys: accounts.map(([key, role]) => ({
                pubkey: keys[key]!,
                isSigner: role.includes("s"),
                isWritable: role.includes("w"),
              })),
              data: Buffer.from(data, "hex"),
            }),
        ),
      }).compileToV0Message(
        entry.tables.map(([address, addresses]) =>
          lookupTable(
            keys[address]!,
            addresses.map((key) => keys[key]!),
          ),
        ),
      );
      return { ...entry, message: base64(message.serialize()) };
    }),
  };
}

function base16(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

// -- instructions -------------------------------------------------------------

async function instructions() {
  const random = randomNumbers(12);
  const cases = [];
  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID]) {
    const [payer, owner, mint, account, destination] = Array.from({ length: 5 }, random.key) as [
      PublicKey,
      PublicKey,
      PublicKey,
      PublicKey,
      PublicKey,
    ];
    const [amount, units, price] = [random.u64(), random.below(1_400_000), random.u64()];
    const [lamports, decimals] = [BigInt(random.below(1_000_000_000)), random.below(20)];
    const associated = await getAssociatedTokenAddress(mint, owner, true, program);
    cases.push({
      program,
      ...{ payer, owner, mint, account, destination, associated, units, decimals },
      ...{ amount: String(amount), price: String(price), lamports: String(lamports) },
      setLimit: describe(ComputeBudgetProgram.setComputeUnitLimit({ units })),
      setPrice: describe(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })),
      transferSol: describe(
        SystemProgram.transfer({ fromPubkey: owner, toPubkey: destination, lamports }),
      ),
      create: describe(
        createAssociatedTokenAccountIdempotentInstruction(payer, associated, owner, mint, program),
      ),
      transfer: describe(
        createTransferCheckedInstruction(
          account,
          mint,
          destination,
          owner,
          amount,
          decimals,
          [],
          program,
        ),
      ),
      close: describe(createCloseAccountInstruction(account, destination, owner, [], program)),
    });
  }
  return { cases };
}

// -- token accounts -----------------------------------------------------------

const NO_PROGRAM = "11111111111111111111111111111111";
const accountInfo = (owner: PublicKey, data: Uint8Array) => ({
  owner,
  data,
  lamports: 1n,
  executable: false,
});

function readMint(address: PublicKey, program: PublicKey, data: Uint8Array) {
  const mint = unpackMint(address, accountInfo(program, data) as never, program);
  return {
    mintAuthority: mint.mintAuthority,
    supply: String(mint.supply),
    decimals: mint.decimals,
    initialized: mint.isInitialized,
    freezeAuthority: mint.freezeAuthority,
    permanentDelegate: Boolean(getPermanentDelegate(mint)),
    // Without a program the hook does nothing. The TypeScript bot does not look at it.
    transferHook: (getTransferHook(mint)?.programId ?? NO_PROGRAM) !== NO_PROGRAM,
    transferFee: getTransferFeeConfig(mint)?.newerTransferFee.transferFeeBasisPoints ?? null,
    nonTransferable: Boolean(getNonTransferable(mint)),
    defaultState: getDefaultAccountState(mint)?.state ?? null,
  };
}

function readBalance(address: PublicKey, program: PublicKey, data: Uint8Array) {
  const account = unpackAccount(address, accountInfo(program, data) as never, program);
  return {
    mint: account.mint,
    owner: account.owner,
    amount: String(account.amount),
    delegate: account.delegate,
    state: account.state,
    rentReserve: account.rentExemptReserve === null ? null : String(account.rentExemptReserve),
    delegatedAmount: String(account.delegatedAmount),
    closeAuthority: account.closeAuthority,
  };
}

function tokenAccounts() {
  const random = randomNumbers(13);
  const address = (): Address => random.key().toBase58();
  const fee = (transferFeeBasisPoints: number) => ({
    epoch: random.u64(),
    maximumFee: random.u64(),
    transferFeeBasisPoints,
  });
  const balance = () => ({ ciphertext: random.bytes(64) }) as never;
  const feeConfig = (older: number, newer: number) =>
    extension("TransferFeeConfig", {
      transferFeeConfigAuthority: address(),
      withdrawWithheldAuthority: address(),
      withheldAmount: random.u64(),
      olderTransferFee: fee(older),
      newerTransferFee: fee(newer),
    });
  const hook = (programId: Address) =>
    extension("TransferHook", { authority: address(), programId });
  const mintExtensions: (() => ExtensionArgs)[] = [
    () => feeConfig(420, 269),
    () => feeConfig(100, 0),
    () => hook(address()),
    () => hook(NO_PROGRAM as Address),
    () => extension("PermanentDelegate", { delegate: address() }),
    () => extension("NonTransferable", {}),
    () => extension("DefaultAccountState", { state: 1 }),
    () => extension("DefaultAccountState", { state: 2 }),
    () => extension("MintCloseAuthority", { closeAuthority: address() }),
    () =>
      extension("InterestBearingConfig", {
        rateAuthority: address(),
        initializationTimestamp: 5n,
        preUpdateAverageRate: 6,
        lastUpdateTimestamp: 7n,
        currentRate: 8,
      }),
    () => extension("MetadataPointer", { authority: some(address()), metadataAddress: none() }),
    () =>
      extension("TokenMetadata", {
        updateAuthority: some(address()),
        mint: address(),
        name: "Timba é",
        symbol: "TMB",
        uri: "https://example.com/timba.json",
        additionalMetadata: new Map([["key", "value"]]),
      }),
  ];
  const accountExtensions: (() => ExtensionArgs)[] = [
    () => extension("ImmutableOwner", {}),
    () => extension("TransferFeeAmount", { withheldAmount: random.u64() }),
    () => extension("TransferHookAccount", { transferring: false }),
    () => extension("MemoTransfer", { requireIncomingTransferMemos: true }),
    () => extension("CpiGuard", { lockCpi: true }),
    () => extension("NonTransferableAccount", {}),
    () => extension("ConfidentialTransferFeeAmount", { withheldAmount: balance() }),
  ];
  /** No extensions, each one alone, and random groups of different kinds. */
  const groups = (makers: (() => ExtensionArgs)[]): (ExtensionArgs[] | null)[] => [
    null,
    ...makers.map((make) => [make()]),
    ...Array.from({ length: 12 }, () => {
      const group = new Map<string, ExtensionArgs>();
      for (let left = 2 + random.below(4); left > 0; left--) {
        const made = random.pick(makers)();
        group.set(made.__kind, made);
      }
      return [...group.values()];
    }),
  ];
  const option = <T>(value: T) => (random.below(2) ? some(value) : none<T>());

  const mints = groups(mintExtensions).flatMap((extensions) => {
    const data = getMintEncoder().encode({
      mintAuthority: option(address()),
      supply: random.u64(),
      decimals: random.below(20),
      isInitialized: random.below(8) > 0,
      freezeAuthority: option(address()),
      extensions: extensions ? some(extensions) : none(),
    });
    const programs = extensions
      ? [TOKEN_2022_PROGRAM_ID]
      : [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    return programs.map((program) => ({
      program,
      data: base64(data as Uint8Array),
      expected: readMint(random.key(), program, data as Uint8Array),
    }));
  });
  const balances = groups(accountExtensions).flatMap((extensions) => {
    const data = getTokenEncoder().encode({
      mint: address(),
      owner: address(),
      amount: random.u64(),
      delegate: option(address()),
      state: random.below(3),
      isNative: option(random.u64()),
      delegatedAmount: random.u64(),
      closeAuthority: option(address()),
      extensions: extensions ? some(extensions) : none(),
    });
    const programs = extensions
      ? [TOKEN_2022_PROGRAM_ID]
      : [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    return programs.map((program) => ({
      program,
      data: base64(data as Uint8Array),
      expected: readBalance(random.key(), program, data as Uint8Array),
    }));
  });
  return { mints, balances };
}

// -- real data ----------------------------------------------------------------

function realAccounts() {
  return mainnet.accounts.map(({ name, kind, address, owner, data }) => {
    const [key, program, bytes] = [
      new PublicKey(address),
      new PublicKey(owner),
      Uint8Array.from(Buffer.from(data, "base64")),
    ];
    if (kind === "mint") return { name, expected: readMint(key, program, bytes) };
    if (kind === "balance") return { name, expected: readBalance(key, program, bytes) };
    const metadata = deserializeMetadata(accountInfo(program, bytes) as never);
    return { name, expected: { name: metadata.name.trim(), symbol: metadata.symbol.trim() } };
  });
}

/** Takes a swap apart and builds it again with a payment, as the swap manager does. */
function realTransactions() {
  return mainnet.transactions.map(({ signature, wire, tables }) => {
    const { message } = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
    const addressLookupTableAccounts = Object.entries(tables).map(
      ([key, data]) =>
        new AddressLookupTableAccount({
          key: new PublicKey(key),
          state: AddressLookupTableAccount.deserialize(Buffer.from(data, "base64")),
        }),
    );
    const parts = TransactionMessage.decompile(message, { addressLookupTableAccounts });
    const destination = new PublicKey(Uint8Array.from({ length: 32 }, () => 9));
    const rebuilt = new TransactionMessage({
      payerKey: parts.payerKey,
      recentBlockhash: parts.recentBlockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
        ...parts.instructions,
        SystemProgram.transfer({
          fromPubkey: parts.payerKey,
          toPubkey: destination,
          lamports: 5_000n,
        }),
      ],
    }).compileToV0Message(addressLookupTableAccounts);
    return {
      signature,
      instructions: parts.instructions.map(describe),
      rebuilt: base64(rebuilt.serialize()),
    };
  });
}

await write("messages.json", messages());
await write("instructions.json", await instructions());
await write("token-accounts.json", tokenAccounts());
await write("mainnet-expected.json", {
  accounts: realAccounts(),
  transactions: realTransactions(),
});
