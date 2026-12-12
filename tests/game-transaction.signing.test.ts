import { describe, expect, test } from "bun:test";
import {
  SOLANA_ERROR__TRANSACTION__EXCEEDS_SIZE_LIMIT,
  SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING,
  address,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  isSolanaError,
  partiallySignTransactionWithSigners,
  verifySignature,
  type Transaction,
} from "@solana/kit";
import { Keypair, PublicKey, TransactionInstruction } from "#solana";
import {
  buildOracleSignableGameTransaction,
  decodeGameTransaction,
  finalizeOracleSignedGameTransaction,
  refreshGameTransaction,
} from "../src/utils/game-transaction";

const PROGRAM = new PublicKey("BPFLoader1111111111111111111111111111111111");
const BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const NEW_BLOCKHASH = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";

type Signer = Awaited<ReturnType<typeof Keypair.generate>>;

const prepare = async (creator: Signer, oracle: Signer, data = Uint8Array.of(1, 2, 3)) =>
  buildOracleSignableGameTransaction({
    instructions: [
      new TransactionInstruction({
        programId: PROGRAM,
        keys: [
          { pubkey: creator.publicKey, isSigner: true, isWritable: true },
          { pubkey: oracle.publicKey, isSigner: true, isWritable: false },
        ],
        data,
      }),
    ],
    creator,
    blockhash: { blockhash: BLOCKHASH, lastValidBlockHeight: 42 },
  });

/** The addresses whose signature is present and valid for the transaction message. */
const validSigners = async (transaction: Transaction): Promise<string[]> => {
  const valid: string[] = [];
  for (const [signer, signature] of Object.entries(transaction.signatures)) {
    if (
      signature &&
      (await verifySignature(
        await getPublicKeyFromAddress(address(signer)),
        signature,
        transaction.messageBytes,
      ))
    ) {
      valid.push(signer);
    }
  }
  return valid;
};

const lifetimeToken = (transaction: Transaction): string =>
  getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).lifetimeToken;

/** The compiled message without its blockhash: the accounts, the header and the instructions. */
const withoutBlockhash = (transaction: Transaction) => {
  const { lifetimeToken: _, ...message } = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes,
  );
  return message;
};

/** The transaction as the Oracle returns it: the Oracle signature only. */
const oracleOnly = async (txBase64: string, oracle: Signer): Promise<string> => {
  const decoded = decodeGameTransaction(txBase64);
  const unsigned = {
    ...decoded,
    signatures: Object.fromEntries(Object.keys(decoded.signatures).map((key) => [key, null])),
  } as Transaction;
  return getBase64EncodedWireTransaction(
    await partiallySignTransactionWithSigners([oracle], unsigned),
  );
};

describe("the transaction that the Oracle signs", () => {
  test("carries the given blockhash and a valid creator signature only", async () => {
    const creator = await Keypair.generate();
    const oracle = await Keypair.generate();

    const prepared = await prepare(creator, oracle);
    const transaction = decodeGameTransaction(prepared.txBase64);

    expect(lifetimeToken(transaction)).toBe(BLOCKHASH);
    expect([...transaction.messageBytes]).toEqual([...prepared.messageBytes]);
    expect(await validSigners(transaction)).toEqual([creator.publicKey.toBase58()]);
    expect(transaction.signatures[address(oracle.publicKey.toBase58())]).toBeNull();
  });
});

describe("the transaction after the Oracle signed it", () => {
  test("gets the creator signature when the Oracle returns only its own", async () => {
    const creator = await Keypair.generate();
    const oracle = await Keypair.generate();
    const prepared = await prepare(creator, oracle);

    const finalized = await finalizeOracleSignedGameTransaction({
      oracleSignedBase64: await oracleOnly(prepared.txBase64, oracle),
      expectedMessageBytes: prepared.messageBytes,
      creator,
    });

    expect((await validSigners(finalized)).sort()).toEqual(
      [creator.publicKey.toBase58(), oracle.publicKey.toBase58()].sort(),
    );
  });

  test("is refused as incomplete when the Oracle signature is missing", async () => {
    const creator = await Keypair.generate();
    const oracle = await Keypair.generate();
    const prepared = await prepare(creator, oracle);

    const failure = await finalizeOracleSignedGameTransaction({
      oracleSignedBase64: prepared.txBase64,
      expectedMessageBytes: prepared.messageBytes,
      creator,
    }).catch((error: unknown) => error);

    expect(isSolanaError(failure, SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING)).toBe(true);
  });

  test("is refused when it is larger than a Solana transaction can be", async () => {
    const creator = await Keypair.generate();
    const oracle = await Keypair.generate();
    const prepared = await prepare(creator, oracle, new Uint8Array(1_300));

    const failure = await finalizeOracleSignedGameTransaction({
      oracleSignedBase64: await oracleOnly(prepared.txBase64, oracle),
      expectedMessageBytes: prepared.messageBytes,
      creator,
    }).catch((error: unknown) => error);

    expect(isSolanaError(failure, SOLANA_ERROR__TRANSACTION__EXCEEDS_SIZE_LIMIT)).toBe(true);
  });

  test.each([
    ["one byte longer", (bytes: Uint8Array) => Uint8Array.of(...bytes, 0)],
    ["one byte shorter", (bytes: Uint8Array) => bytes.slice(0, -1)],
  ])("is refused when the expected message is %s", async (_name, change) => {
    const creator = await Keypair.generate();
    const oracle = await Keypair.generate();
    const prepared = await prepare(creator, oracle);

    await expect(
      finalizeOracleSignedGameTransaction({
        oracleSignedBase64: await oracleOnly(prepared.txBase64, oracle),
        expectedMessageBytes: change(prepared.messageBytes),
        creator,
      }),
    ).rejects.toThrow("Oracle changed the game transaction message");
  });
});

describe("a game transaction with a fresh blockhash", () => {
  test("keeps the instruction, takes the new blockhash and is signed again by the creator only", async () => {
    const creator = await Keypair.generate();
    const oracle = await Keypair.generate();
    const prepared = await prepare(creator, oracle);
    const original = decodeGameTransaction(prepared.txBase64);

    const refreshed = await refreshGameTransaction(
      prepared.txBase64,
      { blockhash: NEW_BLOCKHASH, lastValidBlockHeight: 99 },
      creator,
    );
    const transaction = decodeGameTransaction(refreshed.txBase64);

    expect(lifetimeToken(transaction)).toBe(NEW_BLOCKHASH);
    expect([...transaction.messageBytes]).toEqual([...refreshed.messageBytes]);
    expect(await validSigners(transaction)).toEqual([creator.publicKey.toBase58()]);
    expect(withoutBlockhash(transaction)).toEqual(withoutBlockhash(original));
  });
});
