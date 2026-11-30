import { describe, expect, mock, test, vi } from "bun:test";
import {
  parseCreationProofCheckpoint,
  proveExpiredCreationAbsent,
  withCreationRebroadcast,
  getCreationRecoveryDelay,
  type RecoveryRpc,
} from "../src/utils/game-creation-recovery";

function fixture() {
  const blocks = new Map<number, any>();
  for (let slot = 10; slot <= 14; slot++)
    blocks.set(slot, {
      blockhash: `hash${slot}`,
      previousBlockhash: `hash${slot - 1}`,
      parentSlot: slot - 1,
      blockHeight: slot,
      signatures: [`unrelated${slot}`],
    });
  const input = {
    signature: "original",
    blockhash: "hash10",
    lastValidBlockHeight: 13,
    gameAddress: "game",
  };
  const rpc: RecoveryRpc = async (method, params) => {
    switch (method) {
      case "getGenesisHash":
        return "chain";
      case "getSlot":
        return 14;
      case "getBlock":
        return blocks.get(params[0] as number) ?? null;
      case "getSignatureStatuses":
        return { value: [null] };
      case "getAccountInfo":
        return { context: { slot: 14 }, value: null };
      case "isBlockhashValid":
        return { context: { slot: 14 }, value: false };
      default:
        throw new Error(method);
    }
  };
  return { input, rpc, blocks };
}

describe("Finalized creation absence proof", () => {
  test("requires every finalized block back to the exact transaction blockhash", async () => {
    const { input, rpc } = fixture();
    expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(true);
  });

  test("asks both RPCs for finalized proof with the exact anchor as the context floor", async () => {
    const { input, rpc } = fixture();
    const primary = mock(rpc);
    const witness = mock(rpc);
    expect(await proveExpiredCreationAbsent(input, primary, witness)).toBe(true);
    expect(primary).toHaveBeenCalledWith("getSlot", [{ commitment: "finalized" }]);
    for (const endpoint of [primary, witness]) {
      expect(endpoint).toHaveBeenCalledWith("getGenesisHash", []);
      expect(endpoint).toHaveBeenCalledWith("getBlock", [
        14,
        {
          commitment: "finalized",
          transactionDetails: "signatures",
          rewards: false,
          maxSupportedTransactionVersion: 0,
        },
      ]);
      expect(endpoint).toHaveBeenCalledWith("isBlockhashValid", [
        input.blockhash,
        {
          commitment: "finalized",
          minContextSlot: 14,
        },
      ]);
      expect(endpoint).toHaveBeenCalledWith("getSignatureStatuses", [
        [input.signature],
        { searchTransactionHistory: true },
      ]);
      expect(endpoint).toHaveBeenCalledWith("getAccountInfo", [
        input.gameAddress,
        {
          commitment: "finalized",
          minContextSlot: 14,
          encoding: "base64",
        },
      ]);
    }
  });

  test("height zero is a valid lifetime boundary", async () => {
    const { input, rpc, blocks } = fixture();
    for (const [slot, block] of blocks) block.blockHeight = slot - 10;
    expect(await proveExpiredCreationAbsent({ ...input, lastValidBlockHeight: 0 }, rpc, rpc)).toBe(
      true,
    );
  });
  test("a completed and closed game cannot be charged again when status indexes miss it", async () => {
    const { input, rpc, blocks } = fixture();
    blocks.get(12).signatures.push(input.signature);
    expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(false);
  });
  const invalidBlocks: Array<[string, (blocks: ReturnType<typeof fixture>["blocks"]) => unknown]> =
    [
      ["a missing block", (blocks) => blocks.delete(12)],
      [
        "no signature list",
        (blocks) => {
          blocks.get(12).signatures = undefined;
        },
      ],
      [
        "a malformed signature",
        (blocks) => {
          blocks.get(12).signatures = [23];
        },
      ],
      [
        "a different fork",
        (blocks) => {
          blocks.get(12).blockhash = "other-fork";
        },
      ],
      [
        "an inconsistent block height",
        (blocks) => {
          blocks.get(12).blockHeight = 1;
        },
      ],
      [
        "a non-integer parent slot",
        (blocks) => {
          blocks.get(12).parentSlot = 11.5;
        },
      ],
      [
        "a parent equal to its child",
        (blocks) => {
          blocks.get(12).parentSlot = 12;
        },
      ],
    ];
  for (const [label, mutate] of invalidBlocks)
    test(`history with ${label} leaves the original creation reserved`, async () => {
      const { input, rpc, blocks } = fixture();
      mutate(blocks);
      expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(false);
    });
  for (const [label, method, result] of [
    ["different chain", "getGenesisHash", "other-chain"],
    ["different anchor hash", "getBlock", { blockhash: "other-fork", blockHeight: 14 }],
    ["different anchor height", "getBlock", { blockhash: "hash14", blockHeight: 15 }],
    [
      "a finalized signature",
      "getSignatureStatuses",
      { value: [{ confirmationStatus: "finalized", err: null }] },
    ],
    ["missing status data", "getSignatureStatuses", {}],
    ["no status entries", "getSignatureStatuses", { value: [] }],
    ["multiple status entries", "getSignatureStatuses", { value: [null, null] }],
    ["an existing account", "getAccountInfo", { context: { slot: 14 }, value: { data: "exists" } }],
    ["absent account response", "getAccountInfo", null],
    ["an old account context", "getAccountInfo", { context: { slot: 12 }, value: null }],
    ["an invalid account context", "getAccountInfo", { context: { slot: "14" }, value: null }],
    ["a still-valid blockhash", "isBlockhashValid", { context: { slot: 14 }, value: true }],
    ["missing blockhash validity", "isBlockhashValid", null],
    ["an old validity context", "isBlockhashValid", { context: { slot: 13 }, value: false }],
  ] as const)
    test(`witness reporting ${label} blocks replacement`, async () => {
      const { input, rpc } = fixture();
      const witness: RecoveryRpc = (m, p) => (m === method ? Promise.resolve(result) : rpc(m, p));
      expect(await proveExpiredCreationAbsent(input, rpc, witness)).toBe(false);
    });
  test("RPC errors are not absence", async () => {
    const { input, rpc } = fixture();
    await expect(
      proveExpiredCreationAbsent(input, rpc, async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
  });
  test("invalid lifetimes are rejected before any RPC is contacted", async () => {
    const { input } = fixture();
    const calls: string[] = [];
    const rpc: RecoveryRpc = async (method) => {
      calls.push(method);
      return null;
    };
    for (const lastValidBlockHeight of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await proveExpiredCreationAbsent({ ...input, lastValidBlockHeight }, rpc, rpc)).toBe(
        false,
      );
    }
    expect(calls).toEqual([]);
  });
  test("history deeper than the bounded scan window is never treated as absence", async () => {
    const blocks = new Map<number, any>();
    for (let slot = 1; slot <= 300; slot++)
      blocks.set(slot, {
        blockhash: `hash${slot}`,
        previousBlockhash: `hash${slot - 1}`,
        parentSlot: slot - 1,
        blockHeight: slot,
        signatures: [],
      });
    const visited: number[] = [];
    const saved: number[] = [];
    const rpc: RecoveryRpc = async (method, params) => {
      switch (method) {
        case "getGenesisHash":
          return "chain";
        case "getSlot":
          return 300;
        case "getBlock":
          visited.push(params[0] as number);
          return blocks.get(params[0] as number) ?? null;
        case "getSignatureStatuses":
          return { value: [null] };
        case "getAccountInfo":
          return { context: { slot: 300 }, value: null };
        case "isBlockhashValid":
          return { context: { slot: 300 }, value: false };
        default:
          throw new Error(method);
      }
    };
    const input = {
      signature: "original",
      blockhash: "hash1",
      lastValidBlockHeight: 299,
      gameAddress: "game",
    };

    expect(
      await proveExpiredCreationAbsent(input, rpc, rpc, {
        save: (checkpoint) => saved.push(checkpoint.checkedBlocks),
      }),
    ).toBe(false);
    expect(Math.min(...visited)).toBe(44);
    expect(saved.at(-1)).toBe(256);
  });
  test("expired height alone is insufficient if the actual blockhash is still valid", async () => {
    const { input, rpc } = fixture();
    input.lastValidBlockHeight = 14;
    expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(false);
  });
});

test("rebroadcasts before confirmation timeout and stops after success", async () => {
  vi.useFakeTimers();
  const confirmation = Promise.withResolvers<string>();
  const rebroadcast = mock(async () => {});
  const result = withCreationRebroadcast(() => confirmation.promise, rebroadcast, 5);
  try {
    vi.advanceTimersByTime(4);
    expect(rebroadcast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(rebroadcast).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5);
    await Promise.resolve();
    expect(rebroadcast).toHaveBeenCalledTimes(2);
    confirmation.resolve("done");
    expect(await result).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10);
    expect(rebroadcast).toHaveBeenCalledTimes(2);
  } finally {
    confirmation.resolve("cleanup");
    await result;
    vi.useRealTimers();
  }
});

test("rebroadcast failures do not cancel confirmation or delay its result", async () => {
  vi.useFakeTimers();
  const confirmation = Promise.withResolvers<string>();
  const secondSend = Promise.withResolvers<void>();
  const rebroadcast = mock(async () => {});
  rebroadcast.mockRejectedValueOnce(new Error("RPC down")).mockReturnValue(secondSend.promise);
  const result = withCreationRebroadcast(() => confirmation.promise, rebroadcast, 5);
  try {
    vi.advanceTimersByTime(5);
    await Promise.resolve();
    expect(rebroadcast).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5);
    await Promise.resolve();
    expect(rebroadcast).toHaveBeenCalledTimes(2);
    confirmation.resolve("done");
    expect(await result).toBe("done");
    secondSend.resolve();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    confirmation.resolve("cleanup");
    secondSend.resolve();
    await result;
    vi.useRealTimers();
  }
});

test("restart recovery locates the expiry anchor instead of scanning all later blocks", async () => {
  const { input, rpc, blocks } = fixture();
  for (let slot = 15; slot <= 1014; slot++)
    blocks.set(slot, {
      blockhash: `hash${slot}`,
      previousBlockhash: `hash${slot - 1}`,
      parentSlot: slot - 1,
      blockHeight: slot,
      signatures: [],
    });
  let reads = 0;
  const restarted: RecoveryRpc = async (method, params) => {
    if (method === "getSlot") return 1014;
    if (method === "getBlocks") return [...blocks.keys()];
    if (method === "getBlock") reads++;
    return rpc(method, params);
  };
  expect(await proveExpiredCreationAbsent(input, restarted, restarted)).toBe(true);
  expect(reads).toBeLessThan(25);
});

test("confirmation returns while a rebroadcast read is stalled and cancels its later send", async () => {
  vi.useFakeTimers({ now: 1_000 });
  const confirmation = Promise.withResolvers<string>();
  const stalled = Promise.withResolvers<void>();
  const send = mock(() => {});
  const rebroadcast = mock(async (signal: AbortSignal) => {
    await stalled.promise;
    signal.throwIfAborted();
    send();
  });
  const result = withCreationRebroadcast(() => confirmation.promise, rebroadcast);
  try {
    vi.advanceTimersByTime(2_999);
    expect(rebroadcast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(rebroadcast).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(rebroadcast).toHaveBeenCalledTimes(1);
    confirmation.resolve("confirmed");
    expect(await result).toBe("confirmed");
    stalled.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    confirmation.resolve("cleanup");
    stalled.resolve();
    await result;
    vi.useRealTimers();
  }
});

test("retry timing follows the current transaction lifetime and keeps failed notifications prompt", () => {
  const old = { state: "unknown", created_at: 1, attempts: 20 };
  expect(getCreationRecoveryDelay(old, 1_000_000)).toBe(900_000);
  expect(getCreationRecoveryDelay({ ...old, transaction_prepared_at: 999_000 }, 1_000_000)).toBe(
    3_000,
  );
  expect(getCreationRecoveryDelay({ ...old, state: "failed" }, 1_000_000)).toBe(3_000);
  expect(getCreationRecoveryDelay({ ...old, attempts: 1 }, 180_000)).toBe(3_000);
  expect(getCreationRecoveryDelay({ ...old, attempts: 1 }, 180_001)).toBe(60_000);
});

describe("Checkpointed absence scans", () => {
  test("resumes after a batch and still inspects the remaining signatures", async () => {
    const { input, rpc, blocks } = fixture();
    let checkpoint: any;
    const save = (value: any) => {
      checkpoint = JSON.parse(JSON.stringify(value));
    };
    await expect(
      proveExpiredCreationAbsent(input, rpc, rpc, { save, maxBlocks: 2 }),
    ).rejects.toThrow("checkpointed");
    expect(checkpoint.cursor.slot).toBe(12);
    expect(checkpoint.checkedBlocks).toBe(2);
    const resumeCheckpoint = checkpoint;
    const visited: number[] = [];
    const resumed: RecoveryRpc = async (method, params) => {
      if (method === "getBlock") visited.push(params[0] as number);
      return rpc(method, params);
    };
    expect(await proveExpiredCreationAbsent(input, resumed, rpc, { checkpoint, save })).toBe(true);
    expect(visited).not.toContain(13);
    checkpoint = resumeCheckpoint;
    blocks.get(11).signatures.push(input.signature);
    expect(await proveExpiredCreationAbsent(input, rpc, rpc, { checkpoint, save })).toBe(false);
  });
  test("revalidates the anchor and discards checkpoints for other transactions", async () => {
    const { input, rpc, blocks } = fixture();
    let checkpoint: any;
    const save = (value: any) => {
      checkpoint = value;
    };
    await expect(
      proveExpiredCreationAbsent(input, rpc, rpc, { save, maxBlocks: 2 }),
    ).rejects.toThrow("checkpointed");
    blocks.get(14).blockhash = "changed";
    expect(await proveExpiredCreationAbsent(input, rpc, rpc, { checkpoint, save })).toBe(false);
    blocks.get(14).blockhash = "hash14";
    blocks.get(13).signatures.push("replacement");
    expect(
      await proveExpiredCreationAbsent({ ...input, signature: "replacement" }, rpc, rpc, {
        checkpoint,
        save,
      }),
    ).toBe(false);
  });
});

describe("parseCreationProofCheckpoint", () => {
  test("parses stored checkpoints and ignores empty or corrupt values", () => {
    const checkpoint = {
      key: "game:sig:hash:1",
      genesis: "chain",
      anchor: { slot: 3, hash: "hash3", height: 3 },
      cursor: { slot: 2, hash: "hash2", height: 2 },
      checkedBlocks: 1,
    };
    expect(parseCreationProofCheckpoint(JSON.stringify(checkpoint))).toEqual(checkpoint);
    expect(parseCreationProofCheckpoint(null)).toBeNull();
    expect(parseCreationProofCheckpoint(undefined)).toBeNull();
    expect(parseCreationProofCheckpoint("")).toBeNull();
    expect(parseCreationProofCheckpoint("{not json")).toBeNull();
  });
});
