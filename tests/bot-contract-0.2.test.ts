import { afterEach, expect, spyOn, test } from "bun:test";
import { PublicKey } from "#solana";
import type { FinanceLedgerSnapshot } from "../src/services/finance-ledger";
import type { TimbaProgram } from "../src/utils/timba-program";

// The bot reads the contract version once, when its modules load. Each module that reads
// the version is imported after this line.
const savedVersion = process.env["CONTRACT_VERSION"];
process.env["CONTRACT_VERSION"] = "0.2.0";
const { botModule, restoreStubs, sendText, stub, useBotHarness, wallet } =
  await import("./helpers/bot-harness");
const { Keypair } = await import("#solana");
const { fake } = await import("./helpers/fakes");
const { OracleClient } = await import("../src/utils/oracle");
const { PDAManager } = await import("../src/utils/pda");
if (savedVersion === undefined) delete process.env["CONTRACT_VERSION"];
else process.env["CONTRACT_VERSION"] = savedVersion;

useBotHarness();

const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PROGRAM_ID = new PublicKey("11111111111111111111111111111112");

afterEach(() => {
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
    expect(await botModule.getTokenPolicyMinimumAmount(MINT, 6)).toEqual({
      formatted: 2.5,
      raw: 2_500_000,
      decimals: 6,
    });
    const gameTokenPda = await PDAManager.getGameTokenPDA(new PublicKey(MINT), PROGRAM_ID);
    expect(fetched).toEqual([gameTokenPda.toBase58()]);
    expect(policySpy).not.toHaveBeenCalled();
  } finally {
    policySpy.mockRestore();
  }
});

test("contract 0.2.0 reads the contract capital from the game token accounts, with no policy mints", async () => {
  const { FinanceLedgerService } = await import("../src/services/finance-ledger");
  const contractCapital = await import("../src/services/contract-capital");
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
  const capitalSpy = spyOn(contractCapital, "getContractCapitalLamports").mockResolvedValue(
    5_000_000n,
  );
  const policiesSpy = spyOn(OracleClient.prototype, "getTokenPolicies");

  try {
    await sendText("/finance", { userId: ADMIN });
    await Bun.sleep(20);

    expect(capitalSpy.mock.calls.map((call) => call.slice(2))).toEqual([[[], true]]);
    expect(policiesSpy).not.toHaveBeenCalled();
  } finally {
    for (const spy of [...spies, capitalSpy, policiesSpy]) spy.mockRestore();
    restoreStubs();
    botModule.__test_resetFinanceServices();
  }
});
