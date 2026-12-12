import { afterEach, describe, expect, test } from "bun:test";
import * as v020 from "@timbagame/protocol/contracts/v0.2.0/kit";
import * as v030 from "@timbagame/protocol/contracts/v0.3.0/kit";
import { Keypair, PublicKey, type Connection } from "#solana";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";
import { contractVersion } from "../src/utils/contract-idl";
import { TimbaAccountNotFoundError, createTimbaProgram } from "../src/utils/timba-program";
import { restoreContractVersion, withOtherContractVersion } from "./helpers/contract-version";
import { fake } from "./helpers/fakes";

type Version = "0.2.0" | "0.3.0";

// One test run uses one contract version. These tests name the version they check, so both
// versions are checked in every run.
const realVersion: Version = contractVersion;
const withVersion = async (version: Version, body: () => Promise<void>): Promise<void> => {
  if (version === realVersion) await body();
  else await withOtherContractVersion(body);
};

afterEach(restoreContractVersion);

const PROGRAM_ADDRESS = "32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5";
const key = async (): Promise<PublicKey> => (await Keypair.generate()).publicKey;

const fundsContext = async () => ({
  tokenMint: await key(),
  gameVault: await key(),
  gameToken: await key(),
  gameTokenAccount: await key(),
  gameVaultTokenAccount: await key(),
  tokenProgram: TOKEN_PROGRAM_ID,
  associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
});

/** The accounts that only one contract version passes to its token instructions. */
const versionAccounts = (
  version: Version,
  context: Awaited<ReturnType<typeof fundsContext>>,
): { present: PublicKey[]; absent: PublicKey[] } => {
  const v02 = [context.gameToken, context.gameTokenAccount, context.associatedTokenProgram];
  const v03 = [context.gameVaultTokenAccount];
  return version === "0.2.0" ? { present: v02, absent: v03 } : { present: v03, absent: v02 };
};

const addresses = (instruction: { keys: { pubkey: PublicKey }[] }): string[] =>
  instruction.keys.map(({ pubkey }) => pubkey.toBase58());
const signers = (instruction: { keys: { pubkey: PublicKey; isSigner: boolean }[] }): string[] =>
  instruction.keys.filter(({ isSigner }) => isSigner).map(({ pubkey }) => pubkey.toBase58());

const expectVersionAccounts = (
  instruction: { keys: { pubkey: PublicKey }[] },
  version: Version,
  context: Awaited<ReturnType<typeof fundsContext>>,
): void => {
  const all = addresses(instruction);
  const { present, absent } = versionAccounts(version, context);
  for (const account of present) expect(all).toContain(account.toBase58());
  for (const account of absent) expect(all).not.toContain(account.toBase58());
};

describe.each(["0.2.0", "0.3.0"] as const)("contract %s instruction builders", (version) => {
  const discriminators = {
    "0.2.0": {
      create: v020.INITIALIZE_GAME_DISCRIMINATOR,
      join: v020.JOIN_GAME_DISCRIMINATOR,
      refund: v020.UNJOIN_GAME_DISCRIMINATOR,
      close: v020.CLOSE_GAME_DISCRIMINATOR,
    },
    "0.3.0": {
      create: v030.CREATE_GAME_DISCRIMINATOR,
      join: v030.JOIN_GAME_DISCRIMINATOR,
      refund: v030.REFUND_PLAYER_DISCRIMINATOR,
      close: v030.CLOSE_GAME_DISCRIMINATOR,
    },
  }[version];

  test("createGame uses this version's instruction, accounts and program", () =>
    withVersion(version, async () => {
      const context = await fundsContext();
      const creator = await key();
      const oracleOperator = await key();

      const instruction = await createTimbaProgram(fake<Connection>())
        .methods.createGame(
          {
            gameType: { coinflip: {} },
            amount: 5_000n,
            maxTickets: 2,
            minTickets: 2,
            timeout: 60,
            isPrivate: false,
          },
          new Array<number>(32).fill(7),
        )
        .accounts({
          gameTokenCtx: context,
          game: await key(),
          creator,
          oracle: await key(),
          oracleOperator,
          creatorTokenAccount: await key(),
          systemProgram: new PublicKey("11111111111111111111111111111111"),
        })
        .instruction();

      expect(instruction.programId.toBase58()).toBe(PROGRAM_ADDRESS);
      expect([...instruction.data.subarray(0, 8)]).toEqual([...discriminators.create]);
      expectVersionAccounts(instruction, version, context);
      expect(signers(instruction).sort()).toEqual(
        [creator.toBase58(), oracleOperator.toBase58()].sort(),
      );
    }));

  test("joinGame uses this version's instruction, accounts and program", () =>
    withVersion(version, async () => {
      const context = await fundsContext();
      const player = await key();

      const instruction = await createTimbaProgram(fake<Connection>())
        .methods.joinGame()
        .accounts({
          gameVaultCtx: context,
          game: await key(),
          player,
          playerTokenAccount: await key(),
          oracle: await key(),
        })
        .instruction();

      expect(instruction.programId.toBase58()).toBe(PROGRAM_ADDRESS);
      expect([...instruction.data.subarray(0, 8)]).toEqual([...discriminators.join]);
      expectVersionAccounts(instruction, version, context);
      expect(signers(instruction)).toEqual([player.toBase58()]);
    }));

  test("refundPlayer uses this version's instruction, accounts and program", () =>
    withVersion(version, async () => {
      const context = await fundsContext();
      const authority = await key();
      const player = await key();

      const instruction = await createTimbaProgram(fake<Connection>())
        .methods.refundPlayer()
        .accounts({
          gameTokenCtx: context,
          game: await key(),
          player,
          authority,
          oracle: await key(),
          playerTokenAccount: await key(),
        })
        .instruction();

      expect(instruction.programId.toBase58()).toBe(PROGRAM_ADDRESS);
      expect([...instruction.data.subarray(0, 8)]).toEqual([...discriminators.refund]);
      expectVersionAccounts(instruction, version, context);
      expect(addresses(instruction)).toContain(player.toBase58());
      expect(signers(instruction)).toEqual([authority.toBase58()]);
    }));

  test("closeGame uses this version's instruction, accounts and program", () =>
    withVersion(version, async () => {
      const context = await fundsContext();
      const creator = await key();

      const instruction = await createTimbaProgram(fake<Connection>())
        .methods.closeGame()
        .accounts({
          gameVaultCtx: context,
          game: await key(),
          creator,
          oracle: await key(),
          creatorTokenAccount: await key(),
        })
        .instruction();

      expect(instruction.programId.toBase58()).toBe(PROGRAM_ADDRESS);
      expect([...instruction.data.subarray(0, 8)]).toEqual([...discriminators.close]);
      expectVersionAccounts(instruction, version, context);
      expect(signers(instruction)).toEqual([creator.toBase58()]);
    }));
});

describe("the fee withdrawal", () => {
  const withdrawal = async () => {
    const context = await fundsContext();
    const accounts = {
      gameTokenCtx: context,
      oracle: await key(),
      oracleOperator: await key(),
      oracleOperatorTokenAccount: await key(),
    };
    return {
      context,
      accounts,
      builder: createTimbaProgram(fake<Connection>()).methods.withdrawTokenFee().accounts(accounts),
    };
  };

  test("contract 0.2.0 withdraws from the game token account, signed by the oracle operator", () =>
    withVersion("0.2.0", async () => {
      const { context, accounts, builder } = await withdrawal();

      const instruction = await builder.instruction();

      expect(instruction.programId.toBase58()).toBe(PROGRAM_ADDRESS);
      expect([...instruction.data]).toEqual([...v020.WITHDRAW_TOKEN_FEE_DISCRIMINATOR]);
      expect(addresses(instruction).sort()).toEqual(
        [
          context.tokenMint,
          context.gameToken,
          context.gameVault,
          context.gameTokenAccount,
          context.tokenProgram,
          context.associatedTokenProgram,
          accounts.oracle,
          accounts.oracleOperator,
          accounts.oracleOperatorTokenAccount,
        ]
          .map((account) => account.toBase58())
          .sort(),
      );
      expect(signers(instruction)).toEqual([accounts.oracleOperator.toBase58()]);
    }));

  test("contract 0.3.0 has no fee withdrawal", () =>
    withVersion("0.3.0", async () => {
      const { builder } = await withdrawal();

      await expect(builder.instruction()).rejects.toThrow(
        "v0.3.0 transfers completion fees directly",
      );
    }));
});

describe("game token accounts", () => {
  const gameTokenChain = async () => {
    const tokenMint = await key();
    const address = await key();
    const data = Uint8Array.from(
      v020.getGameTokenEncoder().encode({
        tokenMint: tokenMint.toBase58(),
        minAmount: 5n,
        feeAmount: 7n,
        bump: 1,
        vaultBump: 2,
      } as Parameters<ReturnType<typeof v020.getGameTokenEncoder>["encode"]>[0]),
    );
    let reads = 0;
    const connection = fake<Connection>({
      getAccountInfo: async () => {
        reads += 1;
        return { owner: new PublicKey(PROGRAM_ADDRESS), data };
      },
    });
    return { tokenMint, address, connection, reads: () => reads };
  };

  test("contract 0.2.0 decodes a game token with its mint as a public key", () =>
    withVersion("0.2.0", async () => {
      const { tokenMint, address, connection } = await gameTokenChain();

      const gameToken = await createTimbaProgram(connection).account.gameToken.fetch(address);

      expect(gameToken.tokenMint).toBeInstanceOf(PublicKey);
      expect(gameToken.tokenMint.toBase58()).toBe(tokenMint.toBase58());
      expect(gameToken.minAmount).toBe(5n);
      expect(gameToken.feeAmount).toBe(7n);
    }));

  test("contract 0.3.0 has no game token and reads nothing", () =>
    withVersion("0.3.0", async () => {
      const { address, connection, reads } = await gameTokenChain();
      const { gameToken } = createTimbaProgram(connection).account;

      expect(await gameToken.fetchNullable(address)).toBeNull();
      expect(await gameToken.fetchMultiple([address, address])).toEqual([null, null]);
      expect(reads()).toBe(0);
    }));
});

describe("account reads", () => {
  const oracleData = async (): Promise<Uint8Array> => {
    const encoder = contractVersion === "0.3.0" ? v030.getOracleEncoder() : v020.getOracleEncoder();
    return Uint8Array.from(
      encoder.encode({
        operator: (await key()).toBase58(),
        feePercentage: 1,
        oracleBufferTime: 60n,
        maxTickets: 100,
        maxTimeout: 3_600n,
        minTimeout: 60n,
      }),
    );
  };
  const owner = new PublicKey(PROGRAM_ADDRESS);

  test("the program exposes the connection it reads from", () => {
    const connection = fake<Connection>();

    expect(createTimbaProgram(connection).provider.connection).toBe(connection);
  });

  test("a missing account error is named for its type", async () => {
    const address = await key();

    const error = new TimbaAccountNotFoundError(address);

    expect(error.name).toBe("TimbaAccountNotFoundError");
    expect(String(error)).toBe(
      `TimbaAccountNotFoundError: Account ${address.toBase58()} does not exist`,
    );
  });

  test("one account is read at confirmed commitment", async () => {
    const address = await key();
    const data = await oracleData();
    const reads: unknown[][] = [];
    const program = createTimbaProgram(
      fake<Connection>({
        getAccountInfo: async (...args: unknown[]) => {
          reads.push(args);
          return { owner, data };
        },
      }),
    );

    await program.account.oracle.fetch(address);

    expect(reads).toEqual([[address, "confirmed"]]);
  });

  test("all accounts of a type are listed at confirmed commitment, without context", async () => {
    const calls: unknown[][] = [];
    const program = createTimbaProgram(
      fake<Connection>({
        getProgramAccounts: async (...args: unknown[]) => {
          calls.push(args);
          return [];
        },
      }),
    );

    expect(await program.account.oracle.all()).toEqual([]);

    expect(calls).toHaveLength(1);
    const [programId, options] = calls[0] as [PublicKey, Record<string, unknown>];
    expect(programId.toBase58()).toBe(PROGRAM_ADDRESS);
    expect(options["commitment"]).toBe("confirmed");
    expect(options["withContext"]).toBe(false);
  });

  test.each([100, 200])(
    "%i accounts are read in full chunks, with no empty request",
    async (count) => {
      const data = await oracleData();
      const keys = await Promise.all(Array.from({ length: count }, key));
      const chunkSizes: number[] = [];
      const program = createTimbaProgram(
        fake<Connection>({
          getMultipleAccountsInfo: async (chunk: PublicKey[]) => {
            chunkSizes.push(chunk.length);
            return chunk.map(() => ({ owner, data }));
          },
        }),
      );

      expect(await program.account.oracle.fetchMultiple(keys)).toHaveLength(count);
      expect(chunkSizes).toEqual(new Array<number>(count / 100).fill(100));
    },
  );

  test("data shorter than the account type marker is rejected as the wrong type", async () => {
    const data = (await oracleData()).subarray(0, 7);
    const program = createTimbaProgram(
      fake<Connection>({ getAccountInfo: async () => ({ owner, data }) }),
    );

    await expect(program.account.oracle.fetch(await key())).rejects.toThrow(
      "Account discriminator does not match the expected Timba account type",
    );
  });

  test("a bigint amount and a text amount encode to the same game amount", async () => {
    const amounts: bigint[] = [];
    for (const amount of [12_345n, "12345", 12_345]) {
      const context = await fundsContext();
      const instruction = await createTimbaProgram(fake<Connection>())
        .methods.createGame(
          { gameType: { giveaway: {} }, amount, maxTickets: 3, minTickets: 1, timeout: 60n },
          new Array<number>(32).fill(0),
        )
        .accounts({
          gameTokenCtx: context,
          game: await key(),
          creator: await key(),
          oracle: await key(),
          oracleOperator: await key(),
          creatorTokenAccount: await key(),
          systemProgram: await key(),
        })
        .instruction();
      const decoder =
        contractVersion === "0.3.0"
          ? v030.getCreateGameInstructionDataDecoder()
          : v020.getInitializeGameInstructionDataDecoder();
      amounts.push(decoder.decode(instruction.data).amount);
    }

    expect(amounts).toEqual([12_345n, 12_345n, 12_345n]);
  });
});
