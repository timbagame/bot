import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  proveExpiredCreationAbsent,
  parseCreationProofCheckpoint,
  type CreationProofCheckpoint,
  type RecoveryRpc,
} from "../src/utils/game-creation-recovery";

const input = {
  signature: "original",
  blockhash: "hash10",
  lastValidBlockHeight: 13,
  gameAddress: "game",
};

function chain(slotFrom: number, slotTo: number) {
  const blocks = new Map<number, any>();
  for (let slot = slotFrom; slot <= slotTo; slot++)
    blocks.set(slot, {
      blockhash: `hash${slot}`,
      previousBlockhash: `hash${slot - 1}`,
      parentSlot: slot - 1,
      blockHeight: slot,
      signatures: [`unrelated${slot}`],
    });
  return blocks;
}

function rpcFor(blocks: Map<number, any>, tip: number, overrides: Record<string, unknown> = {}) {
  const rpc: RecoveryRpc = async (method, params) => {
    if (method in overrides) return overrides[method];
    switch (method) {
      case "getGenesisHash":
        return "chain";
      case "getSlot":
        return tip;
      case "getBlock":
        return blocks.get(params[0] as number) ?? null;
      case "getSignatureStatuses":
        return { value: [null] };
      case "getAccountInfo":
        return { context: { slot: tip }, value: null };
      case "isBlockhashValid":
        return { context: { slot: tip }, value: false };
      default:
        throw new Error(method);
    }
  };
  return rpc;
}

describe("restart jump to the expiry anchor", () => {
  // Tip is far enough past expiry (distance > 64) that the slot list is requested.
  const blocks = chain(10, 1_014);

  for (const [label, slots] of [
    ["not an array", { slots: [] }],
    ["an object with a length", { 0: 13, length: 1 }],
    ["empty", []],
    ["containing a non-integer slot", [1_000.5]],
    ["containing a negative slot", [-1]],
    ["containing a slot after the tip", [1_000, 2_000]],
    ["containing a text slot", ["1000"]],
    ["containing a text slot after a valid one", [1_000, "1001"]],
    ["not strictly increasing", [1_000, 1_000]],
    ["decreasing", [1_001, 1_000]],
  ] as const)
    test(`leaves the creation unproven with an invalid slot list (${label})`, async () => {
      const rpc = mock(rpcFor(blocks, 1_014, { getBlocks: slots }));
      expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(false);
      expect(
        rpc.mock.calls.filter(([method]) => method === "getBlock").map(([, [slot]]) => slot),
      ).toEqual([1_014]);
    });

  test("requests the intended finalized windows and accepts a one-slot candidate list", async () => {
    const shifted = { ...input, blockhash: "hash10000", lastValidBlockHeight: 10013 };
    const shiftedBlocks = chain(10000, 11014);
    const rpc = mock(rpcFor(shiftedBlocks, 11014, { getBlocks: [10014] }));
    expect(await proveExpiredCreationAbsent(shifted, rpc, rpc)).toBe(true);
    expect(rpc).toHaveBeenCalledWith("getBlocks", [8500, 11014, { commitment: "finalized" }]);
  });

  test("can walk to the original block at slot zero", async () => {
    const rpc = mock(rpcFor(chain(0, 1), 1));
    const origin = { ...input, blockhash: "hash0", lastValidBlockHeight: 0 };
    expect(await proveExpiredCreationAbsent(origin, rpc, rpc)).toBe(true);
    expect(
      rpc.mock.calls.filter(([method]) => method === "getBlock").map(([, [slot]]) => slot),
    ).toEqual([1, 1, 0]);
  });

  // Height equals slot, and expiry is height 13, so slot 14 is the first block after expiry.
  // A binary search over n slots reads at most ceil(log2(n + 1)) blocks and stops as soon
  // as its range is empty, even when the bound would allow another read.
  test.each<[string, number[], number[], boolean]>([
    ["one slot after expiry", [14], [14], true],
    ["two slots after expiry", [14, 15], [14], true],
    ["four slots after expiry", [14, 15, 16, 17], [15, 14], true],
    ["seven slots around expiry", [10, 11, 12, 13, 14, 15, 16], [13, 15, 14], true],
    ["four slots before expiry", [10, 11, 12, 13], [11, 12, 13], false],
  ])(
    "binary search over %s reads exactly the probe slots",
    async (_name, slots, probes, proven) => {
      const log: Array<[string, unknown]> = [];
      const recorded =
        (name: string): RecoveryRpc =>
        async (method, params) => {
          if (method === "getBlock") log.push([name, params[0]]);
          return rpcFor(blocks, 1_014, { getBlocks: slots })(method, params);
        };
      expect(
        await proveExpiredCreationAbsent(input, recorded("primary"), recorded("witness")),
      ).toBe(proven);
      const witnessRead = log.findIndex(([name]) => name === "witness");
      // The first primary read is the tip. The search probes follow it.
      const searchReads = log.slice(1, witnessRead < 0 ? undefined : witnessRead);
      expect(searchReads).toEqual(probes.map((slot) => ["primary", slot]));
      if (proven) expect(log[witnessRead]).toEqual(["witness", 14]);
    },
  );

  test("does not request a restart jump at the exact distance boundary", async () => {
    const rpc = mock(rpcFor(chain(10, 77), 77));
    expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(true);
    expect(rpc.mock.calls.some(([method]) => method === "getBlocks")).toBe(false);
  });

  test.each<[string, unknown]>([
    ["no candidate", [13]],
    ["missing probe block", [9]],
    ["past the tip", [10_000]],
  ])("does not prove an absence with %s after a restart", async (_label, slots) => {
    const rpc = rpcFor(blocks, 1014, { getBlocks: slots });
    expect(await proveExpiredCreationAbsent(input, rpc, rpc)).toBe(false);
  });
});

describe("resuming from a saved checkpoint", () => {
  const key = "game:original:hash10:13";
  const checkpoint: CreationProofCheckpoint = {
    key,
    genesis: "chain",
    anchor: { slot: 14, hash: "hash14", height: 14 },
    cursor: { slot: 12, hash: "hash12", height: 12 },
    checkedBlocks: 2,
  };

  test("resumes at the cursor when the saved chain still matches", async () => {
    const blocks = chain(10, 14);
    const rpc = rpcFor(blocks, 14);
    const saved: number[] = [];
    expect(
      await proveExpiredCreationAbsent(input, rpc, rpc, {
        checkpoint,
        save: (next) => saved.push(next.checkedBlocks),
      }),
    ).toBe(true);
    // Only the blocks after the cursor were walked: 12 -> 11 -> 10.
    expect(saved).toEqual([3, 4]);
  });

  test("can resume a checkpoint at its anchor before any blocks were checked", async () => {
    const rpc = mock(rpcFor(chain(10, 14), 14));
    const witness = rpcFor(chain(10, 14), 14);
    const atStart = { ...checkpoint, cursor: checkpoint.anchor, checkedBlocks: 0 };
    expect(
      await proveExpiredCreationAbsent(input, rpc, witness, {
        checkpoint: atStart,
        save: () => {},
      }),
    ).toBe(true);
    expect(rpc.mock.calls.some(([method]) => method === "getSlot")).toBe(false);
    expect(
      rpc.mock.calls.filter(([method]) => method === "getBlock").map(([, [slot]]) => slot),
    ).toEqual([14, 13, 12, 11, 10]);
  });

  test("a resumed batch spends only its new block allowance and preserves the next retry deadline", async () => {
    const rpc = mock(rpcFor(chain(10, 14), 14));
    const saved: CreationProofCheckpoint[] = [];
    const clock = spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const result = await proveExpiredCreationAbsent(input, rpc, rpc, {
        checkpoint,
        maxBlocks: 2,
        save: (state) => saved.push(state),
      }).catch((error: unknown) => error);
      expect(result).toMatchObject({ name: "RpcRetryLaterError", retryAt: 13_000 });
      expect(saved.map(({ cursor, checkedBlocks }) => [cursor.slot, checkedBlocks])).toEqual([
        [11, 3],
        [10, 4],
      ]);
      const finalCheckpoint = saved.at(-1);
      if (!finalCheckpoint) throw new Error("Expected a saved checkpoint at the original block");
      expect(
        await proveExpiredCreationAbsent(input, rpc, rpc, {
          checkpoint: finalCheckpoint,
          maxBlocks: 1,
          save: () => {},
        }),
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test.each<[string, Record<string, unknown>]>([
    ["the wrong genesis hash", { genesis: "wrong" }],
    ["a negative count", { checkedBlocks: -1, cursor: { slot: 12, hash: "hash12", height: 15 } }],
    ["a fractional count", { checkedBlocks: 2.5 }],
    ["a count inconsistent with the cursor height", { checkedBlocks: 1 }],
    ["a count of 256", { checkedBlocks: 256, cursor: { slot: 10, hash: "hash10", height: -242 } }],
    ["a cursor after its anchor", { cursor: { slot: 15, hash: "hash12", height: 12 } }],
    ["a missing cursor", { cursor: null }],
    ["a missing anchor", { anchor: null }],
    [
      "an anchor at the expiry height",
      { checkedBlocks: 1, anchor: { slot: 13, hash: "hash13", height: 13 } },
    ],
    ["an invalid slot", { anchor: { slot: "14", hash: "hash14", height: 14 } }],
    ["a negative cursor slot", { cursor: { slot: -1, hash: "hash12", height: 12 } }],
    ["an invalid cursor height", { cursor: { slot: 12, hash: "hash12", height: "12" } }],
    ["a numeric anchor hash", { anchor: { slot: 14, hash: 14, height: 14 } }],
    ["a missing cursor hash", { cursor: { slot: 12, height: 12 } }],
  ])("restarts rather than trusting a persisted checkpoint with %s", async (_label, patch) => {
    const rpc = mock(rpcFor(chain(10, 14), 14));
    const saved = parseCreationProofCheckpoint(JSON.stringify({ ...checkpoint, ...patch }));
    expect(
      await proveExpiredCreationAbsent(input, rpc, rpc, { checkpoint: saved, save: () => {} }),
    ).toBe(true);
    expect(rpc).toHaveBeenCalledWith("getSlot", [{ commitment: "finalized" }]);
  });

  test("a cursor block that no longer matches the saved hash is not trusted", async () => {
    const blocks = chain(10, 14);
    blocks.get(12).blockhash = "reorged-hash12";
    const rpc = rpcFor(blocks, 14);
    expect(await proveExpiredCreationAbsent(input, rpc, rpc, { checkpoint, save: () => {} })).toBe(
      false,
    );
  });

  test("a changed anchor height stops before consulting the witness", async () => {
    const blocks = chain(10, 14);
    blocks.get(14).blockHeight = 15;
    const primary = rpcFor(blocks, 14);
    const witness = mock(rpcFor(blocks, 14));
    expect(
      await proveExpiredCreationAbsent(input, primary, witness, { checkpoint, save: () => {} }),
    ).toBe(false);
    expect(witness.mock.calls.map(([method]) => method)).toEqual(["getGenesisHash"]);
  });

  test("a changed cursor height stops before reading its parent", async () => {
    const blocks = chain(10, 14);
    blocks.get(12).blockHeight = 13;
    const primary = mock(rpcFor(blocks, 14));
    const witness = rpcFor(blocks, 14);
    expect(
      await proveExpiredCreationAbsent(input, primary, witness, { checkpoint, save: () => {} }),
    ).toBe(false);
    expect(
      primary.mock.calls.filter(([method]) => method === "getBlock").map(([, [slot]]) => slot),
    ).toEqual([14, 12]);
  });

  test("a missing cursor block is not trusted", async () => {
    const blocks = chain(10, 14);
    blocks.delete(12);
    const rpc = rpcFor(blocks, 14);
    expect(await proveExpiredCreationAbsent(input, rpc, rpc, { checkpoint, save: () => {} })).toBe(
      false,
    );
  });
});

test("stops without reading the same block again when the finalized block is its own parent", async () => {
  const blocks = chain(10, 14);
  blocks.get(14).parentSlot = 14;
  const primary = mock(rpcFor(blocks, 14));
  const witness = rpcFor(blocks, 14);
  expect(await proveExpiredCreationAbsent(input, primary, witness)).toBe(false);
  expect(
    primary.mock.calls.filter(([method]) => method === "getBlock").map(([, [slot]]) => slot),
  ).toEqual([14]);
});

test("stops without consulting the witness when the finalized block is missing", async () => {
  const blocks = chain(10, 13);
  const primary = mock(rpcFor(blocks, 14));
  const witness = mock(rpcFor(blocks, 14));
  expect(await proveExpiredCreationAbsent(input, primary, witness)).toBe(false);
  expect(witness.mock.calls.map(([method]) => method)).toEqual(["getGenesisHash"]);
});

test.each([null, "14", -1, 14.5, Number.MAX_SAFE_INTEGER + 1])(
  "rejects an unusable finalized slot before asking for a block (%p)",
  async (slot) => {
    const blocks = chain(10, 14);
    const primary = mock(rpcFor(blocks, 14, { getSlot: slot }));
    const witness = rpcFor(blocks, 14);
    expect(await proveExpiredCreationAbsent(input, primary, witness)).toBe(false);
    expect(primary.mock.calls.map(([method]) => method)).toEqual(["getGenesisHash", "getSlot"]);
  },
);

test("rejects a negative parent slot without requesting a block for it", async () => {
  const blocks = chain(10, 14);
  blocks.get(14).parentSlot = -1;
  const primary = mock(rpcFor(blocks, 14));
  expect(await proveExpiredCreationAbsent(input, primary, rpcFor(blocks, 14))).toBe(false);
  expect(
    primary.mock.calls.filter(([method]) => method === "getBlock").map(([, [slot]]) => slot),
  ).toEqual([14]);
});

test.each([
  ["missing blockhash validity context", "isBlockhashValid", { value: false }],
  ["missing signature status response", "getSignatureStatuses", null],
  ["missing account context", "getAccountInfo", { value: null }],
] as const)("fails closed on %s", async (_label, method, result) => {
  const blocks = chain(10, 14);
  const primary = rpcFor(blocks, 14);
  const witness = rpcFor(blocks, 14, { [method]: result });
  expect(await proveExpiredCreationAbsent(input, primary, witness)).toBe(false);
});
