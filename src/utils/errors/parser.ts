/**
 * Error parsing utilities for extracting structured information from error objects
 */

import type { Connection } from "#solana";

const INSUFFICIENT_LAMPORTS_PATTERN = /insufficient lamports (\d+), need (\d+)/i;

const TRANSACTION_TIMEOUT_PATTERNS = [
  "transaction confirmation timeout",
  "transaction was not confirmed",
  "transactionexpiredtimeouterror",
];

const TRANSACTION_EXPIRED_PATTERNS = [
  "transaction expired before confirmation",
  "last valid block height",
];

// This also matches the "Check signature" form.
const SIGNATURE_PATTERNS = [/signature ([A-Za-z0-9]{44,})/, /\b([A-Za-z0-9]{80,88})\b/];

/** Keep printable thrown values as-is, including empty and null status sentinels. */
export const stringifyErrorDetail = (detail: unknown): string => {
  try {
    return String(detail);
  } catch {
    return "Unknown error";
  }
};

export const stringifyUnknownError = (error: unknown): string =>
  (error == null ? "" : stringifyErrorDetail(error)) || "Unknown error";

/**
 * The JSON text of an on-chain transaction error. The Kit-backed RPC client returns
 * instruction indexes as BigInt, which plain JSON.stringify rejects.
 */
export const transactionErrorText = (err: unknown): string =>
  JSON.stringify(err, (_key, value: unknown) =>
    typeof value === "bigint" ? Number(value) : value,
  );

export const extractLamportsInfo = (
  errorMessage: string,
): { current: number; needed: number } | null => {
  const match = errorMessage.match(INSUFFICIENT_LAMPORTS_PATTERN);
  if (!match || !match[1] || !match[2]) return null;
  return { current: parseInt(match[1]), needed: parseInt(match[2]) };
};

export const collectErrorLogs = async (
  error: unknown,
  visited: Set<unknown> = new Set(),
  connection?: Connection,
): Promise<string[]> => {
  if (!error || typeof error !== "object") return [];
  if (visited.has(error)) return [];
  visited.add(error);

  const candidate = error as Record<string, unknown>;
  const logs: string[] = [];
  const pushLogs = (maybeLogs: unknown) => {
    try {
      if (Array.isArray(maybeLogs)) {
        for (const entry of maybeLogs) {
          if (typeof entry === "string") {
            logs.push(entry);
          }
        }
      }
    } catch (logError) {
      console.debug("Failed to process extracted logs", logError);
    }
  };

  const safePush = (key: string) => {
    try {
      pushLogs(candidate[key]);
    } catch (logError) {
      console.debug(`Failed to read ${key} from error`, logError);
    }
  };

  safePush("logs");
  safePush("logMessages");
  safePush("transactionLogs");

  if (connection && typeof candidate["getLogs"] === "function") {
    try {
      const extracted = await Promise.resolve(candidate["getLogs"](connection));
      pushLogs(extracted);
    } catch (logError) {
      console.debug("Failed to extract logs from error", logError);
    }
  }

  // Read each field once. An empty or unreadable value gives no logs in the nested call below.
  const readNested = (key: string, failure: string): unknown => {
    try {
      return candidate[key];
    } catch (nestedError) {
      console.debug(failure, nestedError);
      return undefined;
    }
  };
  const nestedCandidates = [
    readNested("data", "Failed to read data from error"),
    readNested("error", "Failed to read nested error"),
    readNested("cause", "Failed to read error cause"),
  ];

  for (const nested of nestedCandidates) {
    try {
      const nestedLogs = await collectErrorLogs(nested, visited, connection);
      logs.push(...nestedLogs);
    } catch (nestedError) {
      console.debug("Failed to collect nested logs", nestedError);
    }
  }

  return logs;
};

export const extractLamportsInfoFromError = async (
  error: unknown,
  connection?: Connection,
): Promise<{ current: number; needed: number } | null> => {
  const logs = await collectErrorLogs(error, new Set(), connection);
  for (const log of logs) {
    const info = extractLamportsInfo(log);
    if (info) {
      return info;
    }
  }
  return null;
};

export const isTransactionTimeoutError = (message: string): boolean =>
  TRANSACTION_TIMEOUT_PATTERNS.some((p) => message.includes(p));

export const isTransactionExpiredError = (message: string): boolean =>
  TRANSACTION_EXPIRED_PATTERNS.some((p) => message.includes(p));

export const extractSignature = (errorMessage: string): string | null => {
  for (const pattern of SIGNATURE_PATTERNS) {
    const match = errorMessage.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
};
