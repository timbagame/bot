import { mock } from "bun:test";
import { getContractCapabilities } from "@timbagame/protocol/contracts";
import * as contractIdl from "../../src/utils/contract-idl";

const CONTRACT_IDL_PATH = Bun.resolveSync("../../src/utils/contract-idl", import.meta.dir);

/**
 * Runs `body` with the other contract version and its capabilities. One test run (and so one
 * Stryker run) uses one version, so a test that checks both branches calls its body twice.
 */
export const withOtherContractVersion = async (body: () => Promise<void>): Promise<void> => {
  const real = { ...contractIdl };
  const other = real.contractVersion === "0.3.0" ? "0.2.0" : "0.3.0";
  mock.module(CONTRACT_IDL_PATH, () => ({
    ...real,
    contractVersion: other,
    contractCapabilities: getContractCapabilities(other),
  }));
  try {
    await body();
  } finally {
    mock.module(CONTRACT_IDL_PATH, () => real);
  }
};
