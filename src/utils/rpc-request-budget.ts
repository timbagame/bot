/** Reserve provider capacity for user requests; recovery scans share one paced lane per host. */
let foregroundRequests = 0;
const lanes = new Map<string, { tail: Promise<unknown>; next: number; cooldown: number }>();
const laneFor = (endpoint: string) => {
  const host = new URL(endpoint).hostname;
  let lane = lanes.get(host);
  if (!lane) {
    lane = { tail: Promise.resolve(), next: 0, cooldown: 0 };
    lanes.set(host, lane);
  }
  return lane;
};

export class RpcRetryLaterError extends Error {
  constructor(
    message: string,
    public readonly retryAt: number,
  ) {
    super(message);
    this.name = "RpcRetryLaterError";
  }
}

export function noteRpcRateLimit(
  endpoint: string,
  retryAfter: string | null,
  now = Date.now(),
): number {
  const fallback = now + 5_000;
  let requestedRetryAt = fallback;
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      requestedRetryAt = now + Math.max(1, seconds) * 1_000;
    } else {
      requestedRetryAt = Math.max(now + 1_000, Date.parse(retryAfter));
    }
  }
  // An unrepresentable deadline must not poison this host's cooldown indefinitely.
  const retryAt = Number.isSafeInteger(Math.ceil(requestedRetryAt)) ? requestedRetryAt : fallback;
  const lane = laneFor(endpoint);
  lane.cooldown = Math.max(lane.cooldown, retryAt);
  return lane.cooldown;
}

/** True while a rate limit from this endpoint's host asks callers to wait. */
export function rpcCoolingDown(endpoint: string, now = Date.now()): boolean {
  return laneFor(endpoint).cooldown > now;
}

/** Test only: forget the cooldown and pacing of every host. */
export function __test_resetRpcLanes(): void {
  lanes.clear();
}

export async function foregroundRpc<T>(request: () => Promise<T>): Promise<T> {
  foregroundRequests++;
  try {
    return await request();
  } finally {
    foregroundRequests--;
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function backgroundRpc<T>(
  endpoint: string,
  signal: AbortSignal,
  request: () => Promise<T>,
): Promise<T> {
  const lane = laneFor(endpoint);
  const run = lane.tail
    .catch(() => {})
    .then(async () => {
      signal.throwIfAborted();
      if (lane.cooldown > Date.now())
        throw new RpcRetryLaterError("Recovery RPC is cooling down", lane.cooldown);
      while (Date.now() < lane.next || foregroundRequests > 0) {
        await delay(Math.max(10, Math.min(50, lane.next - Date.now())), signal);
      }
      signal.throwIfAborted();
      if (lane.cooldown > Date.now())
        throw new RpcRetryLaterError("Recovery RPC is cooling down", lane.cooldown);
      // Separate API keys on the same hostname do not multiply the scan budget.
      lane.next = Date.now() + 500;
      return request();
    });
  lane.tail = run;
  return run;
}

export async function boundedRpc<T>(request: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = Promise.resolve(request());
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    timer = setTimeout(() => reject(new Error("RPC request timed out")), Math.max(1, timeoutMs));
    void response.then(resolve, reject);
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}
