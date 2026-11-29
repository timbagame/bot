import { expect, test } from "bun:test";
import { Keypair, PublicKey } from "#solana";
import { PDAManager } from "../src/utils/pda";

test("getOraclePDA derives expected address", async () => {
  const programId = (await Keypair.generate()).publicKey;
  const expected = (await PublicKey.findProgramAddress([Buffer.from("oracle")], programId))[0];
  const pda = await PDAManager.getOraclePDA(programId);
  expect(pda.toBase58()).toBe(expected.toBase58());
});

test("getGamePDA derives expected address", async () => {
  const programId = (await Keypair.generate()).publicKey;
  const randomHash = Buffer.alloc(32, 7);
  const expected = (
    await PublicKey.findProgramAddress([Buffer.from("game"), randomHash], programId)
  )[0];
  const pda = await PDAManager.getGamePDA(randomHash, programId);
  expect(pda.toBase58()).toBe(expected.toBase58());
});

test.each([0, 31, 33])("rejects a game hash with %i bytes", async (size) => {
  const program = new PublicKey("11111111111111111111111111111112");
  await expect(PDAManager.getGamePDA(Buffer.alloc(size), program)).rejects.toThrow(
    "Game random hash must be 32 bytes",
  );
});

test("uses the requested program and mint for both vault and legacy token addresses", async () => {
  const program = new PublicKey("11111111111111111111111111111112");
  const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const [vault] = await PublicKey.findProgramAddress(
    [Buffer.from("game_vault"), mint.toBuffer()],
    program,
  );
  const [token] = await PublicKey.findProgramAddress(
    [Buffer.from("game_token"), mint.toBuffer()],
    program,
  );
  expect(await PDAManager.getGameVaultPDA(mint, program)).toEqual(vault);
  expect(await PDAManager.getGameTokenPDA(mint, program)).toEqual(token);
  expect(vault.equals(token)).toBe(false);
});
