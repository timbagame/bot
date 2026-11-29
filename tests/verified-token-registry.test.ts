import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  __test_reloadVerifiedTokenSnapshot,
  __test_setVerifiedTokenMints,
  __test_snapshotPath,
  __test_waitForVerifiedTokenRefresh,
  getVerifiedTokenMints,
  sortTokensByRecognition,
} from "../src/utils/verified-token-registry";
import { getSupportedTokens } from "../src/utils/token-registry";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const localMints = () => getSupportedTokens().map((token) => token.mint);

const originalFetch = globalThis.fetch;
const originalKey = process.env["JUPITER_API_KEY"];
let requests: { url: string; init?: RequestInit }[];

const respondWith = (response: () => Response | Promise<Response>) => {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return response();
  }) as unknown as typeof fetch;
};

const refresh = async () => {
  getVerifiedTokenMints();
  await __test_waitForVerifiedTokenRefresh();
  return getVerifiedTokenMints();
};

beforeEach(() => {
  requests = [];
  rmSync(__test_snapshotPath, { force: true });
  rmSync(`${__test_snapshotPath}.tmp`, { recursive: true, force: true });
  process.env["JUPITER_API_KEY"] = "test-key";
  __test_reloadVerifiedTokenSnapshot();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env["JUPITER_API_KEY"];
  else process.env["JUPITER_API_KEY"] = originalKey;
  rmSync(__test_snapshotPath, { force: true });
  rmSync(`${__test_snapshotPath}.tmp`, { recursive: true, force: true });
  __test_setVerifiedTokenMints(localMints());
});

describe("verified token registry refresh", () => {
  test("adds Jupiter-verified mints, keeps local ones and persists a sorted snapshot", async () => {
    respondWith(() => Response.json([{ id: USDC, name: "USD Coin" }, { id: BONK }]));

    const mints = await refresh();

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://api.jup.ag/tokens/v2/tag?query=verified");
    expect((requests[0]!.init?.headers as Record<string, string>)["x-api-key"]).toBe("test-key");
    expect(mints.has(USDC)).toBe(true);
    expect(mints.has(BONK)).toBe(true);
    for (const mint of localMints()) expect(mints.has(mint)).toBe(true);

    const snapshot = JSON.parse(readFileSync(__test_snapshotPath, "utf8"));
    expect(snapshot.mints).toEqual([...snapshot.mints].sort());
    expect(snapshot.mints).toContain(BONK);
    expect(statSync(__test_snapshotPath).mode & 0o777).toBe(0o600);
  });

  test("does not refetch within the refresh interval", async () => {
    respondWith(() => Response.json([{ id: USDC }]));

    await refresh();
    await refresh();

    expect(requests).toHaveLength(1);
  });

  test("refreshes at six hours, makes one in-flight request, and trims the API key", async () => {
    const start = 45_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const response = Promise.withResolvers<Response>();
    const first = Response.json([{ id: BONK }]);
    try {
      process.env["JUPITER_API_KEY"] = "  test-key  ";
      respondWith(() => (requests.length === 1 ? response.promise : Response.json([{ id: USDC }])));
      getVerifiedTokenMints();
      getVerifiedTokenMints();
      expect(requests).toHaveLength(1);
      expect((requests[0]?.init?.headers as Record<string, string>)["x-api-key"]).toBe("test-key");
      response.resolve(first);
      await __test_waitForVerifiedTokenRefresh();
      clock.mockReturnValue(start + 21_600_000 - 1);
      expect(getVerifiedTokenMints().has(BONK)).toBe(true);
      expect(requests).toHaveLength(1);
      clock.mockReturnValue(start + 21_600_000);
      await refresh();
      expect(requests).toHaveLength(2);
    } finally {
      response.resolve(first);
      await __test_waitForVerifiedTokenRefresh();
      clock.mockRestore();
    }
  });

  test("aborts the provider request at the deadline and keeps local mints", async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<Response>();
    try {
      respondWith(() => {
        const signal = requests[0]?.init?.signal;
        signal?.addEventListener("abort", () => answer.reject(signal.reason), { once: true });
        return answer.promise;
      });
      getVerifiedTokenMints();
      const signal = requests[0]?.init?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      vi.advanceTimersByTime(2_999);
      expect(signal?.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal?.aborted).toBe(true);
      await __test_waitForVerifiedTokenRefresh();
      for (const mint of localMints()) expect(getVerifiedTokenMints().has(mint)).toBe(true);
    } finally {
      answer.resolve(Response.json([]));
      await __test_waitForVerifiedTokenRefresh();
      vi.useRealTimers();
    }
  });

  test("stores snapshots under the configured database directory after trimming it", async () => {
    const original = process.env["BOT_DB_DIR"];
    const modulePath = "../src/utils/verified-token-registry.ts";
    const directory = join(process.cwd(), "configured-snapshot-fixture");
    try {
      process.env["BOT_DB_DIR"] = `  ${directory}  `;
      const registry: typeof import("../src/utils/verified-token-registry") = await import(
        `${modulePath}?custom-database-directory`
      );
      expect(registry.__test_snapshotPath).toBe(join(directory, "verified-tokens.json"));
    } finally {
      if (original === undefined) delete process.env["BOT_DB_DIR"];
      else process.env["BOT_DB_DIR"] = original;
    }
  });

  test.each([
    ["unset", undefined, ""],
    ["blank", " \t ", ""],
    ["relative", " ./verified-token-fixture ", "verified-token-fixture"],
  ] as const)(
    "resolves the snapshot path when BOT_DB_DIR is %s",
    async (label, path, relativeDirectory) => {
      const original = process.env["BOT_DB_DIR"];
      const modulePath = "../src/utils/verified-token-registry.ts";
      try {
        if (path === undefined) delete process.env["BOT_DB_DIR"];
        else process.env["BOT_DB_DIR"] = path;
        const registry: typeof import("../src/utils/verified-token-registry") = await import(
          `${modulePath}?snapshot-directory-${label}`
        );
        expect(registry.__test_snapshotPath).toBe(
          join(process.cwd(), relativeDirectory, "verified-tokens.json"),
        );
      } finally {
        if (original === undefined) delete process.env["BOT_DB_DIR"];
        else process.env["BOT_DB_DIR"] = original;
      }
    },
  );

  test("clears the request deadline immediately after reading the current list", async () => {
    vi.useFakeTimers();
    try {
      respondWith(() => Response.json([{ id: BONK }]));
      expect((await refresh()).has(BONK)).toBe(true);
      const signal = requests[0]?.init?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      vi.advanceTimersByTime(3_000);
      expect(signal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an invalid provider entry preserves the last valid snapshot and does not admit other entries", async () => {
    const unlistedMint = "11111111111111111111111111111112";
    expect(localMints()).not.toContain(unlistedMint);
    const now = spyOn(Date, "now").mockReturnValue(50_000);
    try {
      respondWith(() => Response.json([{ id: BONK }]));
      expect((await refresh()).has(BONK)).toBe(true);
      const saved = readFileSync(__test_snapshotPath, "utf8");
      now.mockReturnValue(50_000 + 21_600_000);
      respondWith(() => Response.json([{ id: unlistedMint }, { id: "not-a-mint" }]));
      const verified = await refresh();
      expect(verified).toEqual(new Set([...localMints(), BONK]));
      expect(readFileSync(__test_snapshotPath, "utf8")).toBe(saved);
      expect(requests).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  test("a persisted snapshot is loaded on the next start", async () => {
    respondWith(() => Response.json([{ id: BONK }]));
    await refresh();
    __test_setVerifiedTokenMints([]);

    const reloaded = __test_reloadVerifiedTokenSnapshot();

    expect(reloaded.has(BONK)).toBe(true);
  });

  test("a corrupt snapshot falls back to the local token list", () => {
    writeFileSync(__test_snapshotPath, "{not json");

    const reloaded = __test_reloadVerifiedTokenSnapshot();

    expect([...reloaded].sort()).toEqual([...new Set(localMints())].sort());
  });

  test("loads a Unicode snapshot without exposing non-address defaults", () => {
    writeFileSync(__test_snapshotPath, JSON.stringify({ savedAt: 100, label: "Crème 🇦🇷" }));
    expect(__test_reloadVerifiedTokenSnapshot()).toEqual(new Set(localMints()));
    writeFileSync(
      __test_snapshotPath,
      JSON.stringify({ savedAt: 100, label: "Crème 🇦🇷", mints: [BONK] }),
    );
    expect(__test_reloadVerifiedTokenSnapshot()).toEqual(new Set([...localMints(), BONK]));
    writeFileSync(__test_snapshotPath, `\ufeff${JSON.stringify({ mints: [BONK] })}`);
    expect(__test_reloadVerifiedTokenSnapshot()).toEqual(new Set(localMints()));
  });

  test("skips the request entirely without an API key", async () => {
    delete process.env["JUPITER_API_KEY"];
    respondWith(() => Response.json([{ id: BONK }]));

    const mints = await refresh();

    expect(requests).toHaveLength(0);
    expect(mints.has(BONK)).toBe(false);
  });

  test.each([
    ["an HTTP error with valid-looking data", () => Response.json([{ id: BONK }], { status: 429 })],
    ["an invalid payload", () => Response.json([{ id: "not-a-mint" }])],
    [
      "a network failure",
      () => {
        throw new Error("offline");
      },
    ],
  ])("keeps the previous snapshot after %s", async (_label, response) => {
    respondWith(response);

    const mints = await refresh();

    expect(requests).toHaveLength(1);
    expect(mints.has(BONK)).toBe(false);
    expect(existsSync(__test_snapshotPath)).toBe(false);
  });

  test("keeps the refreshed mints in memory when the snapshot cannot be written", async () => {
    mkdirSync(`${__test_snapshotPath}.tmp`, { recursive: true });
    respondWith(() => Response.json([{ id: BONK }]));

    const mints = await refresh();

    expect(mints.has(BONK)).toBe(true);
    expect(existsSync(__test_snapshotPath)).toBe(false);
  });
});

describe("sortTokensByRecognition", () => {
  test("puts recognised tokens first, then sorts by ticker and mint", () => {
    const tokens = [
      { mint: "c", ticker: "ZED" },
      { mint: "b", ticker: "ABC" },
      { mint: "a", ticker: "ABC" },
      { mint: "v", ticker: "YAY" },
    ];

    const sorted = sortTokensByRecognition(tokens, new Set(["v", "c"]));

    expect(sorted.map((token) => token.mint)).toEqual(["v", "c", "a", "b"]);
    expect(tokens[0]!.mint).toBe("c");
  });

  test("defaults to the current verified set", () => {
    __test_setVerifiedTokenMints(["x"]);

    const sorted = sortTokensByRecognition([
      { mint: "a", ticker: "A" },
      { mint: "x", ticker: "X" },
    ]);

    expect(sorted[0]!.mint).toBe("x");
  });
});
