import { afterEach, expect, spyOn, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import type { FinanceLedgerSnapshot } from "../src/services/finance-ledger";
import type { TimbaProgram } from "../src/utils/timba-program";
import * as contractCapital from "../src/services/contract-capital";
import { FinanceLedgerService } from "../src/services/finance-ledger";
import { OracleClient } from "../src/utils/oracle";
import { PDAManager } from "../src/utils/pda";
import {
  botModule,
  restoreStubs,
  sendText,
  stub,
  useBotHarness,
  wallet,
} from "./helpers/bot-harness";
import { restoreContractVersion, withContractVersion } from "./helpers/contract-version";
import { fake } from "./helpers/fakes";
import { withinTestDeadline } from "./helpers/timers";

// The other test files of the bot check the contract version of the test run. These tests
// check the 0.2.0 branches in each run.

useBotHarness();

const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PROGRAM_ID = new PublicKey("11111111111111111111111111111112");

afterEach(() => {
  restoreContractVersion();
  botModule.__test_resetProgram();
});

test("contract 0.2.0 reads the minimum stake from the game token account of the mint", async () => {
  const fetched: string[] = [];
  botModule.__test_setProgram(
    fake<TimbaProgram>({
      programId: PROGRAM_ID,
      account: {
        gameToken: {
          fetch: async (address: PublicKey) => {
            fetched.push(address.toBase58());
            return { minAmount: 2_500_000n };
          },
        },
      },
    }),
  );
  const policySpy = spyOn(OracleClient.getInstance(wallet), "requireTokenPolicy");

  try {
    await withContractVersion("0.2.0", async () => {
      expect(await botModule.getTokenPolicyMinimumAmount(MINT, 6)).toEqual({
        formatted: 2.5,
        raw: 2_500_000,
        decimals: 6,
      });
    });
    const gameTokenPda = await PDAManager.getGameTokenPDA(new PublicKey(MINT), PROGRAM_ID);
    expect(fetched).toEqual([gameTokenPda.toBase58()]);
    expect(policySpy).not.toHaveBeenCalled();
  } finally {
    policySpy.mockRestore();
  }
});

test("contract 0.2.0 reads the contract capital from the game token accounts, with no policy mints", async () => {
  const ADMIN = 5_162_530;
  const operator = await Keypair.generate();
  stub(wallet, "getOperatorKeypair", async () => operator);
  const spies = [
    spyOn(FinanceLedgerService.prototype, "getSnapshot").mockResolvedValue(
      fake<FinanceLedgerSnapshot>({
        gameClaimable: [],
        swapClaimable: [],
        coverage: "complete",
        backfill: {
          totalSources: 1,
          completedSources: 1,
          processedTransactions: 3,
          lastError: null,
        },
      }),
    ),
    spyOn(console, "log").mockImplementation(() => {}),
  ];
  const capitalRead = Promise.withResolvers<void>();
  const capitalSpy = spyOn(contractCapital, "getContractCapitalLamports").mockImplementation(
    async () => {
      capitalRead.resolve();
      return 5_000_000n;
    },
  );
  const policiesSpy = spyOn(OracleClient.prototype, "getTokenPolicies");

  try {
    await withContractVersion("0.2.0", async () => {
      await sendText("/finance", { userId: ADMIN });
      // The report is built in the background. It reads the capital after the policy mints.
      await withinTestDeadline(capitalRead.promise, "the capital read");
    });

    expect(capitalSpy.mock.calls.map((call) => call.slice(2))).toEqual([[[], true]]);
    expect(policiesSpy).not.toHaveBeenCalled();
  } finally {
    for (const spy of [...spies, capitalSpy, policiesSpy]) spy.mockRestore();
    restoreStubs();
    botModule.__test_resetFinanceServices();
  }
});
