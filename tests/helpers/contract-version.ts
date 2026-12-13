import { expect, mock } from "bun:test";
import { getContractCapabilities } from "@timbagame/protocol/contracts";
import * as contractIdl from "../../src/utils/contract-idl";

const CONTRACT_IDL_PATH = Bun.resolveSync("../../src/utils/contract-idl", import.meta.dir);

let restore: (() => void) | undefined;

/**
 * Puts the real `contract-idl` module back. Each test file that uses
 * `withOtherContractVersion` runs it in `afterEach`. Bun does not stop a test body that times
 * out: the body keeps running, and its `finally` block runs only when the body ends, which can
 * be during a later test. So the hook makes sure that the next test starts with the real
 * version.
 */
export const restoreContractVersion = (): void => {
  restore?.();
  restore = undefined;
};

/**
 * Runs `body` with the other contract version. One test run (and so one Stryker run) uses one
 * version, so a test that checks both branches calls its body twice.
 *
 * Only the `contractVersion` and `contractCapabilities` exports change. Code that reads the
 * version when its module loads keeps the real version. For example, `src/utils/pda.ts` makes
 * its `client` at load time.
 */
export const withOtherContractVersion = async (body: () => Promise<void>): Promise<void> => {
  const real = { ...contractIdl };
  const other = real.contractVersion === "0.3.0" ? "0.2.0" : "0.3.0";
  mock.module(CONTRACT_IDL_PATH, () => ({
    ...real,
    contractVersion: other,
    contractCapabilities: getContractCapabilities(other),
  }));
  const mine = (): void => {
    mock.module(CONTRACT_IDL_PATH, () => real);
  };
  restore = mine;
  try {
    // If mock.module stopped patching loaded modules, the body would run the real version twice.
    expect(contractIdl.contractVersion).toBe(other);
    expect(contractIdl.contractCapabilities).toEqual(getContractCapabilities(other));
    await body();
  } finally {
    // A body that ends after its test timed out must not undo the mock of a later call.
    if (restore === mine) restoreContractVersion();
  }
};

/**
 * Runs `body` with the given contract version: at once when the test run has that version,
 * else through `withOtherContractVersion`.
 */
export const withContractVersion = async (
  version: typeof contractIdl.contractVersion,
  body: () => Promise<void>,
): Promise<void> => {
  await (contractIdl.contractVersion === version ? body() : withOtherContractVersion(body));
};
