/**
 * Records what the TypeScript wallet does: the addresses it derives, the bytes it signs, and
 * its proofs that a game creation never landed. The Rust wallet must do the same, see the
 * tests in `src/wallet`.
 *
 * Run from the repository root:
 *   bun crates/timba-bot/fixtures/wallet/generate.ts
 */
import { mnemonicToSeedSync } from "bip39";
import {
  createKeyPairSignerFromPrivateKeyBytes,
  getBase64EncodedWireTransaction,
  partiallySignTransactionWithSigners,
} from "@solana/kit";
import bs58 from "bs58";
import { keccak256, toBytes } from "viem";
import { evmAccount } from "../../../../src/evm/wallet";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "../../../../src/utils/solana";
import { FeeBudgetManager, loadFeeBudgetConfigFromEnv } from "../../../../src/utils/fee-budget";
import {
  buildOracleSignableGameTransaction,
  decodeGameTransaction,
  finalizeOracleSignedGameTransaction,
  refreshGameTransaction,
} from "../../../../src/utils/game-transaction";
import {
  proveExpiredCreationAbsent,
  type CreationProofCheckpoint,
  type RecoveryRpc,
} from "../../../../src/utils/game-creation-recovery";
import {
  AccountLayout,
  AccountState,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "../../../../src/utils/token-kit";
import { MAINNET_GENESIS_HASH } from "../../../../src/utils/rpc-endpoints";
import { WalletManager } from "../../../../src/utils/wallet";

console.log = () => {};
console.warn = () => {};
console.error = () => {};

/** Public test phrases. They hold nothing. */
const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const LONG_PHRASE =
  "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const RPC = "https://rpc.invalid";
const MAX_EVM_ID = BigInt(Number.MAX_SAFE_INTEGER);

/** A small random generator, so that every run writes the same files. */
function randomNumbers(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 8;
  };
  return {
    below: (limit: number) => next() % limit,
    bytes: (length: number) => Uint8Array.from({ length }, () => next() & 0xff),
  };
}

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

// -- addresses ----------------------------------------------------------------

function telegramIds(): bigint[] {
  const random = randomNumbers(7);
  const ids = new Set<bigint>();
  for (let id = 1n; id <= 40n; id++) ids.add(id);
  // One digit more or less changes the passphrase, so test around every power of ten.
  for (let digits = 1n; digits <= 19n; digits++) {
    for (const offset of [-1n, 0n, 1n]) ids.add(10n ** digits + offset);
  }
  // Places where a number type could cut an ID short.
  for (const bits of [8n, 16n, 24n, 31n, 32n, 33n, 40n, 48n, 52n, 53n, 62n, 63n]) {
    for (const offset of [-1n, 0n, 1n]) ids.add(2n ** bits + offset);
  }
  ids.add(2n ** 64n - 1n);
  // IDs like the ones that Telegram gives out.
  for (let count = 0; count < 160; count++) {
    ids.add(BigInt(random.below(9_000)) * 1_000_000n + BigInt(random.below(1_000_000)) + 1n);
  }
  return [...ids].filter((id) => id > 0n);
}

async function addresses(phrase: string, ids: bigint[]) {
  const wallets = WalletManager.createForTest(phrase, {
    connection: {} as Connection,
    tokenDb: {} as never,
  });
  const entries = [];
  for (const id of ids) {
    const { publicKey } = await wallets.getKeyPair(id);
    const evm = id <= MAX_EVM_ID ? evmAccount(phrase, id.toString()).address : null;
    entries.push([id.toString(), publicKey.toBase58(), evm]);
  }
  return entries;
}

async function signatures() {
  const wallets = WalletManager.createForTest(PHRASE, {
    connection: {} as Connection,
    tokenDb: {} as never,
  });
  const entries = [];
  for (const id of [1n, 7n, 123_456_789n, 7_654_321_098n]) {
    const text = `message ${id}`;
    const signer = await createKeyPairSignerFromPrivateKeyBytes(
      mnemonicToSeedSync(PHRASE, id.toString()).subarray(0, 32),
    );
    if (signer.address !== (await wallets.getPublicKey(id)).toBase58()) throw new Error("signer");
    const [solana] = await signer.signMessages([{ content: toBytes(text), signatures: {} }]);
    const evm = await evmAccount(PHRASE, id.toString()).sign({ hash: keccak256(toBytes(text)) });
    entries.push({
      id: id.toString(),
      text,
      solana: bs58.encode(Object.values(solana!)[0] as Uint8Array),
      evm,
    });
  }
  return entries;
}

// -- payments -----------------------------------------------------------------

type Account = { owner: string; lamports: number; data: string };
/** What the RPC answers. The Rust test serves the same answers. */
type Chain = {
  blockhash: string;
  accounts: Record<string, Account>;
  fee: number;
  units: number | null;
  priorityFee: number | null;
};

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** A JSON-RPC server that answers from `chain` and keeps the transactions it gets. */
function serve(chain: Chain, sent: string[]) {
  const context = { slot: 100 };
  const account = (key: string) => {
    const found = chain.accounts[key];
    return found
      ? { ...found, data: [found.data, "base64"], executable: false, rentEpoch: 0, space: 0 }
      : null;
  };
  const answer = (method: string, params: any[]): unknown => {
    switch (method) {
      case "getLatestBlockhash":
        return { context, value: { blockhash: chain.blockhash, lastValidBlockHeight: 250 } };
      case "getAccountInfo":
        return { context, value: account(params[0]) };
      case "getBalance":
        return { context, value: chain.accounts[params[0]]?.lamports ?? 0 };
      case "getFeeForMessage":
        return { context, value: chain.fee };
      case "simulateTransaction":
        return {
          context,
          value: { err: null, logs: [], accounts: null, unitsConsumed: chain.units ?? 0 },
        };
      case "getPriorityFeeEstimate":
        if (chain.priorityFee === null) throw new Error("no such method");
        return { priorityFeeEstimate: chain.priorityFee };
      case "sendTransaction": {
        sent.push(params[0]);
        return bs58.encode(Buffer.from(params[0], "base64").subarray(1, 65));
      }
      case "getSignatureStatuses":
        return {
          context,
          value: [{ slot: 100, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
        };
      default:
        throw new Error(`no answer for ${method}`);
    }
  };
  return (async (_url: unknown, init: { body: string }) => {
    const { id, method, params } = JSON.parse(init.body);
    try {
      return Response.json({ jsonrpc: "2.0", id, result: answer(method, params) });
    } catch (error) {
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: String(error) } });
    }
  }) as unknown as typeof fetch;
}

function tokenAccount(
  mint: PublicKey,
  owner: PublicKey,
  amount: bigint,
  rent?: bigint,
): Uint8Array {
  const data = new Uint8Array(AccountLayout.span);
  const native = rent === undefined ? {} : { isNativeOption: 1, isNative: rent };
  AccountLayout.encode({ mint, owner, amount, state: AccountState.Initialized, ...native }, data);
  return data;
}

function mintAccount(decimals: number): Uint8Array {
  const data = Buffer.alloc(82);
  data.writeBigUInt64LE(1_000_000_000n, 36);
  data.writeUInt8(decimals, 44);
  data.writeUInt8(1, 45);
  return data;
}

async function payments() {
  const random = randomNumbers(11);
  const owner = await WalletManager.createForTest(PHRASE, {
    connection: {} as Connection,
    tokenDb: {} as never,
  }).getKeyPair(7n);
  const friend = new PublicKey((await Keypair.fromSeed(random.bytes(32))).publicKey.toBase58());
  const operatorSeed = random.bytes(32);
  const operator = await Keypair.fromSeed(operatorSeed);
  const mint = new PublicKey(random.bytes(32));
  const wsol = new PublicKey(WSOL_MINT);
  const entries: unknown[] = [];

  const chainWith = (accounts: Record<string, Account>, settings: Partial<Chain> = {}): Chain => ({
    blockhash: bs58.encode(random.bytes(32)),
    accounts,
    fee: 5_000,
    units: null,
    priorityFee: null,
    ...settings,
  });
  const record = async (
    call: Record<string, unknown>,
    chain: Chain,
    run: (wallets: WalletManager) => Promise<unknown>,
  ) => {
    const sent: string[] = [];
    const server = serve(chain, sent);
    globalThis.fetch = server;
    const wallets = WalletManager.createForTest(PHRASE, {
      connection: new Connection(RPC, { commitment: "confirmed", fetch: server } as never),
      tokenDb: {} as never,
      fetch: server,
    });
    (wallets as unknown as { throttle: () => Promise<void> }).throttle = async () => {};
    await run(wallets);
    if (sent.length !== 1) throw new Error(`${JSON.stringify(call)} sent ${sent.length}`);
    entries.push({ call, chain, sent: sent[0] });
  };
  const token = (program: PublicKey, data: Uint8Array, lamports = 2_039_280): Account => ({
    owner: program.toBase58(),
    lamports,
    data: base64(data),
  });
  const system = (lamports: number): Account => ({
    owner: SystemProgram.programId.toBase58(),
    lamports,
    data: "",
  });

  for (const lamports of [1, 1_000_000_000, 4_294_967_296, Number.MAX_SAFE_INTEGER]) {
    await record({ solTransfer: { to: friend.toBase58(), lamports } }, chainWith({}), (wallets) =>
      wallets.transferSol(7n, friend, lamports),
    );
  }
  for (const [balance, fee] of [
    [5_001, 5_000],
    [7_000_000_123, 5_000],
    [7_000_000_123, 10_000],
  ] as const) {
    await record(
      { withdrawAll: { to: friend.toBase58() } },
      chainWith({ [owner.publicKey.toBase58()]: system(balance) }, { fee }),
      (wallets) => wallets.withdrawAllSol(7n, friend),
    );
  }
  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const source = await getAssociatedTokenAddress(mint, owner.publicKey, false, program);
    const destination = await getAssociatedTokenAddress(mint, friend, false, program);
    for (const [hasSource, hasDestination] of [
      [true, true],
      [true, false],
      [false, false],
    ]) {
      const [amount, decimals] = [random.below(1_000_000) + 1, random.below(10)];
      const accounts = { [mint.toBase58()]: token(program, mintAccount(decimals)) };
      if (hasSource)
        accounts[source.toBase58()] = token(program, tokenAccount(mint, owner.publicKey, 9n));
      if (hasDestination)
        accounts[destination.toBase58()] = token(program, tokenAccount(mint, friend, 0n));
      await record(
        {
          tokenTransfer: {
            to: friend.toBase58(),
            mint: mint.toBase58(),
            amount,
            decimals,
          },
        },
        chainWith(accounts),
        (wallets) =>
          wallets.transferToken(7n, friend, amount, mint.toBase58(), undefined, {
            expectedDecimals: decimals,
          }),
      );
    }
  }

  const wrapped = (await getAssociatedTokenAddress(wsol, owner.publicKey)).toBase58();
  const wrappedAccount = (available: number) =>
    token(
      TOKEN_PROGRAM_ID,
      // The stored amount is old. The lamports decide.
      tokenAccount(wsol, owner.publicKey, 1n, 2_039_280n),
      2_039_280 + available,
    );
  for (const accounts of [{}, { [wrapped]: wrappedAccount(5) }]) {
    await record({ wrap: { lamports: 12_345 } }, chainWith(accounts), (wallets) =>
      wallets.wrapSolWithKeypair({
        owner: owner.publicKey,
        payer: owner,
        amountLamports: 12_345,
      }),
    );
  }
  for (const [available, amount, sponsored] of [
    [900_000, null, false],
    [900_000, 900_000, false],
    [900_000, 400_000, false],
    [900_000, null, true],
    [900_000, 400_000, true],
  ] as const) {
    await record(
      { unwrap: { amount, sponsored } },
      chainWith({ [wrapped]: wrappedAccount(available) }, { fee: 10_000 }),
      (wallets) =>
        wallets.unwrapSolWithKeypair({
          owner: owner.publicKey,
          payer: owner,
          ...(amount === null ? {} : { amountLamports: amount }),
          ...(sponsored ? { adminTopUpLamports: 1, operatorKeypair: operator } : {}),
        }),
    );
  }

  // The compute budget of the other payments.
  for (const [units, priorityFee] of [
    [450, 25_000.2],
    [450, 1],
    [450, 900_000],
    [12_345, 200_000],
    [150_000, 200_000],
    [1_399_999, 100_000],
    [450, null],
    [null, 25_000],
  ] as const) {
    await record(
      { priorityPayment: { to: friend.toBase58(), lamports: 5 } },
      chainWith({}, { units, priorityFee }),
      (wallets) =>
        wallets.sendTransaction(
          [
            SystemProgram.transfer({
              fromPubkey: owner.publicKey,
              toPubkey: friend,
              lamports: 5,
            }),
          ],
          [owner],
          { priorityFee: true },
        ),
    );
  }
  return { operatorSeed: base64(operatorSeed), payments: entries };
}

// -- fee budgets --------------------------------------------------------------

async function feeBudgets() {
  const spike = Array.from({ length: 20 }, (_, index) => (index + 1) * 10_000);
  const cases: [Record<string, string>, number | null, number[]][] = [
    [{}, 5_000, []],
    [{}, null, []],
    [{}, 0, [100]],
    [{}, 5_000, [0, 0]],
    [{}, 5_000, [100_000]],
    [{}, 5_001, [100_001, 5]],
    [{}, 5_000, [5, 700_000, 9_000]],
    [{}, 5_000, spike],
    [{}, 5_000, [...spike, 90_000_000]],
    [{}, 5_000, [9_000_000, 9_000_000, 9_000_000]],
    [{ FEE_SINGLE_TX_MULTIPLIER: "0", FEE_SINGLE_TX_EXTRA_LAMPORTS: "0" }, 5_000, []],
    [{ FEE_COMPUTE_UNIT_LIMIT: "1e6" }, 5_000, [100_000]],
    [{ FEE_COMPUTE_UNIT_LIMIT: "-1", FEE_GAME_BUFFER_MULTIPLIER: "x" }, 5_000, [100_000]],
    [
      {
        FEE_FALLBACK_SINGLE_TX_LAMPORTS: "7777",
        FEE_SINGLE_TX_MULTIPLIER: "1.3",
        FEE_SINGLE_TX_EXTRA_LAMPORTS: "11",
        FEE_WRAP_BUFFER_MULTIPLIER: "1.7",
        FEE_WRAP_BUFFER_EXTRA_LAMPORTS: "13",
        FEE_WRAP_BUFFER_MIN_LAMPORTS: "17",
        FEE_JIT_BUFFER_MULTIPLIER: "2.3",
        FEE_JIT_BUFFER_EXTRA_LAMPORTS: "19",
        FEE_JIT_BUFFER_MIN_LAMPORTS: "23",
        FEE_GAME_BUFFER_MULTIPLIER: "4.1",
        FEE_GAME_BUFFER_EXTRA_LAMPORTS: "29",
        FEE_GAME_BUFFER_MIN_LAMPORTS: "31",
      },
      9_999,
      [123_456],
    ],
    [
      {
        FEE_WRAP_BUFFER_MIN_LAMPORTS: "1000001",
        FEE_JIT_BUFFER_MIN_LAMPORTS: "1000002",
        FEE_GAME_BUFFER_MIN_LAMPORTS: "3000003",
      },
      5_000,
      [],
    ],
  ];
  const entries = [];
  for (const [env, fee, samples] of cases) {
    const connection = {
      getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }),
      getFeeForMessage: async () => ({ value: fee }),
      getRecentPrioritizationFees: async () =>
        samples.map((prioritizationFee) => ({ slot: 1, prioritizationFee })),
    } as unknown as Connection;
    const budget = FeeBudgetManager.createForTest(connection, loadFeeBudgetConfigFromEnv(env));
    entries.push({
      env,
      fee,
      samples,
      single: await budget.getSingleTransactionLamports(),
      wrap: await budget.getWrapFeeBufferLamports(),
      swap: await budget.getJitSwapFeeBufferLamports(),
      game: await budget.getGameSafetyBufferLamports(),
    });
  }
  return {
    default: [
      FeeBudgetManager.getDefaultSingleTransactionLamports(),
      FeeBudgetManager.getDefaultWrapFeeBufferLamports(),
      FeeBudgetManager.getDefaultJitSwapFeeBufferLamports(),
      FeeBudgetManager.getDefaultGameSafetyBufferLamports(),
    ],
    budgets: entries,
  };
}

// -- game transactions --------------------------------------------------------

async function gameTransactions() {
  const random = randomNumbers(13);
  const entries = [];
  for (let count = 0; count < 12; count++) {
    const seeds = { creator: random.bytes(32), oracle: random.bytes(32) };
    const creator = await createKeyPairSignerFromPrivateKeyBytes(seeds.creator);
    const oracle = await createKeyPairSignerFromPrivateKeyBytes(seeds.oracle);
    const others = Array.from({ length: 4 }, () => new PublicKey(random.bytes(32)));
    const keys = [new PublicKey(creator.address), new PublicKey(oracle.address), ...others];
    const instructions = Array.from({ length: 1 + random.below(4) }, (_, index) => {
      const accounts = Array.from({ length: random.below(6) }, () => random.below(keys.length));
      // The oracle signs one of them.
      if (index === 0) accounts.push(1);
      return new TransactionInstruction({
        programId: new PublicKey(random.bytes(32)),
        keys: accounts.map((key) => ({
          pubkey: keys[key]!,
          isSigner: key < 2,
          isWritable: random.below(2) === 1,
        })),
        data: random.bytes(random.below(200)) as never,
      });
    });
    const lifetime = () => ({
      blockhash: bs58.encode(random.bytes(32)),
      lastValidBlockHeight: 1_000 + count,
    });
    const [first, second] = [lifetime(), lifetime()];
    const built = await buildOracleSignableGameTransaction({
      instructions,
      creator,
      blockhash: first,
    });
    const oracleSigned = getBase64EncodedWireTransaction(
      await partiallySignTransactionWithSigners([oracle], decodeGameTransaction(built.txBase64)),
    );
    const final = await finalizeOracleSignedGameTransaction({
      oracleSignedBase64: oracleSigned,
      expectedMessageBytes: built.messageBytes,
      creator,
    });
    const refreshed = await refreshGameTransaction(built.txBase64, second, creator);
    entries.push({
      creatorSeed: base64(seeds.creator),
      instructions: instructions.map((instruction) => ({
        program: instruction.programId.toBase58(),
        accounts: instruction.keys.map((key) => [
          key.pubkey.toBase58(),
          key.isSigner,
          key.isWritable,
        ]),
        data: base64(instruction.data),
      })),
      blockhash: first.blockhash,
      lastValidBlockHeight: first.lastValidBlockHeight,
      built: built.txBase64,
      oracleSigned,
      final: getBase64EncodedWireTransaction(final),
      newBlockhash: second.blockhash,
      refreshed: refreshed.txBase64,
    });
  }
  return entries;
}

// -- proofs of absence --------------------------------------------------------

type ProofChain = {
  /** Slot, blockhash, parent slot, height, and a signature in the block. */
  blocks: [number, string, number, number, string][];
  head: number;
  validBlockhash: boolean;
  status: boolean;
  account: boolean;
  /** The witness has another block here. */
  fork: number | null;
};

function chainRpc(chain: ProofChain, isWitness: boolean): RecoveryRpc {
  const context = { slot: chain.head };
  return async (method, params: any[]) => {
    switch (method) {
      case "getGenesisHash":
        return MAINNET_GENESIS_HASH;
      case "getSlot":
        return chain.head;
      case "getBlocks":
        return chain.blocks
          .map(([slot]) => slot)
          .filter((slot) => slot >= params[0] && slot <= params[1]);
      case "getBlock": {
        const index = chain.blocks.findIndex(([slot]) => slot === params[0]);
        const block = chain.blocks[index];
        if (!block) return null;
        const [slot, blockhash, parentSlot, blockHeight, signature] = block;
        return {
          blockhash: isWitness && chain.fork === slot ? "fork" : blockhash,
          previousBlockhash: chain.blocks[index - 1]?.[1] ?? "before",
          parentSlot,
          blockHeight,
          signatures: [signature],
        };
      }
      case "isBlockhashValid":
        return { context, value: chain.validBlockhash };
      case "getSignatureStatuses":
        return { context, value: [chain.status ? { slot: 1, err: null } : null] };
      case "getAccountInfo":
        return { context, value: chain.account ? { data: ["", "base64"] } : null };
      default:
        throw new Error(`no answer for ${method}`);
    }
  };
}

async function absenceProofs() {
  const creation = {
    signature: "creation",
    blockhash: "hash-1000",
    lastValidBlockHeight: 1_150,
    gameAddress: "game",
  };
  /** Blocks from height 990 up, with skipped slots. */
  const blocks = (top: number): ProofChain["blocks"] => {
    const random = randomNumbers(17);
    let slot = 5_000;
    return Array.from({ length: top - 990 + 1 }, (_, index) => {
      const parent = slot;
      slot += 1 + random.below(3);
      return [slot, `hash-${990 + index}`, parent, 990 + index, `other-${index}`];
    });
  };
  const chainOf = (top: number, change: Partial<ProofChain> = {}): ProofChain => {
    const list = blocks(top);
    return {
      blocks: list,
      head: list.at(-1)![0],
      validBlockhash: false,
      status: false,
      account: false,
      fork: null,
      ...change,
    };
  };
  const landed = chainOf(1_160);
  landed.blocks[60]![4] = creation.signature;
  const broken = chainOf(1_160);
  broken.blocks[100]![3] += 1;
  const scenarios: Record<string, ProofChain> = {
    "dropped, just past the deadline": chainOf(1_151),
    "dropped, a while ago": chainOf(1_214),
    "dropped, long ago": chainOf(1_800),
    "not past the deadline": chainOf(1_150),
    "it landed": landed,
    "the chain has a gap": broken,
    "the blockhash is still valid": chainOf(1_160, { validBlockhash: true }),
    "a node knows the signature": chainOf(1_160, { status: true }),
    "the game exists": chainOf(1_160, { account: true }),
    "the witness is on a fork": chainOf(1_160, { fork: chainOf(1_160).head }),
  };
  const entries = [];
  for (const [name, chain] of Object.entries(scenarios)) {
    const checkpoints: string[] = [];
    let checkpoint: CreationProofCheckpoint | null = null;
    let proven: boolean | null = null;
    while (proven === null) {
      try {
        proven = await proveExpiredCreationAbsent(
          creation,
          chainRpc(chain, false),
          chainRpc(chain, true),
          { checkpoint, save: (next) => (checkpoint = next), maxBlocks: 20 },
        );
      } catch (error) {
        if ((error as Error).name !== "RpcRetryLaterError") throw error;
        checkpoints.push(JSON.stringify(checkpoint));
      }
    }
    entries.push({ name, chain, checkpoints, proven });
  }
  return { creation, proofs: entries };
}

const ids = telegramIds();
await write("addresses.json", {
  phrase: PHRASE,
  wallets: await addresses(PHRASE, ids),
  longPhrase: LONG_PHRASE,
  longPhraseWallets: await addresses(LONG_PHRASE, ids.slice(0, 20)),
  signatures: await signatures(),
});
await write("payments.json", await payments());
await write("fee-budgets.json", await feeBudgets());
await write("game-transactions.json", { transactions: await gameTransactions() });
await write("absence-proofs.json", await absenceProofs());
