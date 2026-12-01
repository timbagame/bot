// Fakes for FinanceLedgerService tests: program event logs, a backfill history store and a service.
import { PublicKey, type Connection, type VersionedTransactionResponse } from "#solana";
import { EVENT_DISCRIMINATORS } from "@timbagame/protocol/contracts/events";
import { FinanceLedgerService } from "../../src/services/finance-ledger";
import type { ReferralProvider } from "../../src/utils/referral-client";
import type { TimbaProgram } from "../../src/utils/timba-program";
import type {
  FinanceBackfillSource,
  FinanceEventRecord,
  TransactionHistory,
} from "../../src/utils/transaction-history";
import { fake, type FakeMembers } from "./fakes";

export const PROGRAM = new PublicKey("32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5");
export const PAYER = new PublicKey("11111111111111111111111111111112");
export const GAME = new PublicKey("11111111111111111111111111111113");
export const PLAYER = new PublicKey("11111111111111111111111111111114");
export const MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const REFERRAL = new PublicKey("GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U");
export const REFERRAL_TOKEN = new PublicKey("So11111111111111111111111111111111111111112");
export const BUILD_FEE = new PublicKey("3Zakc3mEdWa6v4Sd5ywDJgUrcz5VK7FrdnHnV4DT1hbQ");

export const event = (name: keyof typeof EVENT_DISCRIMINATORS, size: number) => {
  const bytes = Buffer.alloc(size);
  Buffer.from(EVENT_DISCRIMINATORS[name]).copy(bytes, 0);
  return bytes;
};

export const gameCreated = (game = GAME, mint = MINT) => {
  const bytes = event("GameCreated", 146);
  game.toBuffer().copy(bytes, 8);
  PLAYER.toBuffer().copy(bytes, 40);
  bytes.writeUInt8(0, 72);
  mint.toBuffer().copy(bytes, 97);
  return bytes;
};

export const gameCompleted = (fee: bigint, timestamp: bigint, game = GAME) => {
  const bytes = event("GameCompleted", 100);
  game.toBuffer().copy(bytes, 8);
  PLAYER.toBuffer().copy(bytes, 40);
  bytes.writeBigUInt64LE(fee, 84);
  bytes.writeBigUInt64LE(timestamp, 92);
  return bytes;
};

export const feeWithdrawn = (amount: bigint) => {
  const bytes = event("TokenFeeWithdrawn", 80);
  PAYER.toBuffer().copy(bytes, 8);
  MINT.toBuffer().copy(bytes, 40);
  bytes.writeBigUInt64LE(amount, 72);
  return bytes;
};

export const programTransaction = (
  events: Buffer[],
  options: {
    payer?: PublicKey;
    fee?: number;
    blockTime?: number | null;
    tokenMints?: string[];
    err?: unknown;
  } = {},
): VersionedTransactionResponse =>
  fake<VersionedTransactionResponse>({
    blockTime: options.blockTime === undefined ? 200 : options.blockTime,
    transaction: { message: { staticAccountKeys: [options.payer ?? PAYER, PROGRAM] } },
    meta: {
      err: options.err ?? null,
      fee: options.fee,
      preTokenBalances: (options.tokenMints ?? []).map((mint, index) => ({
        accountIndex: index,
        mint,
        uiTokenAmount: { amount: "0" },
      })),
      postTokenBalances: [],
      logMessages: [
        `Program ${PROGRAM.toBase58()} invoke [1]`,
        ...events.map((bytes) => `Program data: ${bytes.toString("base64")}`),
        `Program ${PROGRAM.toBase58()} success`,
      ],
    },
  });

export type Source = FinanceBackfillSource;

export const programSource: Source = {
  sourceKey: `program:${PROGRAM.toBase58()}`,
  sourceType: "program",
  address: PROGRAM.toBase58(),
  beforeSignature: null,
  startTimeMs: 0,
  completed: false,
  processedTransactions: 0,
  lastError: null,
};

type EnsuredSource = Pick<
  FinanceBackfillSource,
  "sourceKey" | "sourceType" | "address" | "startTimeMs"
>;

export const createHistory = (source: Source | null, progress = { total: 2, completed: 1 }) => {
  const events: FinanceEventRecord[] = [];
  const ensured: EnsuredSource[] = [];
  const advances: Array<[string, string | null, boolean, number]> = [];
  const errors: string[] = [];
  const store: Pick<
    TransactionHistory,
    | "recordFinanceEvent"
    | "ensureFinanceBackfillSource"
    | "getNextFinanceBackfillSource"
    | "advanceFinanceBackfillSource"
    | "recordFinanceBackfillError"
    | "getFinanceBackfillProgress"
  > = {
    recordFinanceEvent: (value: FinanceEventRecord) => {
      events.push(value);
    },
    ensureFinanceBackfillSource: (value: EnsuredSource) => {
      ensured.push(value);
    },
    getNextFinanceBackfillSource: () => source,
    advanceFinanceBackfillSource: (
      key: string,
      signature: string | null,
      completed: boolean,
      processed: number,
    ) => {
      advances.push([key, signature, completed, processed]);
    },
    recordFinanceBackfillError: (_key: string, error: string) => {
      errors.push(error);
    },
    getFinanceBackfillProgress: () => ({
      totalSources: progress.total,
      completedSources: progress.completed,
      processedTransactions: 0,
      lastError: null,
    }),
  };
  return { events, ensured, advances, errors, store };
};

type ReferralReader = Pick<ReferralProvider, "getReferralTokenAccountsV2">;

export const noReferrals: ReferralReader = {
  getReferralTokenAccountsV2: async () => ({ tokenAccounts: [], token2022Accounts: [] }),
};

export const serviceFor = (
  history: ReturnType<typeof createHistory>,
  connection: FakeMembers<Connection>,
  options: {
    payer?: PublicKey;
    referralReader?: FakeMembers<ReferralReader>;
    resolveGameMint?: (game: string) => string | null;
    batchSize?: number;
    sleep?: (milliseconds: number) => Promise<void>;
    gameTokens?: unknown[] | (() => Promise<unknown[]>);
  } = {},
) =>
  new FinanceLedgerService(
    fake<Connection>(connection),
    fake<TimbaProgram>({
      programId: PROGRAM,
      account: {
        gameToken: {
          all:
            typeof options.gameTokens === "function"
              ? options.gameTokens
              : async () => options.gameTokens ?? [],
        },
      },
    }),
    history.store,
    options.payer,
    options.referralReader ? fake<ReferralReader>(options.referralReader) : noReferrals,
    {
      batchSize: options.batchSize ?? 5,
      requestDelayMs: 0,
      sleep: options.sleep,
      now: () => 999_000,
      resolveGameMint: options.resolveGameMint,
    },
  );

export const singleTransaction = (transaction: unknown, blockTime: number | null = 150) => ({
  getSignaturesForAddress: async () => [{ signature: "sig-1", blockTime, slot: 7 }],
  getTransaction: async () => transaction,
});
