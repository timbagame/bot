import { inBatches } from "./concurrency";
import {
  backgroundRpc,
  foregroundRpc,
  noteRpcRateLimit,
  rpcCoolingDown,
  RpcRetryLaterError,
} from "./rpc-request-budget";
import {
  proveExpiredCreationAbsent,
  type ExpiredCreation,
  type RecoveryRpc,
  type CreationProofProgress,
} from "./game-creation-recovery";
import { mnemonicToSeed } from "bip39";
import { readProtectedSecretFile } from "./secrets";
import bs58 from "bs58";
import {
  assertIsFullySignedTransaction,
  assertIsTransactionWithinSizeLimit,
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Base64EncodedWireTransaction,
  type FullySignedTransaction,
  type Transaction as KitTransaction,
} from "@solana/kit";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  VersionedTransaction,
  asBlockhash,
  TransactionMessage,
  LAMPORTS_PER_SOL,
  SystemProgram,
  SendTransactionError,
  type SendOptions,
  type AccountInfo,
} from "#solana";
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  createSyncNativeInstruction,
  createCloseAccountInstruction,
  getAccount,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TokenAccountNotFoundError,
  TokenInvalidAccountOwnerError,
  unpackMint,
  unpackAccount,
  getPermanentDelegate,
  getTransferHook,
  getTransferFeeConfig,
  getNonTransferable,
  getDefaultAccountState,
  AccountState,
} from "#token";
import * as fs from "fs";
import * as path from "path";
import {
  WALLET_RATE_LIMIT_MS,
  WALLET_THROTTLE_MAX_KEYS,
  BLOCKCHAIN_TIME_CACHE_MS,
  BLOCKHASH_CACHE_DURATION,
  MAX_RETRIES,
  CONFIRMATION_TIMEOUT_MS,
  SIGNATURE_HISTORY_SEARCH_DELAY_MS,
  BLOCK_HEIGHT_CHECK_INTERVAL_MS,
  BLOCK_HEIGHT_EXPIRATION_GRACE,
  DROPPED_PROOF_READS,
  DROPPED_PROOF_READ_SPACING_MS,
  RECOVERY_FALLBACK_RETRY_MS,
  TRANSACTION_RESUBMIT_ATTEMPTS,
  SIGNATURE_POLL_INTERVAL_MS,
  REBROADCAST_INTERVAL_MS,
  PRIORITY_FEE_MIN_MICRO_LAMPORTS,
  PRIORITY_FEE_MAX_MICRO_LAMPORTS,
  PRIORITY_FEE_MAX_LAMPORTS,
  PRIORITY_FEE_ESTIMATE_TIMEOUT_MS,
  COMPUTE_UNIT_MARGIN,
  COMPUTE_BUDGET_OVERHEAD_UNITS,
  MAX_COMPUTE_UNIT_LIMIT,
  TOKEN_DISCOVERY_COOLDOWN_MS,
  WALLET_RPC_CACHE_TTL_MS,
  TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS,
} from "./constants";
import { formatAmount } from "./format-amount";
import { isMissingAccountError } from "./account-errors";
import { stringifyErrorDetail, transactionErrorText } from "./errors/parser";
import { TransactionOutcomeUnknownError } from "./errors/transaction-outcome";
import { WSOL_MINT } from "./token-registry";
import { resolveTokenMetadata } from "./token-metadata";
import { isMintDecimals } from "./token-decimals";
import { detectTokenProgram, type TokenProgramDetection } from "./token-programs";
import { createExpiringCache, type ExpiringCache } from "./expiring-cache";
import { TokenDatabase } from "./token-database";
import { TokenManager } from "./token-manager";
import {
  DEFAULT_MAINNET_ENDPOINT,
  MAINNET_GENESIS_HASH,
  RpcEndpointManager,
  isRetryableRpcError,
  parseRpcEndpointList,
  rpcProvider,
  type ActiveEndpointChange,
  type PinnedRpc,
} from "./rpc-endpoints";
import { createRebateAwareFetch } from "./helius-rebate-fetch";
import { sanitizeTokenSymbol } from "./token-display";
import { getVerifiedTokenMints } from "./verified-token-registry";

// Lightweight dependency handles for testability
type HttpFetch = (
  input: string,
  init?: any,
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<any>;
}>;

const KEYPAIR_CACHE_MAX_ENTRIES = 1024;
const KEYPAIR_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_OPERATOR_KEYPAIR_FILE = "operator-keypair.json";
const LEGACY_OPERATOR_KEYPAIR_FILE = "admin-keypair.json";

type KeypairCacheEntry = {
  keypair: Keypair;
  accessedAt: number;
};

export type KeypairCacheOptions = {
  capacity?: number;
  ttlMs?: number;
  timeNow?: () => number;
};

export type PreparedTransactionCallback = (signature: string) => void;

export { TransactionOutcomeUnknownError };

class KeypairCache {
  private readonly cache = new Map<string, KeypairCacheEntry>();

  constructor(
    private readonly capacity = KEYPAIR_CACHE_MAX_ENTRIES,
    private readonly ttlMs = KEYPAIR_CACHE_TTL_MS,
    private readonly timeNow = () => Date.now(),
  ) {}

  private now(): number {
    return this.timeNow();
  }

  get(key: string): Keypair | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }

    const current = this.now();
    if (current - entry.accessedAt > this.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }

    entry.accessedAt = current;
    this.cache.delete(key);
    this.cache.set(key, entry);

    return entry.keypair;
  }

  set(key: string, keypair: Keypair): void {
    const current = this.now();
    this.cache.delete(key);
    this.cache.set(key, { keypair, accessedAt: current });
    this.trim();
  }

  private trim(): void {
    for (const oldestKey of this.cache.keys()) {
      if (!(this.cache.size > this.capacity)) {
        break;
      }
      this.cache.delete(oldestKey);
    }
  }
}

type WalletDeps = {
  connection?: Connection;
  /** Used when `connection` is not given. Tests inject one with fake connections. */
  rpcEndpointManager?: RpcEndpointManager;
  fetch?: HttpFetch;
  timeNow?: () => number;
  tokenMetadataResolver?: (
    mint: string,
  ) =>
    | Promise<{ decimals: number; symbol?: string; name?: string } | null>
    | { decimals: number; symbol?: string; name?: string }
    | null;
  tokenDb?: TokenDatabase;
  sendGameTransaction?: (rpcUrl: string, txBase64: string) => Promise<string>;
};

const TOKEN_METADATA_CACHE_DURATION_MS = 5 * 60 * 1000;
// Name/symbol metadata (Metaplex account, Token-2022 extension, off-chain JSON) rarely
// changes; keep complete results for hours and retry incomplete ones sooner.
const FULL_TOKEN_METADATA_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const PARTIAL_TOKEN_METADATA_CACHE_TTL_MS = 10 * 60 * 1000;

type FullTokenMetadata = { decimals: number; symbol?: string; name?: string };

/** True when a known token already carries a display ticker, so metadata need not be loaded. */
const hasRealTicker = (token: KnownTokenDefinition | undefined, mint: string): boolean => {
  const ticker = token?.token_ticker?.trim().toUpperCase();
  if (!ticker || ticker === "UNKNOWN" || ticker === mint.toUpperCase()) {
    return false;
  }
  // TokenManager stores TOKEN_<MINT> when registration could not resolve a symbol.
  return !ticker.startsWith("TOKEN_");
};
const TOKEN_METADATA_LOOKUP_TIMEOUT_MS = 5_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Token metadata lookup timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type WalletTokenCensus = {
  /** True only after getParsedTokenAccountsByOwner ran for this fetch. */
  complete: boolean;
  /** On-chain mints with amount > 0 seen in this fetch, including unregistered. */
  heldMints: string[];
  /** Mints this fetch actually looked up (ATA plans and/or discovery). */
  scannedMints: string[];
};

export type WalletFetchOptions = {
  forceFresh?: boolean;
  allowStaleOnError?: boolean;
  cacheTtlMs?: number;
  onCensus?: (census: WalletTokenCensus) => void;
};

export type KnownTokenDefinition = {
  token_mint: string;
  token_ticker: string;
  decimals: number;
  token_program_id?: string | null;
};

export type WalletTokenBalance = {
  mint: string;
  ticker: string;
  balance: number;
  decimals: number;
  rawBalance: string;
  lamports: bigint;
  formattedBalance: string;
  decimalBalance: number;
  truncated?: boolean;
};

export type WalletBalancesSnapshot = {
  solBalance: number;
  nativeSolBalance: number;
  wsolBalance: number;
  tokenBalances: WalletTokenBalance[];
  knownTokens: KnownTokenDefinition[];
};

export type WalletTokenBalancePage = {
  tokenBalances: WalletTokenBalance[];
  page: number;
  pageCount: number;
  /** Every mint with amount > 0 from this owner scan, not just the page slice. */
  heldMints: string[];
  /** True when both token-program owner scans succeeded. */
  complete: boolean;
};

type ParsedTokenAccount = {
  mint: string;
  tokenAmount: { amount: string; decimals: number };
};

type AtaLookupPlan = {
  address: PublicKey;
  mint: string;
  programId: PublicKey;
  decimals: number;
};

type MetadataRecord = {
  decimals: number;
  symbol?: string;
  name?: string;
} | null;

type MetadataLoader = {
  load: (mint: string) => Promise<MetadataRecord>;
  prefetch: (mints: Iterable<string>) => Promise<void>;
};

// ================================
// UTILITY FUNCTIONS
// ================================

/** Resolves after `ms` milliseconds. */
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** True for a number that BigInt converts exactly. Number.isSafeInteger is false for other types. */
const isSafeIntegerNumber = (value: unknown): value is number => Number.isSafeInteger(value);

/** The slot in an RPC reply context, or undefined when the reply has no usable slot. */
function contextSlot(context: { slot?: unknown } | null | undefined): bigint | undefined {
  const slot = context?.slot;
  if (typeof slot === "bigint") return slot;
  return isSafeIntegerNumber(slot) ? BigInt(slot) : undefined;
}

/**
 * The endpoints of another provider than `own`. Two URLs on one provider (for example two
 * API keys, or two subdomains) share one backend and its history, so they are never
 * independent witnesses.
 */
function independentWitnesses(endpoints: string[], own: string): string[] {
  return endpoints.filter((endpoint) => rpcProvider(endpoint) !== rpcProvider(own));
}

function statusConfirmationCount(value: unknown): number | bigint | null {
  return typeof value === "bigint" || typeof value === "number" ? value : null;
}

const retryWithBackoff = async <T>(
  operation: () => Promise<T>,
  maxRetries: number = MAX_RETRIES,
  baseDelay: number = 1000,
): Promise<T> => {
  let lastError: any;
  for (const i of Array(maxRetries).keys()) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (i < maxRetries - 1) {
        await wait(baseDelay * Math.pow(2, i));
      }
    }
  }
  throw lastError;
};

// ================================
// WALLET MANAGER CLASS
// ================================

export class WalletManager {
  private static instance: WalletManager;
  private mnemonic: string;
  private connection: Connection;
  private rpcEndpointManager?: RpcEndpointManager;
  /** Set when the connection is the endpoint manager's failover proxy. */
  private pinOwnRpc?: () => PinnedRpc;
  private fetchFn: HttpFetch;
  private timeNow?: () => number;
  private tokenMetadataResolver?: (
    mint: string,
  ) => Promise<{ decimals: number } | null> | { decimals: number } | null;
  private operatorKeypair: Keypair | null = null;
  // Per-key rate limiting: one entry per wallet (or system resource), so one user's
  // reads or a background job never delay another user's requests.
  private readonly lastCallTimeByKey = new Map<string, number>();
  private blockchainTimeCache: { blockTime: number; fetchedAtMs: number } | null = null;
  private blockchainTimeInFlight: Promise<number> | null = null;
  private tokenDb: TokenDatabase;
  private sendGameTransaction: (rpcUrl: string, txBase64: string) => Promise<string>;

  // Simplified caching
  private keypairCache = new KeypairCache();
  private keypairDerivations = new Map<string, Promise<Keypair>>();
  private tokenMetadataCache: ExpiringCache<{
    decimals: number;
    symbol?: string;
    name?: string;
  }>;
  private blockhashCache: {
    blockhash: string;
    lastValidBlockHeight: number;
    timestamp: number;
  } | null = null;
  private pendingSignatures = new Map<
    string,
    {
      blockhash: string;
      lastValidBlockHeight: number;
      recordedAt: number;
      gameCreation?: boolean;
      /** Signed bytes (base64), resent while the transaction is pending. */
      wire?: string;
    }
  >();
  private lastTokenDiscoveryByUser = new Map<string, number>();
  private postTimeoutProbeBackoffMs = 2000;
  private postTimeoutProbeRetryDelayMs = 250;
  private postTimeoutProbeMaxAttempts = 3;
  private confirmationTimeoutMs = CONFIRMATION_TIMEOUT_MS;
  private signaturePollIntervalMs = SIGNATURE_POLL_INTERVAL_MS;
  private rebroadcastIntervalMs = REBROADCAST_INTERVAL_MS;
  private mintProgramCache = new Map<string, TokenProgramDetection | { missingUntil: number }>();
  private missingMintWarnings = new Map<string, number>();
  private nativeBalanceCache = createExpiringCache<number>(WALLET_RPC_CACHE_TTL_MS);
  private walletTokenBalanceCache =
    createExpiringCache<WalletTokenBalance[]>(WALLET_RPC_CACHE_TTL_MS);
  private walletCacheListeners = new Set<(telegramId: bigint | number | string) => void>();
  private fullTokenMetadataCache = createExpiringCache<FullTokenMetadata>(
    FULL_TOKEN_METADATA_CACHE_TTL_MS,
  );
  private fullTokenMetadataInFlight = new Map<string, Promise<FullTokenMetadata>>();

  public __test_setKeypairCacheConfig(config: KeypairCacheOptions = {}): void {
    this.keypairCache = new KeypairCache(
      config.capacity ?? KEYPAIR_CACHE_MAX_ENTRIES,
      config.ttlMs ?? KEYPAIR_CACHE_TTL_MS,
      config.timeNow ?? (() => Date.now()),
    );
  }

  private async probeTransactionAfterTimeout(
    signature: string,
  ): Promise<"found" | "failed" | "missing"> {
    const isRetryableProbeError = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error);
      const normalized = message.toLowerCase();
      return (
        normalized.includes("429") ||
        normalized.includes("too many requests") ||
        normalized.includes("rate limit") ||
        normalized.includes("timeout")
      );
    };
    // Attempt numbers 1..max. A bounded list keeps every loop finite.
    const probeAttempts = Array.from(
      { length: this.postTimeoutProbeMaxAttempts },
      (_, index) => index + 1,
    );

    for (const attempt of probeAttempts) {
      try {
        const tx = await this.connection.getTransaction(signature, {
          commitment: "confirmed",
        } as any);

        if (tx) {
          if (tx.meta?.err) {
            console.error(
              `❌ Post-timeout getTransaction reports failure for ${signature}:`,
              tx.meta.err,
            );
            return "failed";
          }

          console.log(`🔎 Post-timeout getTransaction found confirmed signature ${signature}`);
          return "found";
        }

        break;
      } catch (probeError: any) {
        const message = probeError instanceof Error ? probeError.message : String(probeError);

        if (!isRetryableProbeError(probeError) || attempt === this.postTimeoutProbeMaxAttempts) {
          console.warn(`⚠️ getTransaction probe for ${signature} failed: ${message}`);
          break;
        }

        console.warn(
          `⚠️ getTransaction probe for ${signature} failed (attempt ${attempt}): ${message}; retrying`,
        );
        await this.sleep(this.postTimeoutProbeRetryDelayMs);
      }
    }

    for (const attempt of probeAttempts) {
      try {
        const status = await this.connection.getSignatureStatus(signature, {
          searchTransactionHistory: true,
        });
        const value = status?.value;

        if (value) {
          if (value.err) {
            console.error(
              `❌ Post-timeout signature status reports failure for ${signature}:`,
              value.err,
            );
            return "failed";
          }

          const confirmation = value.confirmationStatus || "unknown";
          console.log(
            `🔎 Post-timeout signature status found ${signature} with status ${confirmation}`,
          );
          if (confirmation === "confirmed" || confirmation === "finalized") {
            return "found";
          }
        }

        break;
      } catch (statusError: any) {
        const message = statusError instanceof Error ? statusError.message : String(statusError);

        if (!isRetryableProbeError(statusError) || attempt === this.postTimeoutProbeMaxAttempts) {
          console.warn(`⚠️ getSignatureStatus probe for ${signature} failed: ${message}`);
          break;
        }

        console.warn(
          `⚠️ getSignatureStatus probe for ${signature} failed (attempt ${attempt}): ${message}; retrying`,
        );
        await this.sleep(this.postTimeoutProbeRetryDelayMs);
      }
    }

    return "missing";
  }

  /** The RPCs from SOLANA_NETWORK, with failover between them. */
  private static defaultRpcEndpointManager(): RpcEndpointManager {
    const endpoints = parseRpcEndpointList(process.env.SOLANA_NETWORK, {
      fallback: DEFAULT_MAINNET_ENDPOINT,
    });
    const rebateAwareFetch = createRebateAwareFetch(
      globalThis.fetch as typeof fetch,
      process.env.HELIUS_REBATE_ADDRESS,
    );
    return new RpcEndpointManager(endpoints, {
      commitment: "confirmed",
      connectionFactory: (endpoint, commitment) =>
        new Connection(endpoint, {
          commitment,
          fetch: rebateAwareFetch,
          ...(process.env["SOLANA_WS_ENDPOINT"]
            ? { wsEndpoint: process.env["SOLANA_WS_ENDPOINT"] }
            : {}),
        }),
      logger: console,
    });
  }

  private constructor(mnemonic: string, deps?: WalletDeps) {
    this.mnemonic = mnemonic;

    if (deps?.connection) {
      this.connection = deps.connection;
    } else {
      const manager = deps?.rpcEndpointManager ?? WalletManager.defaultRpcEndpointManager();
      this.rpcEndpointManager = manager;
      this.connection = manager.getConnection();
      this.pinOwnRpc = () => manager.pinActiveEndpoint();
    }
    this.fetchFn = deps?.fetch ?? (globalThis.fetch as any);
    this.timeNow = deps?.timeNow;
    this.tokenMetadataResolver = deps?.tokenMetadataResolver;
    this.tokenMetadataCache = createExpiringCache<{
      decimals: number;
      symbol?: string;
      name?: string;
    }>(TOKEN_METADATA_CACHE_DURATION_MS);
    this.tokenDb = deps?.tokenDb ?? TokenDatabase.getInstance();
    this.sendGameTransaction =
      deps?.sendGameTransaction ??
      (async (rpcUrl, txBase64) =>
        String(
          await createSolanaRpc(rpcUrl as `${string}://${string}`)
            .sendTransaction(txBase64 as Base64EncodedWireTransaction, {
              encoding: "base64",
              skipPreflight: false,
              preflightCommitment: "confirmed",
              maxRetries: 3n,
            })
            .send(),
        ));
  }

  public static getInstance(mnemonic: string, deps?: WalletDeps): WalletManager {
    if (!this.instance) {
      this.instance = new WalletManager(mnemonic, deps);
    } else if (deps?.tokenMetadataResolver) {
      this.instance.tokenMetadataResolver = deps.tokenMetadataResolver;
    }
    return this.instance;
  }

  // For tests: create a non-singleton instance with injected dependencies
  public static createForTest(mnemonic: string, deps: WalletDeps): WalletManager {
    return new WalletManager(mnemonic, deps);
  }

  // For tests: reset the singleton instance
  public static resetForTest(): void {
    WalletManager.instance = undefined as any;
  }

  private currentTimeMs(): number {
    return this.timeNow ? this.timeNow() : Date.now();
  }

  /**
   * Space RPC calls for the same key (a wallet address or a system resource) at
   * least WALLET_RATE_LIMIT_MS apart. Different keys never wait on each other.
   */
  private async throttle(key: string): Promise<void> {
    const now = this.currentTimeMs();
    const lastCallTime = this.lastCallTimeByKey.get(key) ?? 0;
    const timeToWait = WALLET_RATE_LIMIT_MS - (now - lastCallTime);
    // Without a wait, record the call before any await, so a concurrent call sees it.
    if (timeToWait > 0) {
      await this.sleep(timeToWait);
    }
    const calledAt = this.currentTimeMs();
    // Re-insert so the map stays ordered by last use, oldest first.
    this.lastCallTimeByKey.delete(key);
    this.lastCallTimeByKey.set(key, calledAt);
    if (this.lastCallTimeByKey.size > WALLET_THROTTLE_MAX_KEYS) {
      for (const [staleKey, staleAt] of this.lastCallTimeByKey) {
        if (calledAt - staleAt < WALLET_RATE_LIMIT_MS) break;
        this.lastCallTimeByKey.delete(staleKey);
      }
    }
  }

  private walletThrottleKey(address: PublicKey | string): string {
    // PublicKey.toString() returns the base58 address.
    return `wallet:${address.toString()}`;
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }
    await wait(ms);
  }

  private resolveOperatorKeypairPath(): string {
    const configuredPath =
      process.env.OPERATOR_KEYPAIR_PATH?.trim() || process.env.ADMIN_KEYPAIR_PATH?.trim();
    if (configuredPath) return configuredPath;

    const operatorPath = path.join(process.cwd(), DEFAULT_OPERATOR_KEYPAIR_FILE);
    if (fs.existsSync(operatorPath)) return operatorPath;

    return path.join(process.cwd(), LEGACY_OPERATOR_KEYPAIR_FILE);
  }

  private prunePendingSignatures(now: number = Date.now()): void {
    const expiryWindow = CONFIRMATION_TIMEOUT_MS * 2;
    for (const [sig, meta] of this.pendingSignatures) {
      if (now - meta.recordedAt > expiryWindow) {
        this.pendingSignatures.delete(sig);
      }
    }
  }

  private getUserCacheKey(telegramId: bigint | number | string): string {
    return String(telegramId);
  }

  private cloneWalletTokenBalances(balances: WalletTokenBalance[]): WalletTokenBalance[] {
    return balances.map((entry) => ({ ...entry }));
  }

  private notifyWalletCacheCleared(telegramId: bigint | number | string): void {
    for (const listener of this.walletCacheListeners) {
      try {
        listener(telegramId);
      } catch (error) {
        console.error("Error running wallet cache cleared listener:", error);
      }
    }
  }

  private applyProgramHintsToKnownTokens(
    knownTokens: Array<{
      token_mint: string;
      token_program_id?: string | null;
    }>,
  ): void {
    for (const token of knownTokens) {
      const detection = this.mintProgramCache.get(token.token_mint);
      if (detection && "programId" in detection) {
        token.token_program_id = detection.programId.toBase58();
      }
    }
  }

  private async resolveTokenProgram(mintKey: PublicKey): Promise<TokenProgramDetection | null> {
    const cacheKey = mintKey.toBase58();
    const cached = this.mintProgramCache.get(cacheKey);
    if (cached) {
      if ("programId" in cached) return cached;
      // An expired entry is replaced below with a new detection or a new missing marker.
      if ((this.timeNow?.() ?? Date.now()) < cached.missingUntil) return null;
    }

    const detection = await detectTokenProgram(this.connection, mintKey);
    if (!detection) {
      this.logMissingMintWarning(cacheKey);
      // A missing mint may appear after the provider catches up or the mint is created.
      this.mintProgramCache.set(cacheKey, {
        missingUntil: (this.timeNow?.() ?? Date.now()) + WALLET_RPC_CACHE_TTL_MS,
      });
      return null;
    }
    this.mintProgramCache.set(cacheKey, detection);
    return detection;
  }

  private logMissingMintWarning(mint: string): void {
    const now = this.timeNow?.() ?? Date.now();
    const lastWarned = this.missingMintWarnings.get(mint) ?? 0;
    if (now - lastWarned < TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS) {
      return;
    }
    this.missingMintWarnings.set(mint, now);
    console.warn(`⚠️ Unsupported token mint detected: ${mint}`);
  }

  private isMissingTokenAccountError(error: unknown): boolean {
    if (
      error instanceof TokenAccountNotFoundError ||
      error instanceof TokenInvalidAccountOwnerError
    ) {
      return true;
    }

    if (error && typeof error === "object" && "message" in error) {
      const message = (error as { message?: unknown }).message;
      return typeof message === "string" && message.includes("could not find account");
    }

    return false;
  }

  // ================================
  // PUBLIC METHODS
  // ================================

  public async getKeyPair(index: bigint): Promise<Keypair> {
    if (index === 0n) {
      throw new Error(
        "Missing Telegram id while deriving wallet, refusing to use fallback index 0",
      );
    }
    const cacheKey = index.toString();
    const cached = this.keypairCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    // PBKDF2 (2048 rounds) runs asynchronously so a cold derivation does not block
    // the event loop; concurrent requests for the same user share one derivation.
    let pending = this.keypairDerivations.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const seed = await mnemonicToSeed(this.mnemonic, cacheKey);
        const keypair = await Keypair.fromSeed(seed.subarray(0, 32));
        const concurrent = this.keypairCache.get(cacheKey);
        if (concurrent) return concurrent;
        this.keypairCache.set(cacheKey, keypair);
        return keypair;
      })().finally(() => {
        this.keypairDerivations.delete(cacheKey);
      });
      this.keypairDerivations.set(cacheKey, pending);
    }
    return pending;
  }

  public async getOperatorKeypair(): Promise<Keypair> {
    if (this.operatorKeypair) return this.operatorKeypair;

    const keypairPath = this.resolveOperatorKeypairPath();
    try {
      const keypairData = JSON.parse(readProtectedSecretFile(keypairPath, "Operator keypair"));
      const keypair = await Keypair.fromSecretKey(new Uint8Array(keypairData));
      this.operatorKeypair ??= keypair;
      return this.operatorKeypair;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("Operator keypair file not found at " + keypairPath, { cause: error });
      }
      throw new Error(
        "Failed to load operator keypair. Set OPERATOR_KEYPAIR_PATH or provide operator-keypair.json.",
        { cause: error },
      );
    }
  }

  public async getPublicKey(telegramId: bigint): Promise<PublicKey> {
    return (await this.getKeyPair(telegramId)).publicKey;
  }

  public getConnection(): Connection {
    return this.connection;
  }

  public onRpcEndpointChange(
    listener: (change: ActiveEndpointChange) => void | Promise<void>,
  ): () => void {
    if (!this.rpcEndpointManager) {
      console.warn("RPC endpoint manager is not available; listener registration ignored.");
      return () => {};
    }

    return this.rpcEndpointManager.onActiveEndpointChange(listener);
  }

  // ================================
  // BALANCE METHODS
  // ================================

  public async getBalance(telegramId: bigint, options: WalletFetchOptions = {}): Promise<number> {
    const { forceFresh = false, allowStaleOnError = false, cacheTtlMs } = options;
    const cacheKey = this.getUserCacheKey(telegramId);

    if (!forceFresh) {
      const cached = this.nativeBalanceCache.get(cacheKey);
      if (typeof cached === "number") {
        return cached;
      }
    }

    const pubkey = await this.getPublicKey(telegramId);
    await this.throttle(this.walletThrottleKey(pubkey));

    try {
      const lamports = Number(await this.connection.getBalance(pubkey));
      this.nativeBalanceCache.setWithTTL(cacheKey, lamports, cacheTtlMs);
      return lamports;
    } catch (error) {
      if (!forceFresh && allowStaleOnError) {
        const stale = this.nativeBalanceCache.peek(cacheKey);
        if (typeof stale === "number") {
          console.warn(
            `⚠️ Using stale SOL balance for ${pubkey.toBase58()} after RPC error:`,
            error,
          );
          return stale;
        }
      }

      throw error;
    }
  }

  public async getTokenBalance(
    telegramId: bigint,
    tokenMint: string,
    options: { createIfMissing?: boolean; throwOnError?: boolean } = {},
  ): Promise<number> {
    const pubkey = await this.getPublicKey(telegramId);
    await this.throttle(this.walletThrottleKey(pubkey));
    const mintPubkey = new PublicKey(tokenMint);
    const programDetection = await this.resolveTokenProgram(mintPubkey);
    if (!programDetection) {
      return 0;
    }
    const { programId } = programDetection;
    const ata = await getAssociatedTokenAddress(mintPubkey, pubkey, false, programId);

    try {
      const account = await getAccount(this.connection, ata, "confirmed", programId);
      return Number(account.amount);
    } catch (error: unknown) {
      if (this.isMissingTokenAccountError(error)) {
        console.log(`Token account ${ata.toBase58()} not found for user ${pubkey.toBase58()}`);

        if (options.createIfMissing) {
          console.log(`Attempting to create token account ${ata.toBase58()} automatically...`);

          const payer = await this.getKeyPair(telegramId);

          try {
            const refreshedDetection = await this.resolveTokenProgram(mintPubkey);
            if (!refreshedDetection) {
              return 0;
            }
            const { programId: refreshedProgramId } = refreshedDetection;
            const { instructions } = await this.findOrCreateAssociatedTokenAccount(
              pubkey,
              mintPubkey,
              payer,
              refreshedProgramId,
            );

            if (instructions.length === 0) {
              const refreshed = await getAccount(
                this.connection,
                ata,
                "confirmed",
                refreshedProgramId,
              );
              return Number(refreshed.amount);
            }

            console.log(
              `🆕 Creating token account ${ata.toBase58()} for user ${pubkey.toBase58()}`,
            );
            const signature = await this.sendTransaction(instructions, [payer]);
            await this.confirmTransaction(signature);

            const createdAccount = await getAccount(
              this.connection,
              ata,
              "confirmed",
              refreshedProgramId,
            );
            return Number(createdAccount.amount);
          } catch (creationError) {
            console.error(
              `Error creating token account ${ata.toBase58()} for user ${pubkey.toBase58()}:`,
              creationError,
            );
          }
        }
      } else {
        console.error(`Error getting token balance for ${pubkey.toBase58()}:`, error);
        if (options.throwOnError) throw error;
      }
      return 0;
    }
  }

  /** Load non-zero wallet balances, using locally known tokens as metadata hints. */
  public async getAllWalletTokenBalances(
    telegramId: bigint,
    knownTokens: KnownTokenDefinition[],
    options: WalletFetchOptions = {},
  ): Promise<WalletTokenBalance[]> {
    const { forceFresh = false, allowStaleOnError = false, cacheTtlMs } = options;
    const cacheKey = this.getUserCacheKey(telegramId);

    if (!forceFresh) {
      const cached = this.walletTokenBalanceCache.get(cacheKey);
      if (cached) {
        this.applyProgramHintsToKnownTokens(knownTokens);
        return this.cloneWalletTokenBalances(cached);
      }
    }

    const pubkey = await this.getPublicKey(telegramId);
    await this.throttle(this.walletThrottleKey(pubkey));

    const reportCensus = (census: WalletTokenCensus) => {
      options.onCensus?.(census);
    };

    if (knownTokens.length === 0) {
      reportCensus({ complete: false, heldMints: [], scannedMints: [] });
      return [];
    }

    try {
      console.log(
        `🔍 Getting token accounts for user: ${telegramId}, pubkey: ${pubkey.toBase58()}`,
      );

      const knownTokensMap = new Map(knownTokens.map((token) => [token.token_mint, token]));
      const seenAccounts = new Set<string>();
      const metadataPrefetchMints = new Set<string>();
      const parsedAccounts: ParsedTokenAccount[] = [];
      const scannedMints = new Set<string>();

      const ataLookup = await this.buildAtaLookupForKnownTokens(
        pubkey,
        knownTokens,
        knownTokensMap,
      );
      const ataResult = await this.loadKnownTokenAccounts(ataLookup, seenAccounts);
      ataResult.metadataPrefetchMints.forEach((mint) => metadataPrefetchMints.add(mint));
      parsedAccounts.push(...ataResult.accounts);

      const discoveryResult = await this.discoverAdditionalTokenAccounts(
        pubkey,
        telegramId,
        parsedAccounts.length,
        seenAccounts,
      );
      discoveryResult.metadataPrefetchMints.forEach((mint) => metadataPrefetchMints.add(mint));
      parsedAccounts.push(...discoveryResult.accounts);
      // Discovery returns no accounts when it did not run.
      for (const account of discoveryResult.accounts) {
        scannedMints.add(account.mint);
      }

      const heldMints: string[] = [];
      for (const account of parsedAccounts) {
        const lamports = this.parseLamports(account.tokenAmount.amount, account.mint) ?? 0n;
        if (lamports > 0n) {
          heldMints.push(account.mint);
        }
      }

      const census: WalletTokenCensus = {
        complete: discoveryResult.ran,
        heldMints,
        scannedMints: [...scannedMints],
      };

      if (parsedAccounts.length === 0) {
        console.log(`❌ No token accounts found for user ${telegramId}`);
        reportCensus(census);
        return [];
      }

      const metadataLoader = this.createMetadataLoader();
      await metadataLoader.prefetch(
        [...metadataPrefetchMints].filter(
          (mint) => mint !== WSOL_MINT && !hasRealTicker(knownTokensMap.get(mint), mint),
        ),
      );

      const results: WalletTokenBalance[] = [];
      for (const account of parsedAccounts) {
        try {
          const entry = await this.processParsedTokenAccount({
            account,
            knownTokensMap,
            metadataLoader,
          });
          if (entry) results.push(entry);
        } catch (accountError) {
          console.warn(`Skipping unreadable token account for mint ${account.mint}`, accountError);
        }
      }

      results.sort((a, b) => a.ticker.localeCompare(b.ticker));
      this.walletTokenBalanceCache.setWithTTL(
        cacheKey,
        this.cloneWalletTokenBalances(results),
        cacheTtlMs,
      );
      reportCensus(census);
      return results;
    } catch (error: any) {
      if (
        error?.message?.includes("could not find account") ||
        error?.message?.includes("Invalid param")
      ) {
        console.log(`No token accounts found for user ${pubkey.toBase58()}`);
        reportCensus({ complete: false, heldMints: [], scannedMints: [] });
        return [];
      }

      if (!forceFresh && allowStaleOnError) {
        const stale = this.walletTokenBalanceCache.peek(cacheKey);
        if (stale) {
          console.warn(
            `⚠️ Using stale token balances for ${pubkey.toBase58()} after RPC error:`,
            error,
          );
          this.applyProgramHintsToKnownTokens(knownTokens);
          reportCensus({
            complete: false,
            heldMints: stale.filter((token) => token.decimalBalance > 0).map((token) => token.mint),
            scannedMints: stale.map((token) => token.mint),
          });
          return this.cloneWalletTokenBalances(stale);
        }
      }

      console.error(`Error getting all token balances for ${pubkey.toBase58()}:`, error);
      reportCensus({ complete: false, heldMints: [], scannedMints: [] });
      return [];
    }
  }

  public async getWalletTokenBalancePage(
    telegramId: bigint,
    knownTokens: KnownTokenDefinition[],
    requestedPage: number,
    pageSize: number,
  ): Promise<WalletTokenBalancePage> {
    const owner = await this.getPublicKey(telegramId);
    await this.throttle(this.walletThrottleKey(owner));
    const [splAccounts, token2022Accounts] = await Promise.all([
      this.connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }),
      this.connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM_ID }),
    ]);

    const balancesByMint = new Map<string, { mint: string; amount: bigint; decimals: number }>();
    for (const account of [...splAccounts.value, ...token2022Accounts.value]) {
      try {
        // A missing field throws here and the catch below skips the account.
        const { mint: rawMint, tokenAmount } = account.account.data.parsed.info;
        const mint = String(rawMint);
        const amountRaw = tokenAmount.amount;
        const decimals = tokenAmount.decimals;
        new PublicKey(mint);
        if (
          typeof amountRaw !== "string" ||
          !Number.isInteger(decimals) ||
          decimals < 0 ||
          decimals > 255
        ) {
          continue;
        }
        const amount = BigInt(amountRaw);
        if (amount <= 0n) continue;

        const existing = balancesByMint.get(mint);
        if (existing && existing.decimals === decimals) {
          existing.amount += amount;
        } else if (!existing) {
          balancesByMint.set(mint, { mint, amount, decimals });
        }
      } catch {
        // Ignore malformed accounts without failing the rest of the wallet.
      }
    }

    const knownByMint = new Map(knownTokens.map((token) => [token.token_mint, token]));
    const verifiedMints = getVerifiedTokenMints();
    const rawBalances = [...balancesByMint.values()].sort((left, right) => {
      const recognitionDelta =
        Number(verifiedMints.has(right.mint)) - Number(verifiedMints.has(left.mint));
      const leftTicker = knownByMint.get(left.mint)?.token_ticker ?? left.mint;
      const rightTicker = knownByMint.get(right.mint)?.token_ticker ?? right.mint;
      return (
        recognitionDelta ||
        leftTicker.localeCompare(rightTicker) ||
        left.mint.localeCompare(right.mint)
      );
    });

    const normalizedPageSize = Math.max(1, Math.min(20, Math.trunc(pageSize)));
    const pageCount = Math.max(1, Math.ceil(rawBalances.length / normalizedPageSize));
    const page = Math.min(Math.max(0, Math.trunc(requestedPage)), pageCount - 1);
    const selected = rawBalances.slice(page * normalizedPageSize, (page + 1) * normalizedPageSize);
    const metadataLoader = this.createMetadataLoader();
    await metadataLoader.prefetch(
      selected
        .map((entry) => entry.mint)
        .filter((mint) => mint !== WSOL_MINT && !hasRealTicker(knownByMint.get(mint), mint)),
    );

    const tokenBalances: WalletTokenBalance[] = [];
    for (const entry of selected) {
      try {
        const known = knownByMint.get(entry.mint) ?? {
          token_mint: entry.mint,
          token_ticker: entry.mint,
          decimals: entry.decimals,
        };
        const balance = await this.buildWalletTokenBalanceEntry(
          entry.mint,
          { amount: entry.amount.toString(), decimals: entry.decimals },
          entry.amount,
          known,
          metadataLoader,
        );
        tokenBalances.push(balance);
      } catch (error) {
        console.warn(`Skipping unreadable wallet token ${entry.mint}`, error);
      }
    }

    return {
      tokenBalances,
      page,
      pageCount,
      heldMints: rawBalances.map((entry) => entry.mint),
      complete: true,
    };
  }

  private async buildAtaLookupForKnownTokens(
    pubkey: PublicKey,
    knownTokens: KnownTokenDefinition[],
    knownTokensMap: Map<string, KnownTokenDefinition>,
  ): Promise<Map<string, AtaLookupPlan>> {
    const lookup = new Map<string, AtaLookupPlan>();
    const plans = await Promise.all(
      knownTokens.map(async (token) => {
        try {
          const mintKey = new PublicKey(token.token_mint);
          const hintedProgram = token.token_program_id;
          let programDetection: TokenProgramDetection | null;

          if (hintedProgram) {
            const hintedId = new PublicKey(hintedProgram);
            programDetection = {
              programId: hintedId,
              isToken2022: hintedId.equals(TOKEN_2022_PROGRAM_ID),
            };
            this.mintProgramCache.set(mintKey.toBase58(), programDetection);
          } else {
            programDetection = await this.resolveTokenProgram(mintKey);
            if (!programDetection) {
              return null;
            }
            try {
              this.tokenDb.setTokenProgramId(
                token.token_mint,
                programDetection.programId.toBase58(),
              );
            } catch (programPersistError) {
              console.error(
                `Failed to persist token program for ${token.token_mint}:`,
                programPersistError,
              );
            }
            // The map is built from knownTokens, so its entry is this token unless a mint repeats.
            const mapEntry = knownTokensMap.get(token.token_mint) ?? token;
            mapEntry.token_program_id = programDetection.programId.toBase58();
            token.token_program_id = programDetection.programId.toBase58();
          }

          const ata = await getAssociatedTokenAddress(
            mintKey,
            pubkey,
            false,
            programDetection.programId,
          );

          return {
            address: ata,
            mint: token.token_mint,
            programId: programDetection.programId,
            decimals: token.decimals,
          } satisfies AtaLookupPlan;
        } catch (error) {
          console.error(
            `❌ Failed to derive associated token address for ${token.token_mint}:`,
            error,
          );
          return null;
        }
      }),
    );

    for (const plan of plans) {
      if (!plan) {
        continue;
      }
      lookup.set(plan.address.toBase58(), plan);
    }

    return lookup;
  }

  private async loadKnownTokenAccounts(
    ataLookup: Map<string, AtaLookupPlan>,
    seenAccounts: Set<string>,
  ): Promise<{
    accounts: ParsedTokenAccount[];
    metadataPrefetchMints: Set<string>;
  }> {
    const accounts: ParsedTokenAccount[] = [];
    const metadataPrefetchMints = new Set<string>();
    const ataEntries = Array.from(ataLookup.values());
    let fetchedAtaAccounts = 0;

    if (ataEntries.length === 0) {
      return { accounts, metadataPrefetchMints };
    }

    const CHUNK_SIZE = 100;
    for (const chunk of inBatches(ataEntries, CHUNK_SIZE)) {
      const infos = await this.connection.getMultipleAccountsInfo(
        chunk.map((item) => item.address),
      );

      infos.forEach((info, index) => {
        const lookup = chunk[index];
        if (!info || !lookup) {
          return;
        }

        try {
          const account = unpackAccount(
            lookup.address,
            info as unknown as AccountInfo<Uint8Array>,
            lookup.programId,
          );
          const amount = account.amount ?? 0n;
          accounts.push({
            mint: lookup.mint,
            tokenAmount: {
              amount: amount.toString(),
              decimals: lookup.decimals,
            },
          });

          if (amount > 0n) {
            metadataPrefetchMints.add(lookup.mint);
          }

          seenAccounts.add(lookup.address.toBase58());
          fetchedAtaAccounts += 1;
        } catch (error) {
          if (
            !(error instanceof TokenAccountNotFoundError) &&
            !(error instanceof TokenInvalidAccountOwnerError)
          ) {
            console.error(`❌ Error unpacking token account ${lookup.address.toBase58()}:`, error);
          }
        }
      });
    }

    console.log(`📦 Loaded ${fetchedAtaAccounts} known token accounts via ATA lookups`);

    return { accounts, metadataPrefetchMints };
  }

  private async discoverAdditionalTokenAccounts(
    pubkey: PublicKey,
    telegramId: bigint,
    existingAccountCount: number,
    seenAccounts: Set<string>,
  ): Promise<{
    accounts: ParsedTokenAccount[];
    metadataPrefetchMints: Set<string>;
    ran: boolean;
  }> {
    const now = this.timeNow?.() ?? Date.now();
    const discoveryKey = telegramId.toString();
    const lastDiscovery = this.lastTokenDiscoveryByUser.get(discoveryKey) ?? 0;
    const forceDiscovery = existingAccountCount === 0;
    const shouldDiscover = forceDiscovery || now - lastDiscovery >= TOKEN_DISCOVERY_COOLDOWN_MS;

    if (!shouldDiscover) {
      console.log(`⏭️ Skipping token discovery (cooldown ${TOKEN_DISCOVERY_COOLDOWN_MS}ms active)`);
      return { accounts: [], metadataPrefetchMints: new Set<string>(), ran: false };
    }

    const [splTokenAccounts, token2022Accounts] = await Promise.all([
      this.connection.getParsedTokenAccountsByOwner(pubkey, {
        programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
      }),
      this.connection.getParsedTokenAccountsByOwner(pubkey, {
        programId: new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
      }),
    ]);

    this.lastTokenDiscoveryByUser.set(discoveryKey, now);

    const allTokenAccounts = [
      ...(splTokenAccounts.value || []),
      ...(token2022Accounts.value || []),
    ];

    console.log(
      `📡 Token discovery fetched ${
        splTokenAccounts.value?.length || 0
      } SPL and ${token2022Accounts.value?.length || 0} Token-2022 accounts (${allTokenAccounts.length} total)`,
    );

    const accounts: ParsedTokenAccount[] = [];
    const metadataPrefetchMints = new Set<string>();

    for (const accountInfo of allTokenAccounts) {
      const accountPubkey = accountInfo.pubkey?.toBase58?.();
      if (accountPubkey) {
        if (seenAccounts.has(accountPubkey)) {
          continue;
        }
        seenAccounts.add(accountPubkey);
      }

      try {
        const parsedData = accountInfo.account.data.parsed;
        const tokenAmount = parsedData.info.tokenAmount;
        const mint = parsedData.info.mint;
        if (
          typeof mint !== "string" ||
          typeof tokenAmount?.amount !== "string" ||
          !Number.isInteger(tokenAmount.decimals) ||
          tokenAmount.decimals < 0 ||
          tokenAmount.decimals > 255
        ) {
          console.warn(`Skipping malformed token account for user ${telegramId}`);
          continue;
        }
        try {
          new PublicKey(mint);
        } catch {
          console.warn(`Skipping token account with invalid mint for user ${telegramId}`);
          continue;
        }
        const lamports = this.parseLamports(tokenAmount.amount, mint);
        if (lamports === null) {
          continue;
        }

        accounts.push({ mint, tokenAmount });
        if (lamports > 0n) {
          metadataPrefetchMints.add(mint);
        }
      } catch (error) {
        console.error(`❌ Error parsing token account for user ${telegramId}:`, error);
      }
    }

    return { accounts, metadataPrefetchMints, ran: true };
  }

  private createMetadataLoader(): MetadataLoader {
    const metadataCache = new Map<string, MetadataRecord>();
    const metadataPromises = new Map<string, Promise<MetadataRecord>>();

    const load = async (mint: string): Promise<MetadataRecord> => {
      if (metadataCache.has(mint)) {
        return metadataCache.get(mint) ?? null;
      }

      if (!metadataPromises.has(mint)) {
        const promise = withTimeout(
          this.getFullTokenMetadata(mint),
          TOKEN_METADATA_LOOKUP_TIMEOUT_MS,
        )
          .then((metadata) => {
            metadataCache.set(mint, metadata ?? null);
            return metadata ?? null;
          })
          .catch((metadataError) => {
            // Only a successful lookup writes the cache, so a failure leaves nothing to remove.
            console.error(`❌ Error fetching metadata for ${mint}:`, metadataError);
            return null;
          })
          .finally(() => {
            metadataPromises.delete(mint);
          });
        metadataPromises.set(mint, promise);
      }

      return metadataPromises.get(mint)!;
    };

    const prefetch = async (mints: Iterable<string>) => {
      const uniqueMints = Array.from(new Set(mints)).slice(0, 64);
      for (const batch of inBatches(uniqueMints, 8)) {
        await Promise.all(batch.map((mint) => load(mint)));
      }
    };

    return { load, prefetch };
  }

  private parseLamports(rawAmount: string, mint: string): bigint | null {
    try {
      return BigInt(rawAmount);
    } catch (error) {
      console.error(`❌ Invalid lamport amount for ${mint}: ${rawAmount}`, error);
      return null;
    }
  }

  private async autoRegisterTokenForBalance(
    mint: string,
    knownTokensMap: Map<string, KnownTokenDefinition>,
    metadataLoader: MetadataLoader,
  ): Promise<void> {
    console.log(`🔄 Auto-registering unknown token with balance: ${mint}`);
    try {
      const tokenManager = TokenManager.getInstance();
      const registration = await tokenManager.registerTokenIfNeeded({
        mint,
        source: "wallet:auto",
        metadataResolvers: [
          async () => {
            const metadata = await metadataLoader.load(mint);
            return metadata;
          },
        ],
      });

      if (!registration.token) {
        console.log(`❌ Failed to auto-register: ${registration.resolvedTicker ?? mint}`);
        return;
      }

      knownTokensMap.set(mint, {
        token_mint: registration.token.token_mint,
        token_ticker: registration.token.token_ticker,
        decimals: registration.token.decimals,
        token_program_id: registration.token.token_program_id ?? null,
      });
    } catch (error) {
      console.error(`❌ Error auto-registering token ${mint}:`, error);
    }
  }

  private async processParsedTokenAccount({
    account,
    knownTokensMap,
    metadataLoader,
  }: {
    account: ParsedTokenAccount;
    knownTokensMap: Map<string, KnownTokenDefinition>;
    metadataLoader: MetadataLoader;
  }): Promise<WalletTokenBalance | null> {
    const { mint, tokenAmount } = account;
    const lamports = this.parseLamports(tokenAmount.amount, mint) ?? 0n;
    if (lamports <= 0n) {
      return null;
    }

    let knownToken = knownTokensMap.get(mint);
    if (!knownToken) {
      await this.autoRegisterTokenForBalance(mint, knownTokensMap, metadataLoader);
      knownToken = knownTokensMap.get(mint);
    }

    if (!knownToken) {
      return null;
    }

    return this.buildWalletTokenBalanceEntry(
      mint,
      tokenAmount,
      lamports,
      knownToken,
      metadataLoader,
    );
  }

  private async buildWalletTokenBalanceEntry(
    mint: string,
    tokenAmount: { amount: string; decimals: number },
    lamports: bigint,
    knownToken: KnownTokenDefinition,
    metadataLoader: MetadataLoader,
  ): Promise<WalletTokenBalance> {
    const formattedBalance = this.formatTokenBalance(lamports, tokenAmount.decimals);
    const decimalBalance = Number.parseFloat(
      formatAmount(lamports, tokenAmount.decimals, {
        maxFractionDigits: Math.min(tokenAmount.decimals, 12),
      }),
    );

    let balanceNumber: number;
    let truncated = false;
    if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) {
      balanceNumber = Number.MAX_SAFE_INTEGER;
      truncated = true;
      console.warn(
        `⚠️ Token ${mint} balance ${lamports.toString()} exceeds JS safe integer; clamping numeric balance`,
      );
    } else {
      balanceNumber = Number(lamports);
    }

    let finalTicker = knownToken.token_ticker;
    if (mint === WSOL_MINT) {
      finalTicker = "WSOL";
    } else if (!hasRealTicker(knownToken, mint)) {
      // Only tokens without a usable ticker need their metadata loaded.
      const metadata = await metadataLoader.load(mint);
      if (metadata?.symbol && metadata.symbol !== "UNKNOWN") {
        finalTicker = sanitizeTokenSymbol(metadata.symbol, mint);
      }
    }

    return {
      mint,
      ticker: finalTicker,
      balance: balanceNumber,
      decimals: tokenAmount.decimals,
      rawBalance: tokenAmount.amount,
      lamports,
      formattedBalance,
      decimalBalance: Number.isFinite(decimalBalance) ? decimalBalance : 0,
      truncated,
    };
  }

  /**
   * Get full token metadata including symbol and name
   */
  public peekCachedNativeBalance(telegramId: bigint): number | undefined {
    return this.nativeBalanceCache.peek(this.getUserCacheKey(telegramId));
  }

  public peekCachedWalletTokenBalances(telegramId: bigint): WalletTokenBalance[] | undefined {
    const cached = this.walletTokenBalanceCache.peek(this.getUserCacheKey(telegramId));
    return cached ? this.cloneWalletTokenBalances(cached) : undefined;
  }

  public setCachedNativeBalance(telegramId: bigint, lamports: number, ttlMs?: number): void {
    this.nativeBalanceCache.setWithTTL(this.getUserCacheKey(telegramId), lamports, ttlMs);
  }

  public setCachedWalletTokenBalances(
    telegramId: bigint,
    balances: WalletTokenBalance[],
    ttlMs?: number,
  ): void {
    this.walletTokenBalanceCache.setWithTTL(
      this.getUserCacheKey(telegramId),
      this.cloneWalletTokenBalances(balances),
      ttlMs,
    );
  }

  public onWalletCacheCleared(
    listener: (telegramId: bigint | number | string) => void,
  ): () => void {
    this.walletCacheListeners.add(listener);
    return () => {
      this.walletCacheListeners.delete(listener);
    };
  }

  public clearCachedWalletData(telegramId: bigint | number | string): void {
    const cacheKey = this.getUserCacheKey(telegramId);
    this.nativeBalanceCache.delete(cacheKey);
    this.walletTokenBalanceCache.delete(cacheKey);
    this.notifyWalletCacheCleared(telegramId);
  }

  public async getFullTokenMetadata(tokenMint: string): Promise<FullTokenMetadata> {
    const cached = this.fullTokenMetadataCache.get(tokenMint);
    if (cached) {
      return { ...cached };
    }

    let pending = this.fullTokenMetadataInFlight.get(tokenMint);
    if (!pending) {
      pending = this.loadFullTokenMetadata(tokenMint)
        .then((metadata) => {
          this.fullTokenMetadataCache.setWithTTL(
            tokenMint,
            metadata,
            metadata.symbol
              ? FULL_TOKEN_METADATA_CACHE_TTL_MS
              : PARTIAL_TOKEN_METADATA_CACHE_TTL_MS,
          );
          return metadata;
        })
        .finally(() => {
          this.fullTokenMetadataInFlight.delete(tokenMint);
        });
      this.fullTokenMetadataInFlight.set(tokenMint, pending);
    }
    return { ...(await pending) };
  }

  private async loadFullTokenMetadata(tokenMint: string): Promise<FullTokenMetadata> {
    // resolveTokenMetadata keeps the first result, and getTokenMetadata has its own cache.
    const getDecimals = async (): Promise<number> =>
      (await this.getTokenMetadata(tokenMint)).decimals;

    const fetchImpl = this.fetchFn
      ? async (input: RequestInfo | URL, init?: RequestInit) =>
          (await this.fetchFn(
            typeof input === "string" ? input : input.toString(),
            init,
          )) as unknown as Response
      : undefined;

    return await resolveTokenMetadata({
      connection: this.connection,
      mintAddress: tokenMint,
      fetch: fetchImpl,
      getDecimals,
      defaultDecimals: 0,
    });
  }

  public async getTokenTransferSafety(
    tokenMint: string,
  ): Promise<{ warnings: string[]; blockedReason?: string }> {
    const mint = new PublicKey(tokenMint);
    const detection = await this.resolveTokenProgram(mint);
    if (!detection?.isToken2022) return { warnings: [] };

    const accountInfo = await this.connection.getAccountInfo(mint, "confirmed");
    if (!accountInfo || !accountInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) {
      throw new Error("Invalid Token-2022 mint account");
    }

    return this.inspectTokenTransferSafety(unpackMint(mint, accountInfo, TOKEN_2022_PROGRAM_ID));
  }

  private inspectTokenTransferSafety(mintState: ReturnType<typeof unpackMint>): {
    warnings: string[];
    blockedReason?: string;
  } {
    const warnings: string[] = [];
    if (getPermanentDelegate(mintState)) {
      warnings.push("This token has a permanent delegate that can transfer or burn balances.");
    }
    if (getTransferHook(mintState)) {
      return {
        warnings,
        blockedReason: "Transfers for this token use a hook that the wallet does not support.",
      };
    }
    const transferFee = getTransferFeeConfig(mintState);
    if (transferFee?.newerTransferFee.transferFeeBasisPoints) {
      const percent = transferFee.newerTransferFee.transferFeeBasisPoints / 100;
      warnings.push(`This token charges a transfer fee of up to ${percent}%.`);
    }
    if (getNonTransferable(mintState)) {
      return { warnings, blockedReason: "This token is non-transferable." };
    }
    if (getDefaultAccountState(mintState)?.state === AccountState.Frozen) {
      warnings.push("New accounts for this token are frozen by default.");
    }
    return { warnings };
  }

  public async getTokenTransferWarnings(tokenMint: string): Promise<string[]> {
    return (await this.getTokenTransferSafety(tokenMint)).warnings;
  }

  private async readTokenTransferMint(mint: PublicKey) {
    await this.throttle(`mint:${mint.toBase58()}`);
    const account = await this.connection.getAccountInfo(mint, "confirmed");
    if (!account) throw new Error(`Token mint ${mint.toBase58()} was not found`);
    const detection = await detectTokenProgram(this.connection, mint, account);
    const state = unpackMint(mint, account, detection.programId);
    if (!state.isInitialized || !isMintDecimals(state.decimals)) {
      throw new Error("Invalid token mint account");
    }
    return { detection, state, decimals: state.decimals };
  }

  /** Read the mint account itself. Profile metadata and balance snapshots can report another scale. */
  public async reviewTokenTransfer(
    tokenMint: string,
  ): Promise<{ decimals: number; warnings: string[]; blockedReason?: string }> {
    const { detection, state, decimals } = await this.readTokenTransferMint(
      new PublicKey(tokenMint),
    );
    const safety = detection.isToken2022
      ? this.inspectTokenTransferSafety(state)
      : { warnings: [] };
    return { decimals, ...safety };
  }

  public async getTokenMetadata(
    tokenMint: string,
  ): Promise<{ decimals: number; symbol?: string; name?: string }> {
    const cached = this.tokenMetadataCache.get(tokenMint);
    if (cached !== undefined) {
      return cached;
    }

    const resolveLocally = async (): Promise<{
      decimals: number;
      symbol?: string;
      name?: string;
    } | null> => {
      if (!this.tokenMetadataResolver) {
        return null;
      }
      try {
        const result = await this.tokenMetadataResolver(tokenMint);
        if (result && isMintDecimals(result.decimals)) {
          this.tokenMetadataCache.setWithTTL(tokenMint, result);
          return result;
        }
      } catch (resolverError) {
        console.warn(`Token metadata resolver failed for ${tokenMint}:`, resolverError);
      }
      return null;
    };

    const locallyResolved = await resolveLocally();
    if (locallyResolved !== null) {
      return locallyResolved;
    }

    try {
      const metadata = await resolveTokenMetadata({
        connection: this.connection,
        mintAddress: tokenMint,
        fetch: this.fetchFn as any,
        getDecimals: async () => {
          await this.throttle(`mint:${tokenMint}`);
          return await this.fetchMintDecimals(tokenMint);
        },
        defaultDecimals: 6,
      });
      this.tokenMetadataCache.setWithTTL(tokenMint, metadata);
      return metadata;
    } catch (error) {
      console.error(`Error getting token metadata for ${tokenMint}:`, error);
      throw new Error(
        `Failed to get token metadata: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error },
      );
    }
  }

  private async fetchMintDecimals(tokenMint: string): Promise<number> {
    const mintPublicKey = new PublicKey(tokenMint);
    let decimals: number | null = null;

    const getParsedAccountInfo = (this.connection as any).getParsedAccountInfo?.bind(
      this.connection,
    );

    if (typeof getParsedAccountInfo === "function") {
      try {
        const parsedInfo = await getParsedAccountInfo(mintPublicKey);
        const parsedDecimals = parsedInfo?.value?.data?.parsed?.info?.decimals ?? null;
        if (isMintDecimals(parsedDecimals)) {
          decimals = parsedDecimals;
        }
      } catch (parsedError) {
        console.warn(`Parsed account metadata unavailable for ${tokenMint}:`, parsedError);
      }
    }

    if (decimals !== null) {
      return decimals;
    }

    const getAccountInfo = this.connection.getAccountInfo?.bind(this.connection);
    if (typeof getAccountInfo !== "function") {
      throw new Error("RPC connection does not support getAccountInfo for mint metadata");
    }

    const accountInfo = await getAccountInfo(mintPublicKey);
    if (!accountInfo) {
      throw new Error("Token mint account not found or has no data");
    }

    const detection = await detectTokenProgram(this.connection, mintPublicKey, accountInfo);
    const mint = unpackMint(mintPublicKey, accountInfo, detection.programId);
    return mint.decimals;
  }

  // ================================
  // TRANSACTION METHODS
  // ================================

  public async findOrCreateAssociatedTokenAccount(
    owner: PublicKey,
    tokenMint: PublicKey,
    payer: Keypair,
    programId: PublicKey = TOKEN_PROGRAM_ID,
  ): Promise<{ address: PublicKey; instructions: TransactionInstruction[] }> {
    const associatedTokenAddress = await getAssociatedTokenAddress(
      tokenMint,
      owner,
      false,
      programId,
    );
    // Idempotent: another send can create the account between this read and the landing.
    const create = () => [
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        associatedTokenAddress,
        owner,
        tokenMint,
        programId,
      ),
    ];

    try {
      await this.throttle(this.walletThrottleKey(owner));
      const accountInfo = await this.connection.getAccountInfo(associatedTokenAddress);
      return { address: associatedTokenAddress, instructions: accountInfo ? [] : create() };
    } catch (error) {
      console.error(`Error checking token account ${associatedTokenAddress.toBase58()}: ${error}`);
      return { address: associatedTokenAddress, instructions: create() };
    }
  }

  public async ensureAssociatedTokenAccount(
    owner: PublicKey,
    tokenMint: PublicKey,
    payer: Keypair,
  ): Promise<{
    address: PublicKey;
    instructions: TransactionInstruction[];
    programId: PublicKey;
    isToken2022: boolean;
    created: boolean;
  }> {
    const detection = await detectTokenProgram(this.connection, tokenMint);
    if (!detection) {
      this.logMissingMintWarning(tokenMint.toBase58());
      throw new Error(`Token mint ${tokenMint.toBase58()} was not found`);
    }
    const { programId, isToken2022 } = detection;

    const { address, instructions } = await this.findOrCreateAssociatedTokenAccount(
      owner,
      tokenMint,
      payer,
      programId,
    );

    return {
      address,
      instructions,
      programId,
      isToken2022,
      created: instructions.length > 0,
    };
  }

  private async readWrappedSolAccount(address: PublicKey, owner: PublicKey) {
    await this.throttle(this.walletThrottleKey(owner));
    const rawAccount = await this.connection.getAccountInfo(address, "confirmed");
    if (!rawAccount) throw new TokenAccountNotFoundError(`Token account ${address} was not found`);
    const account = unpackAccount(address, rawAccount, TOKEN_PROGRAM_ID);
    if (!account.mint.equals(new PublicKey(WSOL_MINT)) || !account.owner.equals(owner)) {
      throw new Error("Invalid WSOL account identity.");
    }
    const rentReserve = account.rentExemptReserve;
    if (rentReserve == null) throw new Error("WSOL account rent reserve is unavailable.");
    const rentReserveLamports = Number(rentReserve);
    if (!Number.isSafeInteger(rentReserveLamports)) {
      throw new Error("WSOL account rent reserve is invalid.");
    }
    // SyncNative sees SOL deposits that have not updated the stored token amount.
    const availableLamports = Number(BigInt(rawAccount.lamports) - rentReserve);
    if (!Number.isSafeInteger(availableLamports)) {
      throw new Error("WSOL balance is too large to unwrap in a single transaction.");
    }
    if (availableLamports < 0) throw new Error("WSOL account lamports are below its rent reserve.");
    return { availableLamports, rentReserveLamports };
  }

  public async getEffectiveWrappedSolBalance(telegramId: bigint): Promise<number> {
    const { publicKey: owner } = await this.getKeyPair(telegramId);
    const address = await getAssociatedTokenAddress(new PublicKey(WSOL_MINT), owner);
    try {
      const { availableLamports } = await this.readWrappedSolAccount(address, owner);
      return availableLamports;
    } catch (error) {
      if (error instanceof TokenAccountNotFoundError) return 0;
      throw error;
    }
  }

  public async buildUnwrapWsolPlan({
    owner,
    payer,
    amountLamports,
    expectedFullBalanceLamports,
  }: {
    owner: PublicKey;
    payer: Keypair;
    amountLamports?: number;
    expectedFullBalanceLamports?: number;
  }): Promise<{
    instructions: TransactionInstruction[];
    unwrapLamports: number;
    remainingLamports: number;
    payerRentLamports: number;
    releasedRentLamports: number;
  }> {
    const wsolMint = new PublicKey(WSOL_MINT);
    const wsolAta = await getAssociatedTokenAddress(wsolMint, owner, false, TOKEN_PROGRAM_ID);

    let wsolAccount;
    try {
      wsolAccount = await this.readWrappedSolAccount(wsolAta, owner);
    } catch (error) {
      if (error instanceof TokenAccountNotFoundError) {
        throw new Error("No WSOL account found to unwrap.", { cause: error });
      }
      throw error;
    }

    const { availableLamports, rentReserveLamports } = wsolAccount;
    if (availableLamports <= 0) {
      throw new Error("Your WSOL account is already empty.");
    }

    if (
      expectedFullBalanceLamports !== undefined &&
      expectedFullBalanceLamports !== availableLamports
    ) {
      throw new Error("WSOL balance changed since confirmation.");
    }

    const unwrapLamports = amountLamports !== undefined ? amountLamports : availableLamports;
    if (!Number.isFinite(unwrapLamports) || unwrapLamports <= 0) {
      throw new Error("Unwrap amount must be greater than zero.");
    }
    if (!Number.isSafeInteger(unwrapLamports)) {
      throw new Error("Unwrap amount must be a safe integer in lamports.");
    }
    if (unwrapLamports > availableLamports) {
      throw new Error(
        `Requested WSOL unwrap (${unwrapLamports} lamports) exceeds current balance (${availableLamports}).`,
      );
    }

    const remainingLamports = availableLamports - unwrapLamports;
    const payerRentLamports = remainingLamports > 0 ? rentReserveLamports : 0;
    if (remainingLamports > 0 && payerRentLamports === 0) {
      throw new Error("WSOL account rent reserve is unavailable for a partial unwrap.");
    }

    const instructions: TransactionInstruction[] = [
      createSyncNativeInstruction(wsolAta),
      createCloseAccountInstruction(wsolAta, owner, owner),
    ];

    if (remainingLamports > 0) {
      instructions.push(
        createAssociatedTokenAccountInstruction(
          payer.publicKey,
          wsolAta,
          owner,
          wsolMint,
          TOKEN_PROGRAM_ID,
        ),
      );
      instructions.push(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: wsolAta,
          lamports: remainingLamports,
        }),
      );
      instructions.push(createSyncNativeInstruction(wsolAta));
    }

    return {
      instructions,
      unwrapLamports,
      remainingLamports,
      payerRentLamports,
      releasedRentLamports: remainingLamports === 0 ? rentReserveLamports : 0,
    };
  }

  public async wrapSolWithKeypair({
    owner,
    payer,
    amountLamports,
  }: {
    owner: PublicKey;
    payer: Keypair;
    amountLamports: number;
  }): Promise<string> {
    if (!Number.isFinite(amountLamports) || amountLamports <= 0) {
      throw new Error("Wrap amount must be greater than zero");
    }

    if (!Number.isSafeInteger(amountLamports)) {
      throw new Error("Wrap amount must be a safe integer in lamports.");
    }

    // The account is created with CreateIdempotent, so an account that another transaction
    // created first does not fail the wrap.
    const plan = await this.findOrCreateAssociatedTokenAccount(
      owner,
      new PublicKey(WSOL_MINT),
      payer,
      TOKEN_PROGRAM_ID,
    );

    return await this.sendAndConfirmWithResubmits(
      [
        ...plan.instructions,
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: plan.address,
          lamports: amountLamports,
        }),
        createSyncNativeInstruction(plan.address),
      ],
      [payer],
      { operationLabel: "Wrap SOL" },
    );
  }

  public async unwrapSolWithKeypair({
    owner,
    payer,
    amountLamports,
    expectedFullBalanceLamports,
    adminTopUpLamports = 0,
    operatorKeypair,
  }: {
    owner: PublicKey;
    payer: Keypair;
    amountLamports?: number;
    expectedFullBalanceLamports?: number;
    adminTopUpLamports?: number | bigint;
    operatorKeypair?: Keypair;
  }): Promise<{
    signature: string;
    amountLamports: number;
    remainingLamports: number;
  }> {
    // A positive admin top-up requests a sponsored unwrap. The operator becomes
    // the actual fee payer and is reimbursed atomically after the WSOL account
    // is closed, so users with no native SOL can still complete the transaction.
    const isSponsored =
      typeof adminTopUpLamports === "bigint"
        ? adminTopUpLamports > 0n
        : Math.trunc(adminTopUpLamports) > 0;

    if (isSponsored && !operatorKeypair) {
      throw new Error("Operator keypair required when sponsoring WSOL unwrap fees.");
    }

    if (!owner.equals(payer.publicKey)) {
      throw new Error("Unwrap owner signer must match the WSOL owner.");
    }

    const transactionPayer = isSponsored ? operatorKeypair! : payer;

    const {
      instructions: unwrapInstructions,
      unwrapLamports,
      remainingLamports,
      payerRentLamports,
      releasedRentLamports = 0,
    } = await this.buildUnwrapWsolPlan({
      owner,
      payer: transactionPayer,
      amountLamports,
      expectedFullBalanceLamports,
    });

    const instructions: TransactionInstruction[] = [...unwrapInstructions];
    const signers: Keypair[] = isSponsored ? [transactionPayer, payer] : [payer];

    if (isSponsored) {
      const reimbursementPlaceholder = SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: transactionPayer.publicKey,
        lamports: 0,
      });
      const networkFeeLamports = await this.estimateFee(
        transactionPayer.publicKey,
        [...unwrapInstructions, reimbursementPlaceholder],
        { allowFallback: false },
      );
      const reimbursementLamports = networkFeeLamports + payerRentLamports;

      if (!Number.isSafeInteger(reimbursementLamports) || reimbursementLamports <= 0) {
        throw new Error("Sponsored WSOL unwrap reimbursement is invalid.");
      }
      // A full close releases rent in addition to WSOL. A partial close needs
      // that rent again for its recreated ATA, so only the unwrapped amount is
      // available toward the network fee. Existing native SOL can cover a gap.
      const availableProceeds = BigInt(unwrapLamports) + BigInt(releasedRentLamports);
      if (availableProceeds < BigInt(networkFeeLamports)) {
        const nativeBalance = Number(await this.connection.getBalance(owner));
        if (!Number.isSafeInteger(nativeBalance) || nativeBalance < 0) {
          throw new Error("Unable to determine native SOL balance for unwrap reimbursement.");
        }
        if (availableProceeds + BigInt(nativeBalance) < BigInt(networkFeeLamports)) {
          throw new Error(
            "Unwrap proceeds and native SOL are insufficient to reimburse the sponsored network fee.",
          );
        }
      }

      instructions.push(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: transactionPayer.publicKey,
          lamports: reimbursementLamports,
        }),
      );
    }

    const signature = await this.sendAndConfirmWithResubmits(instructions, signers, {
      operationLabel: "Unwrap WSOL",
      // Rebuilding a partial unwrap after an ambiguous confirmation can execute
      // the reimbursement twice. RPC submission already rebroadcasts the same
      // signed transaction; do not create a fresh one here.
      ...(isSponsored ? { maxResubmits: 0 } : {}),
    });

    return {
      signature,
      amountLamports: unwrapLamports,
      remainingLamports,
    };
  }

  public async transferToken(
    fromTelegramId: bigint,
    toAddress: PublicKey,
    amount: number,
    tokenMint: string,
    onPrepared?: PreparedTransactionCallback,
    { expectedDecimals }: { expectedDecimals?: number } = {},
  ): Promise<string> {
    const fromKeypair = await this.getKeyPair(fromTelegramId);
    const tokenMintPubkey = new PublicKey(tokenMint);
    const reviewedMint =
      expectedDecimals === undefined
        ? undefined
        : await this.readTokenTransferMint(tokenMintPubkey);
    if (reviewedMint && reviewedMint.decimals !== expectedDecimals) {
      throw new Error("Token decimals changed. Select the asset again.");
    }
    const { decimals } = reviewedMint ?? (await this.getTokenMetadata(tokenMint));
    const detection =
      reviewedMint?.detection ?? (await detectTokenProgram(this.connection, tokenMintPubkey));
    if (!detection) {
      this.logMissingMintWarning(tokenMint);
      throw new Error(`Token mint ${tokenMint} was not found`);
    }
    const { isToken2022, programId } = detection;
    console.log(
      `🔍 Token ${tokenMint} is ${
        isToken2022 ? "Token-2022" : "SPL Token"
      }, using program ${programId.toBase58()}`,
    );

    const [
      { address: fromTokenAccount, instructions: fromInstructions },
      { address: toTokenAccount, instructions: toInstructions },
    ] = await Promise.all([
      this.findOrCreateAssociatedTokenAccount(
        fromKeypair.publicKey,
        tokenMintPubkey,
        fromKeypair,
        programId,
      ),
      this.findOrCreateAssociatedTokenAccount(toAddress, tokenMintPubkey, fromKeypair, programId),
    ]);

    const transferInstruction = createTransferCheckedInstruction(
      fromTokenAccount,
      tokenMintPubkey,
      toTokenAccount,
      fromKeypair.publicKey,
      amount,
      decimals,
      // Stryker disable next-line ArrayDeclaration: createTransferCheckedInstruction ignores its multiSigners argument.
      [],
      programId,
    );

    const allInstructions = [...fromInstructions, ...toInstructions, transferInstruction];
    return await this.sendAndConfirmWithResubmits(allInstructions, [fromKeypair], {
      operationLabel: "Token transfer",
      onPrepared,
      ...(onPrepared ? { maxResubmits: 0 } : {}),
    });
  }

  public async transferSol(
    fromTelegramId: bigint,
    toAddress: PublicKey,
    amountLamports: number,
    onPrepared?: PreparedTransactionCallback,
  ): Promise<string> {
    if (!Number.isSafeInteger(amountLamports) || amountLamports <= 0) {
      throw new Error("Transfer amount must be a positive integer number of lamports");
    }

    const fromKeypair = await this.getKeyPair(fromTelegramId);
    const transferInstruction = SystemProgram.transfer({
      fromPubkey: fromKeypair.publicKey,
      toPubkey: toAddress,
      lamports: amountLamports,
    });

    return await this.sendAndConfirmWithResubmits([transferInstruction], [fromKeypair], {
      operationLabel: "SOL transfer",
      onPrepared,
      ...(onPrepared ? { maxResubmits: 0 } : {}),
    });
  }

  public async getTransactionOutcome(
    signature: string,
    options: { requireFinalizedFailure?: boolean } = {},
  ): Promise<"confirmed" | "failed" | "unknown"> {
    const response = await this.connection.getSignatureStatus(signature, {
      searchTransactionHistory: true,
    });
    const status = response.value;
    if (!status) return "unknown";
    if (status.err)
      return options.requireFinalizedFailure && status.confirmationStatus !== "finalized"
        ? "unknown"
        : "failed";
    return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized"
      ? "confirmed"
      : "unknown";
  }

  public async withdrawAllSol(
    telegramId: bigint,
    destination: PublicKey,
  ): Promise<{
    signature: string;
    nativeLamportsSent: number;
    wsolLamportsSent: number;
    totalLamportsSent: number;
  }> {
    const userKeypair = await this.getKeyPair(telegramId);
    const payer = userKeypair.publicKey;
    const nativeLamports = await this.getBalance(telegramId, {
      forceFresh: true,
    });
    const debugPrefix = "[Withdraw SOL]";

    const formatLamports = (lamports: number) =>
      `${lamports} lamports (${(lamports / LAMPORTS_PER_SOL).toFixed(9)} SOL)`;

    console.log(`${debugPrefix} Native balance ${formatLamports(nativeLamports)}`);

    if (nativeLamports <= 0) {
      throw new Error("No SOL available to withdraw.");
    }

    const placeholderTransfer = SystemProgram.transfer({
      fromPubkey: payer,
      toPubkey: destination,
      lamports: 0,
    });

    const feeWithTransfer = await this.estimateFee(payer, [placeholderTransfer]);

    console.log(`${debugPrefix} Estimated fee with transfer: ${formatLamports(feeWithTransfer)}`);

    if (nativeLamports <= feeWithTransfer) {
      throw new Error(
        "Not enough SOL to cover the transaction fee. Leave a small amount for fees and try again.",
      );
    }

    const transferLamports = nativeLamports - feeWithTransfer;

    console.log(`${debugPrefix} Transfer plan: native ${formatLamports(transferLamports)}`);

    const transferInstruction = SystemProgram.transfer({
      fromPubkey: payer,
      toPubkey: destination,
      lamports: transferLamports,
    });

    const signature = await this.sendAndConfirmWithResubmits([transferInstruction], [userKeypair], {
      operationLabel: "Withdraw SOL",
    });

    console.log(`${debugPrefix} Sent withdraw-all transaction ${signature}`);

    return {
      signature,
      nativeLamportsSent: transferLamports,
      wsolLamportsSent: 0,
      totalLamportsSent: transferLamports,
    };
  }

  public async confirmTransaction(signature: string): Promise<void> {
    const startTime = Date.now();
    const timeout = this.confirmationTimeoutMs;
    const pollInterval = this.signaturePollIntervalMs;
    let pollCount = 0;
    let lastStatusLabel: "no-result" | null = null;
    let lastConfirmationStatus: string | null = null;
    let lastConfirmations: number | bigint | null = null;
    let historySearchEnabled = false;
    let historyEnabledAt: number | null = null;
    let firstStatusObservedAt: number | null = null;
    let networkRetryCount = 0;

    const trackedSignature = this.pendingSignatures.get(signature);
    let lastBlockHeightCheck = startTime;
    let lastRebroadcast = startTime;

    // A dropped transaction would otherwise wait for its blockhash to expire.
    const rebroadcastIfDue = async (now: number) => {
      const wire = trackedSignature?.wire;
      if (!wire || now - lastRebroadcast < this.rebroadcastIntervalMs) return;
      lastRebroadcast = now;
      await this.rebroadcastTransaction(wire);
    };

    const hasStatusesMethod =
      typeof Reflect.get(this.connection, "getSignatureStatuses") === "function";

    const isTransientStatusLookupError = (error: unknown): boolean => {
      const detail = (error as { message?: unknown } | null | undefined)?.message;
      if (typeof detail !== "string") return false;
      const message = detail.toLowerCase();
      return (
        message.includes("429") || message.includes("timeout") || message.includes("timed out")
      );
    };

    type FoundStatus = NonNullable<Awaited<ReturnType<Connection["getSignatureStatus"]>>["value"]>;
    /** A status read, and the slot of the node that answered (undefined if the reply has none). */
    type StatusRead = { status: FoundStatus | null; slot: bigint | undefined };

    /** The status from this bot's RPC, or from `connection` when it is given. */
    const readOwnStatus = async (
      useHistory: boolean,
      connection: Connection = this.connection,
    ): Promise<StatusRead> => {
      if (hasStatusesMethod) {
        const response = await connection.getSignatureStatuses(
          [signature],
          useHistory ? { searchTransactionHistory: true } : undefined,
        );
        return { status: response?.value?.[0] ?? null, slot: contextSlot(response?.context) };
      }

      const response = await connection.getSignatureStatus(signature);
      return { status: response?.value ?? null, slot: contextSlot(response?.context) };
    };

    const readStatus = async (useHistory: boolean) => (await readOwnStatus(useHistory)).status;

    /**
     * The RPCs on other hosts, which can see a transaction that this bot's RPC missed.
     * `complete` is false when the mainnet fallback check failed.
     */
    const otherWitnesses = async (own: string) => {
      const { endpoints, complete } = await this.recoveryEndpoints();
      // A host in a rate limit cooldown gets no request. It counts as no answer.
      const witnesses = independentWitnesses(endpoints, own);
      return {
        witnesses,
        ready: witnesses.filter((endpoint) => !rpcCoolingDown(endpoint)),
        complete,
      };
    };

    /** The status from the history of another RPC. */
    const readOtherStatus = async (endpoint: string): Promise<StatusRead> => {
      const result = await this.recoveryRpc(endpoint, AbortSignal.timeout(1_500))(
        "getSignatureStatuses",
        [[signature], { searchTransactionHistory: true }],
      );
      // A reply without a status list throws here, so it never counts as an empty answer.
      return { status: result.value[0] ?? null, slot: contextSlot(result.context) };
    };

    const isLanded = (status: FoundStatus | null): status is FoundStatus =>
      status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized";

    const fetchStatus = async (useHistory: boolean) => {
      const status = await readStatus(useHistory);
      if (!status && useHistory && trackedSignature?.gameCreation) {
        const { ready } = await otherWitnesses(this.connection.rpcEndpoint);
        try {
          return await Promise.any(
            ready.map(async (endpoint) => {
              const { status: alternate } = await readOtherStatus(endpoint);
              // Stryker disable next-line StringLiteral: the catch below drops the Promise.any rejection and its message.
              if (!isLanded(alternate)) throw new Error("No confirmed fallback status");
              return alternate;
            }),
          );
        } catch {
          /* Unknown stays unknown; a failed read does not prove failure. */
        }
      }
      return status;
    };

    /**
     * Records a status the RPC returned. Throws when the transaction failed on chain.
     * Returns true once it is confirmed or finalized.
     */
    const settleStatus = (status: FoundStatus, elapsedAfterFetch: number): boolean => {
      // A seen status rules out the blockhash expiry, so a later empty read cannot
      // lead to a resend of a transaction that landed.
      firstStatusObservedAt ??= elapsedAfterFetch;
      const currentStatus = status.confirmationStatus || "unknown";
      const currentConfirmations = statusConfirmationCount(status.confirmations);

      if (
        currentStatus !== lastConfirmationStatus ||
        currentConfirmations !== lastConfirmations ||
        pollCount % 10 === 0
      ) {
        console.log(
          `📊 Transaction ${signature} status update (poll ${pollCount}, ${elapsedAfterFetch}ms): ${currentStatus}${
            currentConfirmations !== null ? ` (${currentConfirmations} confirmations)` : ""
          }`,
        );
        lastConfirmationStatus = currentStatus;
        lastConfirmations = currentConfirmations;
      }

      if (status.err) {
        console.error(`❌ Transaction ${signature} failed:`, status.err);
        throw new Error(`Transaction failed: ${transactionErrorText(status.err)}`);
      }

      if (currentStatus === "confirmed" || currentStatus === "finalized") {
        console.log(
          `✅ Transaction ${signature} confirmed in ${elapsedAfterFetch}ms (${pollCount} polls, history=${
            historyEnabledAt !== null ? `enabled@${historyEnabledAt}ms` : "not-used"
          }, firstStatus=${firstStatusObservedAt}ms, networkRetries=${networkRetryCount})`,
        );
        return true;
      }

      lastStatusLabel = null;
      return false;
    };

    /** A passed blockhash deadline, and the slot at which an RPC node saw it pass. */
    type Expiry = { message: string; slot: bigint };
    let knownExpiry: Expiry | null = null;

    /** The expiry once the blockhash deadline has passed, or null. */
    const checkForExpiration = async (now: number, force: boolean): Promise<Expiry | null> => {
      // The blockhash deadline only rules out a transaction that has not landed.
      // A processed status can still confirm even when a later RPC read is empty.
      if (!trackedSignature || firstStatusObservedAt !== null) {
        return null;
      }

      if (!force && now - lastBlockHeightCheck < BLOCK_HEIGHT_CHECK_INTERVAL_MS) {
        return null;
      }

      lastBlockHeightCheck = now;

      // The block height only grows, so a passed deadline stays passed.
      if (knownExpiry) return knownExpiry;

      try {
        // One reply gives the height and its slot, so both come from the same node and moment.
        const { blockHeight, absoluteSlot } = await this.connection.getEpochInfo();
        const expiryThreshold =
          trackedSignature.lastValidBlockHeight + BLOCK_HEIGHT_EXPIRATION_GRACE;

        if (blockHeight > expiryThreshold) {
          knownExpiry = {
            message: `Transaction ${signature} expired before confirmation (last valid block height ${trackedSignature.lastValidBlockHeight}, current ${blockHeight})`,
            slot: BigInt(absoluteSlot),
          };
          return knownExpiry;
        }
      } catch (blockHeightError: any) {
        const errorMessage =
          blockHeightError instanceof Error ? blockHeightError.message : String(blockHeightError);
        console.warn(`⚠️ Failed to check block height for ${signature}: ${errorMessage}`);
      }

      return null;
    };

    /**
     * True when the node that answered had reached `slot`, so its empty answer counts.
     * A reply without a slot counts as slot -1, before every real slot.
     */
    const answeredAfter = (read: StatusRead, slot: bigint) => (read.slot ?? -1n) >= slot;

    /**
     * One read for the proof that an expired transaction was dropped: the history of this
     * bot's RPC and of every other RPC on another host. "empty" needs an empty answer from
     * this bot's RPC and, when there are other RPCs, from at least one of them. Each empty
     * answer must come from a node at or past `deadlineSlot`: a node that is behind has not
     * seen the blocks where the transaction could have landed.
     */
    const readForDroppedProof = async (
      deadlineSlot: bigint,
    ): Promise<FoundStatus | "empty" | "inconclusive"> => {
      try {
        // The own read must come from the endpoint that the witnesses are checked against.
        // A failover would let a witness's host, or the public fallback, answer for it.
        const ownRpc = this.ownRpc();
        const { witnesses, ready, complete } = await otherWitnesses(ownRpc.endpoint);
        const others = Promise.allSettled(ready.map(readOtherStatus));
        const own = await ownRpc.read((connection) => readOwnStatus(true, connection));
        if (own.status) return own.status;
        const answers = (await others).flatMap((read) =>
          read.status === "fulfilled" ? [read.value] : [],
        );
        const landed = answers.map((answer) => answer.status).find(isLanded);
        if (landed) return landed;
        if (answers.some((answer) => answer.status !== null)) {
          console.warn(`⚠️ Another RPC has ${signature}, but it is not confirmed yet`);
          return "inconclusive";
        }
        if (!answeredAfter(own, deadlineSlot)) {
          console.warn(
            `⚠️ This bot's RPC answered for ${signature} at slot ${own.slot ?? "unknown"}, before the deadline slot ${deadlineSlot}`,
          );
          return "inconclusive";
        }
        if (!complete) {
          console.warn(
            `⚠️ The mainnet fallback check failed, so no other RPC searched for ${signature}`,
          );
          return "inconclusive";
        }
        if (witnesses.length > 0 && answers.length === 0) {
          console.warn(`⚠️ No other RPC answered the history search for ${signature}`);
          return "inconclusive";
        }
        if (
          witnesses.length > 0 &&
          !answers.some((answer) => answeredAfter(answer, deadlineSlot))
        ) {
          console.warn(
            `⚠️ Every other RPC answered for ${signature} before the deadline slot ${deadlineSlot}`,
          );
          return "inconclusive";
        }
        return "empty";
      } catch (error) {
        // An unanswered search proves nothing. The next block height check searches again.
        console.warn(
          `⚠️ History search failed for ${signature}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return "inconclusive";
      }
    };

    /**
     * Past the blockhash deadline, a resend pays twice if the old transaction landed.
     * "dropped" needs DROPPED_PROOF_READS empty reads in a row, DROPPED_PROOF_READ_SPACING_MS
     * apart. A status that a read finds counts as seen, so the deadline stops applying.
     * After an unproven drop, the next proof waits DROPPED_PROOF_READ_SPACING_MS, so the
     * 1 s block height check does not read every RPC each second.
     */
    let nextProofAt = 0;
    const proveDropped = async (expiry: Expiry): Promise<"dropped" | "confirmed" | undefined> => {
      for (let read = 1; read <= DROPPED_PROOF_READS; read += 1) {
        if (read > 1) await this.sleep(DROPPED_PROOF_READ_SPACING_MS);
        const result = await readForDroppedProof(expiry.slot);
        // Unproven: the caller checks again later, or reports an unknown outcome.
        if (result === "inconclusive") {
          nextProofAt = Date.now() + DROPPED_PROOF_READ_SPACING_MS;
          return undefined;
        }
        if (result !== "empty") {
          historySearchEnabled = true;
          if (hasStatusesMethod) historyEnabledAt ??= Date.now() - startTime;
          return settleStatus(result, Date.now() - startTime) ? "confirmed" : undefined;
        }
      }
      return "dropped";
    };

    /** A status read that failed: the transaction was sent, so it may still land. */
    const outcomeUnknown = (error: unknown) =>
      new TransactionOutcomeUnknownError(
        signature,
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );

    console.log(
      `🔍 Confirming transaction ${signature} (timeout: ${timeout}ms, poll interval: ${pollInterval}ms)`,
    );

    try {
      while (Date.now() - startTime < timeout) {
        pollCount += 1;
        const pollStart = Date.now();
        const elapsed = pollStart - startTime;

        const enableHistorySearch = elapsed >= SIGNATURE_HISTORY_SEARCH_DELAY_MS;

        if (enableHistorySearch && !historySearchEnabled) {
          historySearchEnabled = true;
          if (hasStatusesMethod) {
            historyEnabledAt = elapsed;
            console.log(`🗂️ Transaction ${signature} history lookup enabled after ${elapsed}ms`);
          }
        }

        const shouldUseHistory = historySearchEnabled && hasStatusesMethod;

        let status: any = null;
        try {
          status = await fetchStatus(shouldUseHistory);
        } catch (error) {
          if (isTransientStatusLookupError(error)) {
            networkRetryCount += 1;
            console.warn(
              `⚠️ Network issue checking ${signature} (poll ${pollCount}, ${elapsed}ms), retrying with longer delay`,
            );
            await this.sleep(pollInterval * 2);
            continue;
          }

          console.error(
            `❌ Error checking transaction status for ${signature} (poll ${pollCount}, ${elapsed}ms):`,
            error instanceof Error ? error.message : error,
          );
          throw outcomeUnknown(error);
        }
        const now = Date.now();
        const elapsedAfterFetch = now - startTime;

        if (status) {
          if (settleStatus(status, elapsedAfterFetch)) return;
          await rebroadcastIfDue(now);
        } else {
          if (lastStatusLabel !== "no-result" && pollCount % 5 === 0) {
            console.log(
              `⚠️ Transaction ${signature} returned no status result (poll ${pollCount}, ${elapsedAfterFetch}ms)`,
            );
            lastStatusLabel = "no-result";
          }

          const expired = await checkForExpiration(now, false);
          if (expired && now >= nextProofAt) {
            // A landed transaction leaves the recent status cache after about 150
            // blocks, so only history can tell it apart from a dropped one. An
            // unproven drop is checked again at a later block height check.
            const proof = await proveDropped(expired);
            if (proof === "confirmed") return;
            if (proof === "dropped") {
              console.error(`⛔ ${expired.message}`);
              throw new Error(expired.message);
            }
          }
          await rebroadcastIfDue(now);
        }

        await this.sleep(pollInterval);
      }

      console.log(`🔄 Performing final status check for ${signature} after ${pollCount} polls`);
      const { status: finalStatus, available: finalStatusAvailable } = await fetchStatus(true).then(
        (status) => ({ status, available: true }),
        (error: unknown) => {
          if (!isTransientStatusLookupError(error)) throw outcomeUnknown(error);
          networkRetryCount += 1;
          console.warn(
            `⚠️ Final status lookup unavailable for ${signature}, checking transaction history`,
          );
          // Stryker disable next-line ObjectLiteral: the checks below treat undefined like null and false.
          return { status: null, available: false };
        },
      );
      const finalNow = Date.now();

      if (finalStatus) {
        if (firstStatusObservedAt === null) {
          firstStatusObservedAt = finalNow - startTime;
        }
        if (finalStatus.err) {
          console.error(`❌ Transaction ${signature} failed:`, finalStatus.err);
          throw new Error(`Transaction failed: ${transactionErrorText(finalStatus.err)}`);
        }

        const finalStatusLabel = finalStatus.confirmationStatus || "unknown";
        const finalConfirmations = statusConfirmationCount(finalStatus.confirmations);

        if (finalStatusLabel === "confirmed" || finalStatusLabel === "finalized") {
          console.log(
            `✅ Transaction ${signature} confirmed on final check (polls=${pollCount}, history=${
              historyEnabledAt !== null ? `enabled@${historyEnabledAt}ms` : "not-used"
            }, firstStatus=${`${firstStatusObservedAt}ms`}, networkRetries=${networkRetryCount})`,
          );
          return;
        }

        console.log(
          `📊 Final status for ${signature}: ${finalStatusLabel}${
            finalConfirmations !== null ? ` (${finalConfirmations} confirmations)` : ""
          } (polls=${pollCount}, history=${
            historyEnabledAt !== null ? `enabled@${historyEnabledAt}ms` : "not-used"
          }, firstStatus=${`${firstStatusObservedAt}ms`}, networkRetries=${networkRetryCount})`,
        );
      }

      // A failed RPC request is not an empty status. Verify from history first.
      if (finalStatusAvailable) {
        const finalExpiry = await checkForExpiration(finalNow, true);
        if (finalExpiry) {
          const proof = await proveDropped(finalExpiry);
          if (proof === "confirmed") return;
          if (proof === "dropped") {
            console.error(`⛔ ${finalExpiry.message}`);
            throw new Error(finalExpiry.message);
          }
        }
      }
    } finally {
      this.pendingSignatures.delete(signature);
    }

    if (this.postTimeoutProbeBackoffMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.postTimeoutProbeBackoffMs));
    }

    const probeResult = await this.probeTransactionAfterTimeout(signature);

    console.error(
      `⏰ Transaction confirmation timeout for ${signature} after ${timeout}ms (${pollCount} polls, history=${
        historyEnabledAt !== null ? `enabled@${historyEnabledAt}ms` : "not-used"
      }, firstStatus=${
        firstStatusObservedAt !== null ? `${firstStatusObservedAt}ms` : "none"
      }, networkRetries=${networkRetryCount}, postTimeoutProbe=${probeResult})`,
    );

    if (probeResult === "found") {
      console.log(
        `✅ Post-timeout probe recovered confirmation for ${signature}; returning successfully`,
      );
      return;
    }

    if (probeResult === "failed") {
      throw new Error(
        `Transaction ${signature} failed after timeout. Inspect on-chain logs for details.`,
      );
    }

    throw new TransactionOutcomeUnknownError(
      signature,
      `Transaction confirmation timeout after ${timeout}ms. Transaction may still succeed - check signature ${signature}`,
    );
  }

  /**
   * Unified transaction method using VersionedTransaction for all operations
   */
  public async sendTransaction(
    instructions: TransactionInstruction[],
    signers: Keypair[],
    options: {
      onPrepared?: PreparedTransactionCallback;
      /**
       * Adds a simulated compute unit limit and a priority fee, so the
       * transaction lands when the network is busy. Flows that compute their
       * fee exactly (full withdrawals, reimbursements) leave it off.
       */
      priorityFee?: boolean;
    } = {},
  ): Promise<string> {
    const feePayer = signers[0];
    if (!feePayer) {
      throw new Error("No signers provided");
    }
    await this.throttle(this.walletThrottleKey(feePayer.publicKey));

    const [latestBlockhash, computeBudget] = await Promise.all([
      this.getLatestBlockhash(),
      options.priorityFee ? this.buildComputeBudget(instructions, feePayer.publicKey) : [],
    ]);
    const message = new TransactionMessage({
      payerKey: feePayer.publicKey,
      recentBlockhash: asBlockhash(latestBlockhash.blockhash),
      instructions: [...computeBudget, ...instructions],
    }).compileToV0Message();

    const tx = new VersionedTransaction(message);
    await tx.sign(signers);
    const preparedSignature = bs58.encode(tx.signatures[0]!);
    options.onPrepared?.(preparedSignature);

    let signature: string;
    try {
      // Stryker disable next-line ObjectLiteral: these are the callee's defaults; the options stay explicit for review.
      signature = await this.sendVersionedTransactionWithRetry(tx, {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3n,
      });
    } catch (error: any) {
      // Enhanced error handling for transaction failures
      const isSendTransactionError =
        error instanceof SendTransactionError ||
        error?.constructor?.name === "SendTransactionError" ||
        typeof error?.getLogs === "function";

      if (isSendTransactionError) {
        try {
          // Attempt to get logs if the method exists
          let logs: string[] | undefined;

          if (typeof error.getLogs === "function") {
            logs = await error.getLogs(this.connection);
          } else {
            logs = error.logs;
          }

          if (logs && logs.length > 0) {
            console.error("\n========================================");
            console.error("🔍 TRANSACTION SIMULATION LOGS found:");
            console.error(logs.join("\n"));
            console.error("========================================\n");
          } else {
            console.warn("⚠️ SendTransactionError caught but no logs returned from getLogs()");
          }
        } catch (logError) {
          console.error("❌ Failed to fetch transaction logs during error handling:", logError);
        }
      } else {
        console.log(
          `ℹ️ Caught error in sendTransaction is NOT SendTransactionError (Type: ${error?.constructor?.name})`,
        );
      }
      if (isSendTransactionError) throw error;
      throw new TransactionOutcomeUnknownError(
        preparedSignature,
        `Transaction submission outcome is unknown for ${preparedSignature}`,
        { cause: error },
      );
    }

    console.log(`📤 Transaction sent: ${signature}`);
    const now = Date.now();
    this.prunePendingSignatures(now);
    this.pendingSignatures.set(signature, {
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
      recordedAt: now,
      wire: Buffer.from(tx.serialize()).toString("base64"),
    });
    return signature;
  }

  /**
   * Compute unit limit and priority fee for a transaction. The limit comes from
   * a simulation, which keeps the fee small. Without a simulation, or for
   * instructions that already set their own budget, nothing is added and the
   * transaction is sent as before.
   */
  private async buildComputeBudget(
    instructions: TransactionInstruction[],
    payer: PublicKey,
  ): Promise<TransactionInstruction[]> {
    if (instructions.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId))) return [];
    const [units, estimate] = await Promise.all([
      this.simulateComputeUnits(instructions, payer),
      this.estimatePriorityFee(instructions),
    ]);
    if (units === null) return [];
    const unitLimit = Math.min(
      Math.ceil(units * COMPUTE_UNIT_MARGIN) + COMPUTE_BUDGET_OVERHEAD_UNITS,
      MAX_COMPUTE_UNIT_LIMIT,
    );
    const microLamports = Math.min(
      estimate,
      Math.floor((PRIORITY_FEE_MAX_LAMPORTS * 1_000_000) / unitLimit),
    );
    return [
      ComputeBudgetProgram.setComputeUnitLimit({ units: unitLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ];
  }

  /** Compute units the instructions use, or null when the simulation fails. */
  private async simulateComputeUnits(
    instructions: TransactionInstruction[],
    payer: PublicKey,
  ): Promise<number | null> {
    try {
      const message = new TransactionMessage({
        payerKey: payer,
        // The RPC replaces it, so any blockhash will do.
        recentBlockhash: asBlockhash(
          this.blockhashCache?.blockhash ?? PublicKey.default.toBase58(),
        ),
        instructions,
      }).compileToV0Message();
      const simulation = await this.connection.simulateTransaction(
        new VersionedTransaction(message),
        { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" },
      );
      // A failing simulation is reported by the send's own preflight.
      if (simulation.value.err) return null;
      const units = Number(simulation.value.unitsConsumed);
      return units > 0 ? units : null;
    } catch {
      return null;
    }
  }

  /** The RPC's "High" priority fee for the accounts the instructions write. */
  private async estimatePriorityFee(instructions: TransactionInstruction[]): Promise<number> {
    const accountKeys = [
      ...new Set(
        instructions.flatMap((ix) =>
          ix.keys.filter((key) => key.isWritable).map((key) => key.pubkey.toBase58()),
        ),
      ),
    ];
    try {
      const result: any = await this.recoveryRpc(
        this.connection.rpcEndpoint,
        AbortSignal.timeout(PRIORITY_FEE_ESTIMATE_TIMEOUT_MS),
      )("getPriorityFeeEstimate", [{ accountKeys, options: { priorityLevel: "High" } }]);
      // Stryker disable next-line OptionalChaining: a TypeError reaches the same catch, which returns the minimum fee.
      const estimate = Number(result?.priorityFeeEstimate);
      // Stryker disable next-line StringLiteral: the catch below drops this message and returns the minimum fee.
      if (!Number.isFinite(estimate)) throw new Error("No priority fee estimate");
      return Math.min(
        Math.max(Math.ceil(estimate), PRIORITY_FEE_MIN_MICRO_LAMPORTS),
        PRIORITY_FEE_MAX_MICRO_LAMPORTS,
      );
    } catch {
      // RPCs without Helius' estimate still get a fee that clears a busy network.
      return PRIORITY_FEE_MIN_MICRO_LAMPORTS;
    }
  }

  /**
   * Resends the same signed bytes to every configured RPC. Nodes drop pending
   * transactions under load; a duplicate of one that landed is ignored.
   */
  private async rebroadcastTransaction(wire: string): Promise<void> {
    const active = this.connection.rpcEndpoint;
    const sends: Promise<unknown>[] = this.gameRecoveryEndpoints()
      .filter((endpoint) => endpoint !== active)
      .map((endpoint) =>
        this.recoveryRpc(endpoint, AbortSignal.timeout(PRIORITY_FEE_ESTIMATE_TIMEOUT_MS))(
          "sendTransaction",
          [wire, { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
        ),
      );
    sends.push(
      Promise.resolve().then(() =>
        this.connection.sendRawTransaction(Buffer.from(wire, "base64"), {
          skipPreflight: true,
          maxRetries: 0n,
        }),
      ),
    );
    const failures = (await Promise.allSettled(sends)).filter(
      (result) => result.status === "rejected",
    ).length;
    if (failures > 0) {
      // Endpoint URLs can carry API keys, so only the count is logged.
      console.warn(`⚠️ Rebroadcast failed on ${failures}/${sends.length} RPC endpoints`);
    }
  }

  public async sendFullySignedGameTransaction(
    transaction: KitTransaction & FullySignedTransaction,
    blockhash: { blockhash: string; lastValidBlockHeight: number },
    rebroadcast = false,
  ): Promise<string> {
    assertIsFullySignedTransaction(transaction);
    assertIsTransactionWithinSizeLimit(transaction);

    const preparedSignature = getSignatureFromTransaction(transaction);
    const activeEndpoint = this.connection.rpcEndpoint;
    const rpcUrl = new URL(activeEndpoint);
    if (
      process.env.HELIUS_REBATE_ADDRESS?.trim() &&
      /(^|\.)helius-rpc\.com$/i.test(rpcUrl.hostname)
    ) {
      rpcUrl.searchParams.set("rebate-address", process.env.HELIUS_REBATE_ADDRESS.trim());
    }
    const wire = getBase64EncodedWireTransaction(transaction);
    let signature: string;
    if (rebroadcast) {
      // Only identical signed bytes may fan out. An RPC accepting a send is
      // not confirmation, and one rejection cannot negate another submission.
      const send = async (endpoint: string) => {
        const result = await this.recoveryRpc(endpoint)("sendTransaction", [
          wire,
          {
            encoding: "base64",
            skipPreflight: false,
            preflightCommitment: "confirmed",
            maxRetries: 3,
          },
        ]);
        // Stryker disable next-line StringLiteral: Promise.any drops this message; the caller reports an unknown outcome.
        if (result !== preparedSignature) throw new Error("Unexpected rebroadcast signature");
        return result;
      };
      try {
        // The active endpoint is sent immediately. Discovery/slow fallback
        // must not delay a successful primary broadcast.
        await Promise.any([
          send(rpcUrl.toString()),
          this.gameRecoveryEndpointsWithFallback().then((endpoints) =>
            Promise.any(endpoints.filter((endpoint) => endpoint !== activeEndpoint).map(send)),
          ),
        ]);
      } catch {
        throw new TransactionOutcomeUnknownError(
          preparedSignature,
          "Game rebroadcast outcome is unknown",
        );
      }
      signature = preparedSignature;
    } else {
      signature = await this.sendGameTransaction(rpcUrl.toString(), wire);
    }
    if (signature !== preparedSignature) {
      throw new Error(
        `RPC returned an unexpected game transaction signature: expected ${preparedSignature}, received ${signature}`,
      );
    }

    this.pendingSignatures.set(signature, {
      ...blockhash,
      recordedAt: Date.now(),
      gameCreation: true,
      wire,
    });
    return signature;
  }

  private gameRecoveryEndpoints(): string[] {
    const configured = this.rpcEndpointManager?.getAllEndpoints() ?? [];
    return [...new Set([this.connection.rpcEndpoint, ...configured].filter(Boolean))];
  }

  /** The last mainnet fallback check: the endpoint, null for another cluster, undefined if it failed. */
  private recoveryFallback?: { expiresAt: number; endpoint: Promise<string | null | undefined> };

  /** This bot's RPC, with a read that only that endpoint answers. */
  private ownRpc(): PinnedRpc {
    if (this.pinOwnRpc) return this.pinOwnRpc();
    return { endpoint: this.connection.rpcEndpoint, read: (request) => request(this.connection) };
  }

  private async gameRecoveryEndpointsWithFallback(): Promise<string[]> {
    return (await this.recoveryEndpoints()).endpoints;
  }

  /**
   * The RPCs that can search for a transaction. `complete` is false when the check for the
   * public mainnet fallback failed: that RPC may be the only outside witness, so the other
   * RPCs alone cannot prove that a transaction is absent.
   */
  private async recoveryEndpoints(): Promise<{ endpoints: string[]; complete: boolean }> {
    const endpoints = this.gameRecoveryEndpoints();
    const primary = endpoints[0];
    if (
      !primary ||
      independentWitnesses(endpoints, primary).length > 0 ||
      independentWitnesses([DEFAULT_MAINNET_ENDPOINT], primary).length === 0
    ) {
      return { endpoints, complete: true };
    }
    let check = this.recoveryFallback;
    if (!check || check.expiresAt <= Date.now()) {
      check = { expiresAt: Date.now() + 60_000, endpoint: this.checkMainnetFallback(primary) };
      this.recoveryFallback = check;
    }
    const fallback = await check.endpoint;
    if (fallback === undefined) {
      // A failed check says nothing about the cluster, so it does not stay for 60 s. A later
      // caller that gets the same failure does not move the retry back.
      check.expiresAt = Math.min(check.expiresAt, Date.now() + RECOVERY_FALLBACK_RETRY_MS);
      return { endpoints, complete: false };
    }
    return { endpoints: fallback ? [...endpoints, fallback] : endpoints, complete: true };
  }

  /**
   * DEFAULT_MAINNET_ENDPOINT when `primary` serves mainnet, null when it serves another
   * cluster (a devnet or a local validator), and undefined when the check failed. The public
   * endpoint is a fallback only after this check: a devnet transaction never goes to mainnet.
   * The mainnet genesis hash never changes, so only `primary` is asked.
   */
  private async checkMainnetFallback(primary: string): Promise<string | null | undefined> {
    // A host that asked callers to wait gets no request. The check runs again later.
    if (rpcCoolingDown(primary)) return undefined;
    const genesisHash: unknown = await this.recoveryRpc(primary)("getGenesisHash", []).catch(
      () => undefined,
    );
    if (typeof genesisHash !== "string") return undefined;
    return genesisHash === MAINNET_GENESIS_HASH ? DEFAULT_MAINNET_ENDPOINT : null;
  }

  private recoveryRpc(endpoint: string, signal?: AbortSignal, background = false): RecoveryRpc {
    return async (method, params) => {
      const request = async () => {
        const response = await createRebateAwareFetch(fetch, process.env.HELIUS_REBATE_ADDRESS)(
          endpoint,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
              : AbortSignal.timeout(8_000),
          },
        );
        if (response.status === 429) {
          throw new RpcRetryLaterError(
            "Recovery RPC rate limited",
            noteRpcRateLimit(endpoint, response.headers.get("retry-after")),
          );
        }
        if (!response.ok)
          throw new RpcRetryLaterError(`Recovery RPC HTTP ${response.status}`, Date.now() + 5_000);
        const body = (await response.json()) as { result?: unknown; error?: unknown };
        if (body.error && /429|rate.limit|too many requests/i.test(JSON.stringify(body.error)))
          throw new RpcRetryLaterError(
            "Recovery RPC rate limited",
            noteRpcRateLimit(endpoint, null),
          );
        if (body.error || !("result" in body))
          throw new Error("Recovery RPC returned no usable result");
        return body.result;
      };
      return background
        ? backgroundRpc(endpoint, signal ?? AbortSignal.timeout(45_000), request)
        : foregroundRpc(request);
    };
  }

  public async proveGameCreationAbsent(
    input: ExpiredCreation,
    progress?: CreationProofProgress,
  ): Promise<boolean> {
    const endpoints = await this.gameRecoveryEndpointsWithFallback();
    const primary = endpoints[0];
    if (!primary) return false;
    const [witness] = independentWitnesses(endpoints, primary);
    if (!witness) return false;
    const deadline = AbortSignal.timeout(45_000);
    try {
      return await proveExpiredCreationAbsent(
        input,
        this.recoveryRpc(primary, deadline, true),
        this.recoveryRpc(witness, deadline, true),
        progress ? { ...progress, maxBlocks: 20 } : undefined,
      );
    } catch (error) {
      if (error instanceof RpcRetryLaterError) throw error;
      // Preserve checkpoints and retry transport/deadline failures promptly.
      if (
        deadline.aborted ||
        isRetryableRpcError(error) ||
        error instanceof TypeError ||
        error instanceof SyntaxError
      ) {
        throw new RpcRetryLaterError(
          "Recovery RPC interrupted; checkpoint retained",
          Date.now() + 5_000,
        );
      }
      return false;
    }
  }

  public async sendAndConfirmWithResubmits(
    instructions: TransactionInstruction[],
    signers: Keypair[],
    options: {
      maxResubmits?: number;
      operationLabel?: string;
      initialSignature?: string;
      skipConfirmation?: boolean;
      onPrepared?: PreparedTransactionCallback;
      priorityFee?: boolean;
    } = {},
  ): Promise<string> {
    if (instructions.length === 0) {
      throw new Error("No instructions provided for sendAndConfirmWithResubmits");
    }

    if (signers.length === 0) {
      throw new Error("No signers provided for sendAndConfirmWithResubmits");
    }

    const {
      maxResubmits = TRANSACTION_RESUBMIT_ATTEMPTS,
      operationLabel = "Transaction",
      initialSignature,
      skipConfirmation = false,
      onPrepared,
      priorityFee,
    } = options;
    const requestedResubmits = Math.ceil(Math.max(0, maxResubmits));
    // A malformed limit must not authorize additional transactions.
    const resubmitLimit = Number.isSafeInteger(requestedResubmits) ? requestedResubmits : 0;

    const startingSignature =
      typeof initialSignature === "string" && initialSignature.length > 0
        ? initialSignature
        : await this.sendTransaction(instructions, signers, { onPrepared, priorityFee });

    if (skipConfirmation) {
      return startingSignature;
    }

    let currentSignature = startingSignature;

    let finalFailure: Error | undefined;

    for (let resubmitAttempts = 0; resubmitAttempts <= resubmitLimit; resubmitAttempts += 1) {
      try {
        await this.confirmTransaction(currentSignature);

        if (resubmitAttempts > 0) {
          console.log(
            `✅ ${operationLabel} confirmed after ${resubmitAttempts} ${
              resubmitAttempts === 1 ? "resubmit" : "resubmits"
            }: ${currentSignature}`,
          );
        }

        return currentSignature;
      } catch (error) {
        const detail = (error as { message?: unknown } | null | undefined)?.message;
        const errorText = typeof detail === "string" ? detail : undefined;
        const normalizedMessage = errorText?.toLowerCase();
        const shouldResubmit =
          !(error instanceof TransactionOutcomeUnknownError) &&
          normalizedMessage !== undefined &&
          (normalizedMessage.includes("timeout") ||
            normalizedMessage.includes("timed out") ||
            normalizedMessage.includes("not confirmed") ||
            normalizedMessage.includes("expired before confirmation") ||
            normalizedMessage.includes("last valid block height"));

        if (!shouldResubmit || resubmitAttempts >= resubmitLimit) {
          const failure =
            error instanceof Error
              ? error
              : new Error(stringifyErrorDetail(detail ?? error), { cause: error });
          finalFailure = Object.assign(failure, { lastSignature: currentSignature });
          break;
        }

        console.warn(
          `♻️ ${operationLabel} resubmit ${resubmitAttempts + 1}/${maxResubmits} after failure: ${errorText}`,
        );

        currentSignature = await this.sendTransaction(instructions, signers, { priorityFee });
      }
    }
    throw finalFailure;
  }

  private async estimateFee(
    payer: PublicKey,
    instructions: TransactionInstruction[],
    options: { allowFallback?: boolean } = {},
  ): Promise<number> {
    if (instructions.length === 0) {
      return 0;
    }

    const allowFallback = options.allowFallback ?? true;

    await this.throttle(this.walletThrottleKey(payer));
    try {
      const latestBlockhash = await this.getLatestBlockhash();
      const message = new TransactionMessage({
        payerKey: payer,
        recentBlockhash: asBlockhash(latestBlockhash.blockhash),
        instructions,
      }).compileToV0Message();

      const feeResponse = await this.connection.getFeeForMessage(message);
      const fee = feeResponse?.value;
      const lamports = typeof fee === "number" || typeof fee === "bigint" ? Number(fee) : NaN;
      if (Number.isSafeInteger(lamports) && lamports >= 0) {
        return lamports;
      }
      throw new Error("RPC returned no transaction fee estimate.");
    } catch (error) {
      if (!allowFallback) {
        throw new Error("Unable to estimate the sponsored transaction fee.", { cause: error });
      }
      console.warn("⚠️ Failed to estimate fee, falling back to default:", error);
    }

    return 5_000; // conservative fallback (~0.000005 SOL)
  }

  /**
   * Sign and send a pre-serialized transaction (e.g., from Jupiter)
   */
  public async signAndSendSerializedTransaction(
    serializedTxBase64: string,
    signer: Keypair,
  ): Promise<string> {
    await this.throttle(this.walletThrottleKey(signer.publicKey));

    try {
      // Deserialize the transaction
      const txBuffer = Buffer.from(serializedTxBase64, "base64");
      const tx = VersionedTransaction.deserialize(txBuffer);

      // Sign the transaction
      await tx.sign([signer]);

      // Send the transaction with more permissive settings for Jupiter transactions
      const signature = await this.sendVersionedTransactionWithRetry(tx, {
        skipPreflight: true, // Skip preflight for complex Jupiter transactions
        preflightCommitment: "processed",
        maxRetries: 5n,
      });

      console.log(`📤 Serialized transaction sent: ${signature}`);
      return signature;
    } catch (error: any) {
      console.error("Error signing and sending serialized transaction:", error);

      // Check for specific address lookup table error
      if (
        error.message?.includes("address table account") ||
        error.message?.includes("lookup table") ||
        error.message?.includes("AddressTableLookup")
      ) {
        throw new Error(
          "Jupiter transaction failed due to address lookup table issue. Try again with a different amount or wait a moment.",
          { cause: error },
        );
      }

      throw new Error(`Failed to send transaction: ${error.message}`, { cause: error });
    }
  }

  private async sendVersionedTransactionWithRetry(
    tx: VersionedTransaction,
    options: SendOptions & { retryAttempts?: number } = {},
  ): Promise<string> {
    const { retryAttempts, ...sendOptionsInput } = options;
    const sendOptions: SendOptions = {
      skipPreflight: sendOptionsInput.skipPreflight ?? false,
      preflightCommitment: sendOptionsInput.preflightCommitment ?? "confirmed",
      maxRetries: BigInt(sendOptionsInput.maxRetries ?? 3),
      minContextSlot: sendOptionsInput.minContextSlot,
    };

    const attempts = retryAttempts ?? MAX_RETRIES;

    return await retryWithBackoff(async () => {
      try {
        return await this.connection.sendTransaction(tx, sendOptions);
      } catch (error) {
        // Submission can succeed before its response is lost. Recover only when
        // the exact signed transaction is confirmed successfully on-chain.
        const bytes = tx.signatures?.[0];
        if (bytes?.some((byte) => byte !== 0)) {
          const preparedSignature = bs58.encode(bytes);
          try {
            if ((await this.getTransactionOutcome(preparedSignature)) === "confirmed")
              return preparedSignature;
          } catch {
            /* Preserve the submission error if the status lookup also fails. */
          }
        }
        throw error;
      }
    }, attempts);
  }

  // ================================
  // UTILITY METHODS
  // ================================

  /**
   * Current cluster time in seconds. One slot/blockTime read is shared for a few
   * seconds (advanced by the local clock), so formatting many games or scanning
   * for expired ones costs one lookup instead of one per game.
   */
  public async getBlockchainTime(): Promise<number> {
    const now = this.currentTimeMs();
    const cached = this.blockchainTimeCache;
    if (
      cached &&
      now - cached.fetchedAtMs >= 0 &&
      now - cached.fetchedAtMs < BLOCKCHAIN_TIME_CACHE_MS
    ) {
      return cached.blockTime + Math.floor((now - cached.fetchedAtMs) / 1000);
    }

    if (!this.blockchainTimeInFlight) {
      this.blockchainTimeInFlight = this.fetchBlockchainTime().finally(() => {
        this.blockchainTimeInFlight = null;
      });
    }
    return this.blockchainTimeInFlight;
  }

  private async fetchBlockchainTime(): Promise<number> {
    try {
      const slot = await this.connection.getSlot();
      const normalized = Number(await this.connection.getBlockTime(slot));
      if (!Number.isSafeInteger(normalized) || normalized <= 0) {
        throw new Error("Could not get blockchain time");
      }
      this.blockchainTimeCache = { blockTime: normalized, fetchedAtMs: this.currentTimeMs() };
      return normalized;
    } catch (error) {
      console.warn("Falling back to system time:", error);
      return Math.floor(Date.now() / 1000);
    }
  }

  public async getLatestBlockhash(forceFresh = false): Promise<{
    blockhash: string;
    lastValidBlockHeight: number;
  }> {
    const now = Date.now();
    const cached = this.blockhashCache;
    if (!forceFresh && cached) {
      const age = now - cached.timestamp;
      if (age >= 0 && age < BLOCKHASH_CACHE_DURATION) {
        return { blockhash: cached.blockhash, lastValidBlockHeight: cached.lastValidBlockHeight };
      }
    }

    // Stryker disable next-line StringLiteral: any key that no other throttle call uses paces blockhash reads the same way.
    await this.throttle("blockhash");
    const result = await this.connection.getLatestBlockhash("confirmed");
    const normalized = {
      blockhash: String(result.blockhash),
      lastValidBlockHeight: Number(result.lastValidBlockHeight),
    };
    this.blockhashCache = { ...normalized, timestamp: now };
    return normalized;
  }

  public formatSolBalance(lamports: number | bigint | string): string {
    return formatAmount(lamports, 9);
  }

  public formatTokenBalance(amount: number | bigint | string, decimals: number): string {
    // The shared formatter trims trailing zeros by default.
    return formatAmount(amount, decimals);
  }

  public async wrapSol(telegramId: bigint, amountLamports: number): Promise<string> {
    const userKeypair = await this.getKeyPair(telegramId);

    return this.wrapSolWithKeypair({
      owner: userKeypair.publicKey,
      payer: userKeypair,
      amountLamports,
    });
  }

  public async getUnwrapFeeShortfall(
    userKeypair: Keypair,
    amountLamports?: number,
    expectedFullBalanceLamports?: number,
  ): Promise<number> {
    // Telegram swap and direct-unwrap confirmations both enter here. Check
    // native SOL before the WSOL close; its future refund cannot pay the fee.
    const nativeBalance = Number(await this.getConnection().getBalance(userKeypair.publicKey));
    if (!Number.isSafeInteger(nativeBalance) || nativeBalance < 0) {
      throw new Error("Unable to determine native SOL balance for unwrap fees.");
    }
    const userPaidPlan = await this.buildUnwrapWsolPlan({
      owner: userKeypair.publicKey,
      payer: userKeypair,
      amountLamports,
      expectedFullBalanceLamports,
    });
    const userPaidFee = await this.estimateFee(userKeypair.publicKey, userPaidPlan.instructions, {
      allowFallback: false,
    });
    if (!Number.isSafeInteger(userPaidFee) || userPaidFee < 0) {
      throw new Error("Unable to determine the user-paid unwrap fee.");
    }
    return Math.max(0, userPaidFee - nativeBalance);
  }

  public async unwrapSol(
    telegramId: bigint,
    amountLamports?: number,
    { expectedFullBalanceLamports }: { expectedFullBalanceLamports?: number } = {},
  ): Promise<{ signature: string; amountLamports: number }> {
    const userKeypair = await this.getKeyPair(telegramId);
    const adminTopUpLamports = await this.getUnwrapFeeShortfall(
      userKeypair,
      amountLamports,
      expectedFullBalanceLamports,
    );
    const operatorKeypair = adminTopUpLamports > 0 ? await this.getOperatorKeypair() : undefined;

    const result = await this.unwrapSolWithKeypair({
      owner: userKeypair.publicKey,
      payer: userKeypair,
      amountLamports,
      expectedFullBalanceLamports,
      adminTopUpLamports,
      operatorKeypair,
    });

    return {
      signature: result.signature,
      amountLamports: result.amountLamports,
    };
  }
  public getFriendlyErrorMessage(error: any): string {
    const message = error?.message || String(error);
    if (isMissingAccountError(error)) {
      return "Game account not found or has expired.";
    }
    if (message.includes("insufficient funds")) {
      return "Insufficient funds to join the game.";
    }
    if (message.includes("0x1771")) {
      return "Slippage tolerance exceeded.";
    }
    return "An error occurred while joining the game. Please try again.";
  }
}
