export interface ExpiringCache<TValue> {
  setWithTTL(key: string, value: TValue, ttlMs?: number): void;
  get(key: string): TValue | undefined;
  /**
   * Return the most recently cached value without considering TTL expiry.
   * Useful when a caller wants to fallback to stale data on upstream errors.
   */
  peek(key: string): TValue | undefined;
  delete(key: string): boolean;
  has(key: string): boolean;
  clear(): void;
}

class ExpiringCacheImpl<TValue> implements ExpiringCache<TValue> {
  private readonly entries = new Map<string, { value: TValue; expiresAt: number }>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly defaultTtlMs: number) {}

  setWithTTL(key: string, value: TValue, ttlMs: number = this.defaultTtlMs): void {
    this.cancelTimer(key);
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.defaultTtlMs;
    this.entries.set(key, { value, expiresAt: Date.now() + ttl });
    const timer = setTimeout(() => {
      this.freshEntry(key);
      this.timers.delete(key);
    }, ttl);
    if (typeof timer.unref === "function") timer.unref();
    this.timers.set(key, timer);
  }

  private freshEntry(key: string): { value: TValue; expiresAt: number } | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= Date.now()) {
      // Keep the stale value for peek(). A clock adjustment must not revive it.
      entry.expiresAt = Number.NEGATIVE_INFINITY;
      return undefined;
    }

    return entry;
  }

  get(key: string): TValue | undefined {
    return this.freshEntry(key)?.value;
  }

  peek(key: string): TValue | undefined {
    return this.entries.get(key)?.value;
  }

  delete(key: string): boolean {
    this.cancelTimer(key);
    return this.entries.delete(key);
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.entries.clear();
  }

  private cancelTimer(key: string): void {
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
  }
}

export const createExpiringCache = <TValue>(defaultTtlMs: number): ExpiringCache<TValue> => {
  if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0) {
    throw new Error("ExpiringCache requires a positive default TTL");
  }

  return new ExpiringCacheImpl<TValue>(defaultTtlMs);
};
