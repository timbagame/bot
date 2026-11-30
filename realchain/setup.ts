// Funds the bot wallets on the local validator: SOL airdrops, one SPL mint and
// one Token-2022 mint with a balance for alice, and WSOL for alice.
// @solana/spl-token is not in the bot's node_modules, so this uses the
// @solana-program/token and token-2022 clients and the bot's own token helpers.
import { writeFileSync } from "node:fs";
import {
  Connection,
  LAMPORTS_PER_SOL,
  SystemProgram,
  Transaction,
  addressOnlySigner,
  sendAndConfirmTransaction,
  toTransactionInstruction,
  type Keypair,
  type PublicKey,
  type TransactionInstruction,
} from "/app/src/utils/solana.ts";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddress,
} from "/app/src/utils/token-kit.ts";
import { SEEDS, TOKENS, USER_IDS, fromApp, throwaway, userKeypair } from "./keys.ts";

const RPC = process.env.VALIDATOR_RPC ?? "http://127.0.0.1:18899";
const OUT = process.env.OUT ?? "/out";
const connection = new Connection(RPC, "confirmed");
const token = await fromApp("@solana-program/token");
const token22 = await fromApp("@solana-program/token-2022");
const WSOL = "So11111111111111111111111111111111111111112";

const sol = (n: number) => Math.round(n * LAMPORTS_PER_SOL);

async function airdrop(to: PublicKey, lamports: number) {
  const before = BigInt(await connection.getBalance(to));
  await connection.requestAirdrop(to, lamports);
  for (let i = 0; i < 120; i++) {
    if (BigInt(await connection.getBalance(to)) >= before + BigInt(lamports)) return;
    await Bun.sleep(250);
  }
  throw new Error(`airdrop to ${to.toBase58()} did not land`);
}

async function send(instructions: TransactionInstruction[], signers: Keypair[]) {
  const tx = new Transaction().add(...instructions);
  return await sendAndConfirmTransaction(connection, tx, signers, { commitment: "confirmed" });
}

const payer = await throwaway(SEEDS.payer);
const users = {
  alice: await userKeypair(USER_IDS.alice),
  bob: await userKeypair(USER_IDS.bob),
  carol: await userKeypair(USER_IDS.carol),
};

await airdrop(payer.publicKey, sol(20));
await airdrop(users.alice.publicKey, sol(5));
await airdrop(users.bob.publicKey, sol(2));
await airdrop(users.carol.publicKey, sol(1));

async function makeMint(seed: number, decimals: number, programId: PublicKey, client: any) {
  const mint = await throwaway(seed);
  const rent = Number(await connection.getMinimumBalanceForRentExemption(82));
  const programAddress = programId.toBase58();
  await send(
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: rent,
        space: 82,
        programId,
      }),
      toTransactionInstruction(
        client.getInitializeMint2Instruction(
          { mint: mint.publicKey.toBase58(), decimals, mintAuthority: payer.publicKey.toBase58(), freezeAuthority: null },
          { programAddress },
        ),
      ),
    ],
    [payer, mint],
  );
  return mint.publicKey;
}

async function mintTo(mint: PublicKey, owner: PublicKey, raw: bigint, programId: PublicKey, client: any) {
  const ata = await getAssociatedTokenAddress(mint, owner, false, programId);
  await send(
    [
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata, owner, mint, programId),
      toTransactionInstruction(
        client.getMintToInstruction(
          { mint: mint.toBase58(), token: ata.toBase58(), mintAuthority: addressOnlySigner(payer.publicKey), amount: raw },
          { programAddress: programId.toBase58() },
        ),
      ),
    ],
    [payer],
  );
}

const splMint = await makeMint(SEEDS.splMint, TOKENS.spl.decimals, TOKEN_PROGRAM_ID, token);
const t22Mint = await makeMint(SEEDS.t22Mint, TOKENS.t22.decimals, TOKEN_2022_PROGRAM_ID, token22);
await mintTo(splMint, users.alice.publicKey, 1_000n * 10n ** 6n, TOKEN_PROGRAM_ID, token);
await mintTo(t22Mint, users.alice.publicKey, 500n * 10n ** 9n, TOKEN_2022_PROGRAM_ID, token22);

// WSOL for alice: the payer funds her WSOL account, then syncs it.
const { PublicKey: Pk } = await import("/app/src/utils/solana.ts");
const wsolMint = new Pk(WSOL);
const wsolAta = await getAssociatedTokenAddress(wsolMint, users.alice.publicKey, false, TOKEN_PROGRAM_ID);
await send(
  [
    createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, wsolAta, users.alice.publicKey, wsolMint),
    SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: wsolAta, lamports: sol(0.25) }),
    createSyncNativeInstruction(wsolAta),
  ],
  [payer],
);

const state = {
  rpc: RPC,
  wallets: {
    alice: users.alice.publicKey.toBase58(),
    bob: users.bob.publicKey.toBase58(),
    carol: users.carol.publicKey.toBase58(),
    outside: (await throwaway(SEEDS.outside)).publicKey.toBase58(),
  },
  mints: {
    [splMint.toBase58()]: { ...TOKENS.spl, program: "spl" },
    [t22Mint.toBase58()]: { ...TOKENS.t22, program: "token-2022" },
  },
  payer: payer.publicKey.toBase58(),
};
writeFileSync(`${OUT}/state.json`, JSON.stringify(state, null, 2));
console.log("[setup] done", JSON.stringify(state));
