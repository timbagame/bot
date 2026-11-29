import { describe, expect, test } from "bun:test";
import {
  JOIN_GAME_DISCRIMINATOR as JOIN_GAME_DISCRIMINATOR_V020,
  getOracleEncoder as getOracleEncoderV020,
  TIMBA_PROGRAM_ADDRESS as TIMBA_PROGRAM_ADDRESS_V020,
} from "@timbagame/protocol/contracts/v0.2.0/kit";
import {
  JOIN_GAME_DISCRIMINATOR as JOIN_GAME_DISCRIMINATOR_V030,
  getOracleEncoder as getOracleEncoderV030,
  TIMBA_PROGRAM_ADDRESS as TIMBA_PROGRAM_ADDRESS_V030,
} from "@timbagame/protocol/contracts/v0.3.0/kit";
import { Keypair, PublicKey, type Connection } from "#solana";
import { contractVersion } from "../src/utils/contract-idl";
import { createTimbaProgram } from "../src/utils/timba-program";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";

const publicKey = async () => (await Keypair.generate()).publicKey;

describe(`Timba ${contractVersion} generated client adapter`, () => {
  test("builds join_game with the selected generated client and account layout", async () => {
    const version030 = contractVersion === "0.3.0";
    const game = await publicKey();
    const player = await publicKey();
    const oracleOperator = await publicKey();
    const tokenMint = await publicKey();
    const gameVault = await publicKey();
    const gameVaultTokenAccount = await publicKey();
    const gameToken = await publicKey();
    const gameTokenAccount = await publicKey();
    const playerTokenAccount = await publicKey();
    const oracle = await publicKey();
    const program = createTimbaProgram({} as Connection);

    const instruction = await program.methods
      .joinGame()
      .accounts({
        game,
        player,
        oracleOperator,
        playerTokenAccount,
        oracle,
        ...(version030
          ? {
              gameVaultCtx: {
                tokenMint,
                gameVault,
                gameVaultTokenAccount,
                tokenProgram: TOKEN_PROGRAM_ID,
              },
            }
          : {
              gameTokenCtx: {
                tokenMint,
                gameToken,
                gameVault,
                gameTokenAccount,
                tokenProgram: TOKEN_PROGRAM_ID,
                associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
              },
            }),
      })
      .instruction();

    expect(program.programId.toBase58()).toBe(
      version030 ? TIMBA_PROGRAM_ADDRESS_V030 : TIMBA_PROGRAM_ADDRESS_V020,
    );
    expect([...instruction.data]).toEqual([
      ...(version030 ? JOIN_GAME_DISCRIMINATOR_V030 : JOIN_GAME_DISCRIMINATOR_V020),
    ]);
    expect(instruction.keys.map(({ pubkey }) => pubkey.toBase58())).toEqual(
      (version030
        ? [
            game,
            player,
            oracleOperator,
            tokenMint,
            gameVault,
            gameVaultTokenAccount,
            TOKEN_PROGRAM_ID,
            playerTokenAccount,
            oracle,
          ]
        : [
            game,
            player,
            oracleOperator,
            tokenMint,
            gameToken,
            gameVault,
            gameTokenAccount,
            TOKEN_PROGRAM_ID,
            ASSOCIATED_TOKEN_PROGRAM_ID,
            playerTokenAccount,
            oracle,
          ]
      ).map((key) => key.toBase58()),
    );
    // v0.3 only needs the player to sign.
    expect(instruction.keys[1]).toMatchObject({ isSigner: true, isWritable: !version030 });
    expect(instruction.keys[2]).toMatchObject({ isSigner: true, isWritable: false });
  });

  test("validates account ownership and discriminator before decoding", async () => {
    const version030 = contractVersion === "0.3.0";
    const programId = new PublicKey(
      version030 ? TIMBA_PROGRAM_ADDRESS_V030 : TIMBA_PROGRAM_ADDRESS_V020,
    );
    const address = await publicKey();
    const operator = await publicKey();
    const encoded = (version030 ? getOracleEncoderV030() : getOracleEncoderV020()).encode({
      operator: operator.toBase58(),
      feePercentage: 1,
      oracleBufferTime: 60n,
      maxTickets: 100,
      maxTimeout: 3_600n,
      minTimeout: 60n,
    });
    let owner = programId;
    let data: Uint8Array = Uint8Array.from(encoded);
    const connection = {
      getAccountInfo: async () => ({
        data,
        executable: false,
        lamports: 1n,
        owner,
        rentEpoch: 0n,
      }),
    } as unknown as Connection;
    const program = createTimbaProgram(connection);

    const oracle = await program.account.oracle.fetch(address);
    expect(oracle.operator.toBase58()).toBe(operator.toBase58());
    expect(oracle.minTimeout).toBe(60n);

    owner = await publicKey();
    await expect(program.account.oracle.fetch(address)).rejects.toThrow("is not owned");

    owner = programId;
    data = Uint8Array.from(encoded);
    data[0] = data[0]! ^ 0xff;
    await expect(program.account.oracle.fetch(address)).rejects.toThrow("discriminator");
  });

  test("fetchMultiple batches lookups in chunks of 100 and maps missing accounts to null", async () => {
    const version030 = contractVersion === "0.3.0";
    const programId = new PublicKey(
      version030 ? TIMBA_PROGRAM_ADDRESS_V030 : TIMBA_PROGRAM_ADDRESS_V020,
    );
    const operator = await publicKey();
    const encoded = (version030 ? getOracleEncoderV030() : getOracleEncoderV020()).encode({
      operator: operator.toBase58(),
      feePercentage: 1,
      oracleBufferTime: 60n,
      maxTickets: 100,
      maxTimeout: 3_600n,
      minTimeout: 60n,
    });
    const addresses = await Promise.all(Array.from({ length: 101 }, () => publicKey()));
    const chunkSizes: number[] = [];
    const connection = {
      getMultipleAccountsInfo: async (keys: PublicKey[], commitment: string) => {
        expect(commitment).toBe("confirmed");
        if (chunkSizes.length === 2 || keys.length === 0) {
          throw new Error("Unexpected RPC chunk");
        }
        chunkSizes.push(keys.length);
        return keys.map((key) =>
          key.equals(addresses[1]!)
            ? null
            : { data: Uint8Array.from(encoded), executable: false, lamports: 1n, owner: programId },
        );
      },
    } as unknown as Connection;
    const program = createTimbaProgram(connection);

    const results = await program.account.oracle.fetchMultiple(addresses);
    expect(chunkSizes).toEqual([100, 1]);
    expect(results).toHaveLength(101);
    expect(results[0]?.operator.toBase58()).toBe(operator.toBase58());
    expect(results[1]).toBeNull();
    expect(await program.account.oracle.fetchMultiple([])).toEqual([]);
    if (version030) {
      // Game-token accounts do not exist in 0.3.0; the batch helper short-circuits.
      expect(await program.account.gameToken.fetchMultiple([addresses[0]!])).toEqual([null]);
    }

    const foreign = createTimbaProgram({
      getMultipleAccountsInfo: async () => [
        { data: Uint8Array.from(encoded), executable: false, lamports: 1n, owner: operator },
      ],
    } as unknown as Connection);
    await expect(foreign.account.oracle.fetchMultiple([addresses[0]!])).rejects.toThrow(
      "is not owned",
    );
  });

  test.each([
    ["short", []],
    ["long", [null, null]],
    ["sparse", Array<null>(1)],
  ] as const)(
    "rejects a %s batch response instead of inventing missing accounts",
    async (_label, infos) => {
      const connection = { getMultipleAccountsInfo: async () => infos } as unknown as Connection;
      const program = createTimbaProgram(connection);
      await expect(program.account.game.fetchMultiple([await publicKey()])).rejects.toThrow(
        "Incomplete Timba account batch",
      );
    },
  );
});
