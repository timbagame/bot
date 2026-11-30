import type { BuyDex } from "./types";

const PUMP_POOLS = new Set(["pump", "pump-amm", "pump-fun", "pumpfun", "pumpswap"]);

export function mapDexFromPool(pool: string | null | undefined): BuyDex {
  if (pool == null) return "unknown";
  const normalized = pool.trim().toLowerCase();
  if (PUMP_POOLS.has(normalized)) {
    return "pump";
  }
  if (normalized.startsWith("raydium")) {
    return "raydium";
  }
  return "unknown";
}
