import { afterEach, describe, expect, test } from "bun:test";
import * as contractIdl from "../src/utils/contract-idl";
import {
  restoreContractVersion,
  withContractVersion,
  withOtherContractVersion,
} from "./helpers/contract-version";

afterEach(restoreContractVersion);

describe("withOtherContractVersion", () => {
  test("a late finally from an earlier call keeps a later call on the other version", async () => {
    const own = contractIdl.contractVersion;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The earlier call stands for a test body that timed out and is still waiting.
    const earlier = withOtherContractVersion(() => gate);
    // The afterEach hook of the timed-out test.
    restoreContractVersion();
    expect(contractIdl.contractVersion).toBe(own);

    const seen: string[] = [];
    await withOtherContractVersion(async () => {
      seen.push(contractIdl.contractVersion);
      release();
      await earlier;
      seen.push(contractIdl.contractVersion);
    });

    const other = own === "0.3.0" ? "0.2.0" : "0.3.0";
    expect(seen).toEqual([other, other]);
    expect(contractIdl.contractVersion).toBe(own);
  });

  test("the version is the real one again after a body throws", async () => {
    const own = contractIdl.contractVersion;
    await expect(
      withOtherContractVersion(async () => {
        throw new Error("body failed");
      }),
    ).rejects.toThrow("body failed");
    expect(contractIdl.contractVersion).toBe(own);
  });
});

describe("withContractVersion", () => {
  test.each(["0.2.0", "0.3.0"] as const)("the body runs with version %s", async (version) => {
    const own = contractIdl.contractVersion;
    const seen: string[] = [];
    await withContractVersion(version, async () => {
      seen.push(contractIdl.contractVersion);
    });

    expect(seen).toEqual([version]);
    expect(contractIdl.contractVersion).toBe(own);
  });
});
