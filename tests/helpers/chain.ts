import type { EpochInfo } from "#solana";
import { fake } from "./fakes";

/**
 * The slot that fake RPC nodes answer status reads from. It is past the slot of every fake
 * epoch below, so an empty answer counts as one from a node that has seen the deadline.
 */
export const FRESH_SLOT = 5_000n;

/**
 * An epoch reply at `blockHeight`. Leaders skip slots, so the slot runs ahead of the height,
 * here by 1_000 unless the test gives the slot.
 */
export const epochAt = (
  blockHeight: number | bigint,
  absoluteSlot = BigInt(blockHeight) + 1_000n,
): EpochInfo => fake<EpochInfo>({ blockHeight: BigInt(blockHeight), absoluteSlot });

/** The genesis hash of a local validator, which is not mainnet. */
export const LOCAL_GENESIS_HASH = "local-validator-genesis";

/**
 * Answers every `getGenesisHash` request with LOCAL_GENESIS_HASH, so the bot knows that its
 * RPC serves a local cluster with no public fallback. Returns a function that restores fetch.
 */
export function stubLocalClusterFetch(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      if (method !== "getGenesisHash") throw new Error(`Unexpected recovery request ${method}`);
      return Response.json({ jsonrpc: "2.0", id: 1, result: LOCAL_GENESIS_HASH });
    },
    { preconnect: original.preconnect },
  );
  return () => {
    globalThis.fetch = original;
  };
}
