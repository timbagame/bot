import { describe, expect, test } from "bun:test";
import * as token2022 from "@solana-program/token-2022";
import { address } from "@solana/kit";
import {
  PublicKey,
  addressOnlySigner,
  toTransactionInstruction,
  type TransactionInstruction,
} from "../src/utils/solana";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createAssociatedTokenAccountInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddress,
} from "../src/utils/token-kit";

const key = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed));

const findOffCurveKey = (): PublicKey => {
  for (let seed = 1; seed < 255; seed += 1) {
    const candidate = key(seed);
    if (!PublicKey.isOnCurve(candidate.toBytes())) return candidate;
  }
  throw new Error("no off-curve key found");
};

describe("getAssociatedTokenAddress", () => {
  test("rejects off-curve owners unless explicitly allowed", async () => {
    const owner = findOffCurveKey();
    const mint = key(200);

    await expect(getAssociatedTokenAddress(mint, owner)).rejects.toThrow(
      "Token owner is off curve",
    );

    const allowed = await getAssociatedTokenAddress(mint, owner, true);
    expect(allowed).toBeInstanceOf(PublicKey);
    const repeat = await getAssociatedTokenAddress(mint, owner, true);
    expect(repeat.equals(allowed)).toBe(true);
  });
});

describe("createCloseAccountInstruction", () => {
  test("targets the Token-2022 program when asked and the classic program by default", () => {
    const account = key(21);
    const destination = key(22);
    const owner = key(23);

    const classic = createCloseAccountInstruction(account, destination, owner);
    const token2022 = createCloseAccountInstruction(
      account,
      destination,
      owner,
      [],
      TOKEN_2022_PROGRAM_ID,
    );

    expect(classic.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    expect(token2022.programId.equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
    expect(token2022.keys[0]!.pubkey.equals(account)).toBe(true);
    expect(token2022.keys[1]!.pubkey.equals(destination)).toBe(true);
    expect(token2022.keys[2]!.pubkey.equals(owner)).toBe(true);
    expect(token2022.keys[2]!.isSigner).toBe(true);
  });
});

// Only the partial WSOL unwrap uses the plain Create, after it closes the account in the same
// transaction. Every other path uses CreateIdempotent.
describe("createAssociatedTokenAccountInstruction", () => {
  test.each([
    ["the classic program by default", undefined, TOKEN_PROGRAM_ID],
    ["Token-2022 when asked", TOKEN_2022_PROGRAM_ID, TOKEN_2022_PROGRAM_ID],
  ])("builds a plain Create for %s", (_label, programId, expectedProgram) => {
    const [payer, ata, owner, mint] = [key(31), key(32), key(33), key(34)];

    const ix = createAssociatedTokenAccountInstruction(payer, ata, owner, mint, programId);

    expect(ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect(Array.from(ix.data)).toEqual([0]);
    expect(ix.keys.slice(0, 4).map((k) => k.pubkey.toBase58())).toEqual(
      [payer, ata, owner, mint].map((k) => k.toBase58()),
    );
    expect(ix.keys[4]?.pubkey.equals(new PublicKey("11111111111111111111111111111111"))).toBe(true);
    expect(ix.keys[5]?.pubkey.equals(expectedProgram)).toBe(true);
  });
});

// The Token-2022 library is the reference here: one builder serves both token programs, so each
// Token-2022 instruction must equal what the Token-2022 library builds for the same accounts.
describe("Token-2022 instructions", () => {
  const [payer, ata, owner, mint, source, destination] = [
    key(41),
    key(42),
    key(43),
    key(44),
    key(45),
    key(46),
  ] as const;
  const kitAddress = (publicKey: PublicKey) => address(publicKey.toBase58());
  const ataAccounts = {
    payer: addressOnlySigner(payer),
    ata: kitAddress(ata),
    owner: kitAddress(owner),
    mint: kitAddress(mint),
    tokenProgram: kitAddress(TOKEN_2022_PROGRAM_ID),
  };
  const shape = (instruction: TransactionInstruction) => ({
    program: instruction.programId.toBase58(),
    keys: instruction.keys.map(
      (meta) => `${meta.pubkey.toBase58()}:${meta.isSigner}:${meta.isWritable}`,
    ),
    data: [...instruction.data],
  });

  test.each([
    [
      "create associated account",
      () => createAssociatedTokenAccountInstruction(payer, ata, owner, mint, TOKEN_2022_PROGRAM_ID),
      () => token2022.getCreateAssociatedTokenInstruction(ataAccounts),
    ],
    [
      "create associated account if needed",
      () =>
        createAssociatedTokenAccountIdempotentInstruction(
          payer,
          ata,
          owner,
          mint,
          TOKEN_2022_PROGRAM_ID,
        ),
      () => token2022.getCreateAssociatedTokenIdempotentInstruction(ataAccounts),
    ],
    [
      "checked transfer",
      () =>
        createTransferCheckedInstruction(
          source,
          mint,
          destination,
          owner,
          1_234_567n,
          6,
          [],
          TOKEN_2022_PROGRAM_ID,
        ),
      () =>
        token2022.getTransferCheckedInstruction({
          source: kitAddress(source),
          mint: kitAddress(mint),
          destination: kitAddress(destination),
          authority: addressOnlySigner(owner),
          amount: 1_234_567n,
          decimals: 6,
        }),
    ],
    [
      "sync native",
      () => createSyncNativeInstruction(source, TOKEN_2022_PROGRAM_ID),
      () => token2022.getSyncNativeInstruction({ account: kitAddress(source) }),
    ],
    [
      "close account",
      () => createCloseAccountInstruction(source, destination, owner, [], TOKEN_2022_PROGRAM_ID),
      () =>
        token2022.getCloseAccountInstruction({
          account: kitAddress(source),
          destination: kitAddress(destination),
          owner: addressOnlySigner(owner),
        }),
    ],
  ])("%s matches the Token-2022 library", (_name, build, reference) => {
    const built = shape(build());

    expect(built).toEqual(shape(toTransactionInstruction(reference())));
    expect(built.data.length).toBeGreaterThan(0);
    expect(built.keys.length).toBeGreaterThan(0);
  });
});

describe("the program of each instruction", () => {
  const custom = key(77);
  const [a, b, c, d] = [key(51), key(52), key(53), key(54)] as const;

  test("a token instruction goes to the token program that the caller names", () => {
    expect(createTransferCheckedInstruction(a, b, c, d, 5, 0, [], custom).programId).toEqual(
      custom,
    );
    expect(createSyncNativeInstruction(a, custom).programId).toEqual(custom);
    expect(createCloseAccountInstruction(a, b, c, [], custom).programId).toEqual(custom);
  });

  test("a token instruction goes to the classic token program by default", () => {
    expect(createTransferCheckedInstruction(a, b, c, d, 5, 0).programId).toEqual(TOKEN_PROGRAM_ID);
    expect(createSyncNativeInstruction(a).programId).toEqual(TOKEN_PROGRAM_ID);
    expect(createCloseAccountInstruction(a, b, c).programId).toEqual(TOKEN_PROGRAM_ID);
  });

  test("an associated account instruction goes to the associated program that the caller names", () => {
    expect(
      createAssociatedTokenAccountInstruction(a, b, c, d, TOKEN_PROGRAM_ID, custom).programId,
    ).toEqual(custom);
    expect(
      createAssociatedTokenAccountIdempotentInstruction(a, b, c, d, TOKEN_PROGRAM_ID, custom)
        .programId,
    ).toEqual(custom);
    expect(createAssociatedTokenAccountIdempotentInstruction(a, b, c, d).programId).toEqual(
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );
  });

  test("a checked transfer carries the amount, the decimals and the owner as the only signer", () => {
    const transfer = createTransferCheckedInstruction(a, b, c, d, 258, 9);

    expect([...transfer.data]).toEqual([12, 2, 1, 0, 0, 0, 0, 0, 0, 9]);
    expect(transfer.keys.map((meta) => [meta.pubkey.toBase58(), meta.isSigner])).toEqual([
      [a.toBase58(), false],
      [b.toBase58(), false],
      [c.toBase58(), false],
      [d.toBase58(), true],
    ]);
  });
});
