import { isIP } from "node:net";
import { stringifyErrorDetail } from "./errors/parser";
import { boundedRpc, foregroundRpc } from "./rpc-request-budget";
import { Connection, type Commitment } from "#solana";

export type RpcEndpointLogger = {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export interface RpcEndpointManagerOptions {
  commitment?: Commitment;
  logger?: RpcEndpointLogger;
  connectionFactory?: (endpoint: string, commitment: Commitment) => Connection;
  readTimeoutMs?: number;
  fallbackEndpoint?: string;
}

export interface ActiveEndpointChange {
  endpoint: string;
  index: number;
  previousEndpoint: string;
  previousIndex: number;
}

type ActiveEndpointChangeListener = (change: ActiveEndpointChange) => void | Promise<void>;

export const DEFAULT_MAINNET_ENDPOINT = "https://api.mainnet-beta.solana.com";
/** The genesis hash of mainnet-beta. A cluster keeps its genesis hash for its whole life. */
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** One endpoint, and a read that goes only to it. */
export type PinnedRpc = {
  endpoint: string;
  read: <T>(request: (connection: Connection) => Promise<T>) => Promise<T>;
};

/** Second-level labels under a country code, as in `example.co.uk`. */
const SECOND_LEVEL_LABELS = new Set(["ac", "co", "com", "edu", "gov", "net", "org"]);

/**
 * The provider that serves an endpoint: its registrable domain, without a trailing dot.
 * `mainnet.helius-rpc.com` and `atlas-mainnet.helius-rpc.com` are one provider. An IP
 * address is compared as it is, because this check cannot tell who runs it. An IPv6 host
 * keeps its brackets and has no dots, so it also stays whole.
 */
export function rpcProvider(endpoint: string): string {
  const host = new URL(endpoint).hostname.replace(/\.$/, "");
  if (isIP(host) !== 0) return host;
  const labels = host.split(".");
  const registrableLabels = SECOND_LEVEL_LABELS.has(String(labels.at(-2))) ? 3 : 2;
  return labels.slice(-registrableLabels).join(".");
}
const DEFAULT_COMMITMENT: Commitment = "confirmed";
const TRANSIENT_ERROR_TOKENS = [
  "429",
  "502",
  "503",
  "504",
  "bad gateway",
  "gateway timeout",
  "timeout",
  "timed out",
  "network request failed",
  "failed to fetch",
  "socket hang up",
  "socket connection was closed",
  "socketclosed",
  "connection refused",
  "connection reset",
  "econnreset",
  "econnrefused",
  "temporarily unavailable",
  "tls",
];

/**
 * RPC URLs often carry provider API keys in the path or query string, so logs
 * only show the origin.
 */
export function redactRpcEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    const hasSecretParts = /[^/]/.test(url.pathname) || url.search.length > 0;
    return hasSecretParts ? `${url.origin}/…` : url.origin;
  } catch {
    return "<invalid RPC URL>";
  }
}

export function isRetryableRpcError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || seen.has(error)) {
    return false;
  }

  seen.add(error);
  if (typeof error === "object" && isRetryableRpcError((error as { cause?: unknown }).cause, seen))
    return true;
  const code = (error as { code?: string | number }).code;
  if (typeof code === "string") {
    const normalized = code.toLowerCase();
    if (normalized.startsWith("econn") || normalized.startsWith("etimedout")) {
      return true;
    }
  }
  if (typeof code === "number" && code >= 500) {
    return true;
  }

  const message: unknown = error instanceof Error ? error.message : stringifyErrorDetail(error);
  // A malformed message must not authorize a repeat request.
  if (typeof message !== "string") return false;
  const normalized = message.toLowerCase();
  return TRANSIENT_ERROR_TOKENS.some((token) => normalized.includes(token));
}

export class RpcEndpointManager {
  private readonly endpoints: string[];
  private readonly commitment: Commitment;
  private readonly logger?: RpcEndpointLogger;
  private readonly connectionFactory: (endpoint: string, commitment: Commitment) => Connection;
  private readonly connectionCache = new Map<number, Connection>();
  private readonly proxyConnection: Connection;
  private activeIndex = 0;
  private readonly readTimeoutMs: number;
  private readonly fallbackEndpoint: string;
  private verifiedFallback?: Connection;
  private readonly endpointChangeListeners = new Set<ActiveEndpointChangeListener>();

  constructor(endpoints: string[], options: RpcEndpointManagerOptions = {}) {
    if (!Array.isArray(endpoints) || endpoints.length === 0) {
      throw new Error("At least one RPC endpoint is required");
    }

    this.endpoints = Array.from(new Set(endpoints.map((url) => url.trim()))).filter(
      (url) => url.length > 0,
    );

    if (this.endpoints.length === 0) {
      throw new Error("SOLANA_NETWORK did not resolve to any RPC endpoints");
    }

    this.readTimeoutMs = options.readTimeoutMs ?? 5_000;
    this.fallbackEndpoint = options.fallbackEndpoint ?? DEFAULT_MAINNET_ENDPOINT;
    this.commitment = options.commitment ?? DEFAULT_COMMITMENT;
    this.logger = options.logger;
    this.connectionFactory =
      options.connectionFactory ??
      ((endpoint: string, commitment: Commitment) => new Connection(endpoint, commitment));
    this.proxyConnection = this.createProxyConnection();
  }

  public getConnection(): Connection {
    return this.proxyConnection;
  }

  public getActiveEndpoint(): string {
    return this.endpoints[this.activeIndex] ?? this.endpoints[0]!;
  }

  /**
   * The active endpoint, and a read that goes only to it, with no failover. A proof that
   * must know which host answered uses it.
   */
  public pinActiveEndpoint(): PinnedRpc {
    const connection = this.ensureConnection(this.activeIndex);
    return {
      endpoint: this.getActiveEndpoint(),
      read: (request) =>
        foregroundRpc(() => boundedRpc(() => request(connection), this.readTimeoutMs)),
    };
  }

  public getAllEndpoints(): readonly string[] {
    return this.endpoints;
  }

  public onActiveEndpointChange(listener: ActiveEndpointChangeListener): () => void {
    this.endpointChangeListeners.add(listener);
    return () => {
      this.endpointChangeListeners.delete(listener);
    };
  }

  private notifyEndpointChange(change: ActiveEndpointChange): void {
    for (const listener of this.endpointChangeListeners) {
      try {
        const result = listener(change);
        if (result && typeof (result as Promise<unknown>).then === "function") {
          (result as Promise<unknown>).catch((error) => {
            this.logger?.error?.("RPC endpoint change listener failed:", error);
          });
        }
      } catch (error) {
        this.logger?.error?.("RPC endpoint change listener threw:", error);
      }
    }
  }

  private ensureConnection(index: number): Connection {
    let connection = this.connectionCache.get(index);
    if (!connection) {
      const endpoint = this.endpoints[index] ?? this.endpoints[0]!;
      connection = this.connectionFactory(endpoint, this.commitment);
      this.connectionCache.set(index, connection);
    }
    return connection;
  }

  private promote(index: number): void {
    if (this.activeIndex === index) {
      return;
    }
    const previousIndex = this.activeIndex;
    const previousEndpoint = this.endpoints[previousIndex] ?? this.endpoints[0]!;
    this.activeIndex = index;
    const nextEndpoint = this.endpoints[index] ?? this.endpoints[0]!;
    this.logger?.info?.(
      `Switched Solana RPC endpoint to ${redactRpcEndpoint(nextEndpoint)} (commitment=${this.commitment})`,
    );
    this.notifyEndpointChange({
      endpoint: nextEndpoint,
      index,
      previousEndpoint,
      previousIndex,
    });
  }

  private createProxyConnection(): Connection {
    const initialConnection = this.ensureConnection(this.activeIndex);
    let nextSubscriptionId = 1;
    const subscriptionOwners = new Map<number, { connection: Connection; nativeId: number }>();
    const handler: ProxyHandler<Connection> = {
      get: (_target, prop, receiver) => {
        if (prop === Symbol.toStringTag) {
          return "Connection";
        }

        if (prop === "rpcEndpoint") {
          return this.getActiveEndpoint();
        }

        if (prop === "commitment") {
          return this.commitment;
        }

        const connection = this.ensureConnection(this.activeIndex);
        const value = Reflect.get(connection, prop, receiver);

        if (typeof value !== "function") {
          return value;
        }

        if (typeof prop === "string" && /^on[A-Z]/.test(prop)) {
          return (...args: unknown[]) => {
            const owner = this.ensureConnection(this.activeIndex);
            const nativeId = Reflect.get(owner, prop).apply(owner, args);
            if (typeof nativeId !== "number") return nativeId;
            // Different endpoints may reuse the same native ID. Give callers a
            // stable ID and retain ownership until that listener is removed.
            const id = nextSubscriptionId++;
            subscriptionOwners.set(id, { connection: owner, nativeId });
            return id;
          };
        }
        if (typeof prop === "string" && /^remove.*Listener$/.test(prop)) {
          return (id: number, ...args: unknown[]) => {
            const owner = subscriptionOwners.get(id);
            const connection = owner?.connection ?? this.ensureConnection(this.activeIndex);
            return Promise.resolve(
              Reflect.get(connection, prop).apply(connection, [owner?.nativeId ?? id, ...args]),
            ).then((result) => {
              subscriptionOwners.delete(id);
              return result;
            });
          };
        }

        return (...args: unknown[]) => this.invokeWithFallback(prop, args);
      },
      set: (_target, prop, value) => {
        const connection = this.ensureConnection(this.activeIndex);
        Reflect.set(connection, prop, value);
        return true;
      },
    };

    return new Proxy(initialConnection, handler);
  }

  private async invokeWithFallback(prop: string | symbol, args: unknown[]): Promise<any> {
    const isRead = typeof prop === "string" && /^(get|is)/.test(prop);
    return foregroundRpc(() => this.invokeAttempts(prop, args, isRead));
  }

  private async invokeAttempts(
    prop: string | symbol,
    args: unknown[],
    isRead: boolean,
  ): Promise<any> {
    const deadline = Date.now() + this.readTimeoutMs;
    let lastError: unknown;
    const total = this.endpoints.length;
    const startIndex = this.activeIndex;

    for (const offset of this.endpoints.keys()) {
      if (isRead && Date.now() >= deadline) break;
      const index = (startIndex + offset) % total;
      const connection = this.ensureConnection(index);
      const method = Reflect.get(connection, prop, connection);

      if (typeof method !== "function") {
        return method;
      }

      try {
        const call = () => Promise.resolve(method.apply(connection, args));
        const awaited = isRead
          ? await boundedRpc(call, Math.min(1_500, deadline - Date.now()))
          : await call();
        this.promote(index);
        return awaited;
      } catch (error) {
        lastError = error;
        // String() also names a symbol, which a template literal would reject.
        const methodName = String(prop);
        const endpoint = this.endpoints[index];
        // Stryker disable next-line StringLiteral: index is always inside the endpoint list.
        const safeEndpoint = endpoint ? redactRpcEndpoint(endpoint) : "unknown endpoint";

        if (isRead && isRetryableRpcError(error) && offset === total - 1) break;
        if (!isRetryableRpcError(error)) {
          // The request itself was rejected (for example a skipped slot). The
          // caller receives the error, so a one-line note is enough here.
          const message = stringifyErrorDetail(error instanceof Error ? error.message : error);
          this.logger?.warn?.(`RPC call ${methodName} rejected by ${safeEndpoint}: ${message}`);
          throw error;
        }
        if (offset === total - 1) {
          this.logger?.error?.(
            `RPC call ${methodName} failed on ${safeEndpoint} without fallback:`,
            error,
          );
          throw error;
        }

        this.logger?.warn?.(
          `RPC call ${methodName} failed on ${safeEndpoint}; trying next endpoint (${offset + 1}/${total}).`,
        );
      }
    }

    if (isRead && isRetryableRpcError(lastError) && Date.now() < deadline) {
      // Verify cluster identity before using an independent read provider.
      // Cache a successful verification, but never infer mainnet from a URL.
      try {
        if (!this.verifiedFallback && !this.endpoints.includes(this.fallbackEndpoint)) {
          const fallback = this.connectionFactory(this.fallbackEndpoint, this.commitment);
          const [primaryGenesis, fallbackGenesis] =
            typeof fallback.getGenesisHash === "function" &&
            typeof this.ensureConnection(startIndex).getGenesisHash === "function"
              ? await boundedRpc(
                  () =>
                    Promise.all([
                      this.ensureConnection(startIndex).getGenesisHash(),
                      fallback.getGenesisHash(),
                    ]),
                  Math.min(1_000, deadline - Date.now()),
                )
              : [null, null];
          if (primaryGenesis && primaryGenesis === fallbackGenesis)
            this.verifiedFallback = fallback;
        }
        if (this.verifiedFallback && Date.now() < deadline) {
          const fallback = this.verifiedFallback;
          const method = Reflect.get(fallback, prop, fallback);
          if (typeof method === "function")
            return await boundedRpc(
              () => Promise.resolve(method.apply(fallback, args)),
              deadline - Date.now(),
            );
        }
      } catch (error) {
        if (!isRetryableRpcError(error)) throw error;
        lastError = error;
      }
      // A single transient disconnect should also recover on a one-provider
      // local/devnet setup where an independent provider is unavailable.
      if (Date.now() < deadline) {
        const connection = this.ensureConnection(startIndex);
        const method = Reflect.get(connection, prop, connection);
        return boundedRpc(
          () => Promise.resolve(method.apply(connection, args)),
          deadline - Date.now(),
        );
      }
    }
    throw lastError ?? new Error("RPC invocation failed without specific error");
  }
}

export function parseRpcEndpointList(
  value: string | undefined,
  options: { fallback?: string | string[] } = {},
): string[] {
  const { fallback } = options;
  const fallbackList = (
    typeof fallback === "string" ? [fallback] : Array.isArray(fallback) ? fallback : []
  ).filter((item) => item && item.trim().length > 0);

  const trimmed = value?.trim();
  if (!trimmed) {
    if (fallbackList.length === 0) {
      throw new Error("SOLANA_NETWORK is required");
    }
    return fallbackList;
  }

  let parsed: unknown;

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Failed to parse SOLANA_NETWORK JSON array: ${error}`, { cause: error });
    }
  }

  const endpoints = Array.isArray(parsed)
    ? parsed.map((item) => String(item ?? ""))
    : trimmed.split(",");
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const endpoint of endpoints) {
    const normalized = endpoint.trim();
    if (!normalized) {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }

  if (unique.length === 0) {
    if (fallbackList.length > 0) {
      return fallbackList;
    }
    throw new Error("SOLANA_NETWORK resolved to an empty list");
  }

  return unique;
}

export function resolvePrimaryRpcEndpoint(
  value: string | undefined,
  fallback: string | string[] = DEFAULT_MAINNET_ENDPOINT,
): string {
  const endpoints = parseRpcEndpointList(value, { fallback });
  return endpoints[0]!;
}
