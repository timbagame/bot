import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Connection } from "#solana";
import { WalletManager } from "../src/utils/wallet";
import { fake } from "./helpers/fakes";
import { stubInstantTimers, withinTestDeadline } from "./helpers/timers";

// One small, fast file: a mutant that stops sleep() from resolving fails here
// at the test deadline, before slower files that wait without a deadline.
const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let timers: ReturnType<typeof stubInstantTimers>;
beforeEach(() => {
  timers = stubInstantTimers();
});
afterEach(() => timers.restore());

test("sleep waits on one timer, and schedules none for a zero or negative wait", async () => {
  const wallet = WalletManager.createForTest(mnemonic, { connection: fake<Connection>() });

  await withinTestDeadline(wallet["sleep"](0), "zero sleep");
  await withinTestDeadline(wallet["sleep"](-1), "negative sleep");
  expect(timers.delays).toEqual([]);

  await withinTestDeadline(wallet["sleep"](1_000), "one-second sleep");
  expect(timers.delays).toEqual([1_000]);
});
