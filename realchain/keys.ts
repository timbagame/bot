// Addresses and throwaway keypairs for the real-chain check.
// The bot's own node_modules (mounted at /app) supply every package.
import { createRequire } from "node:module";
import { Keypair } from "/app/src/utils/solana.ts";

const appRequire = createRequire("/app/src/bot.ts");
export const fromApp = async (name: string) => import(appRequire.resolve(name));

/** The public Hardhat test mnemonic. inside.sh gives the bot the same value. */
export const MNEMONIC = "test test test test test test test test test test test junk";

/** The keypair the bot derives for a Telegram user (WalletManager.getKeyPair). */
export async function userKeypair(telegramId: number): Promise<Keypair> {
  const { mnemonicToSeed } = await fromApp("bip39");
  const seed: Buffer = await mnemonicToSeed(MNEMONIC, String(telegramId));
  return await Keypair.fromSeed(seed.subarray(0, 32));
}

/** A deterministic throwaway keypair (seed = 32 copies of one byte). Not a real key. */
export const throwaway = async (byte: number): Promise<Keypair> =>
  await Keypair.fromSeed(new Uint8Array(32).fill(byte));

export const USER_IDS = { alice: 1001, bob: 1002, carol: 1003 } as const;
/**
 * Seed bytes: 8 = SPL mint, 9 = Token-2022 mint, 10 = setup payer and mint
 * authority, 11 = the outside withdraw address (it starts with no accounts).
 * The fake-chain harness's outside address is alice's own wallet here, so it is not used.
 */
export const SEEDS = { splMint: 8, t22Mint: 9, payer: 10, outside: 11 } as const;
export const TOKENS = {
  spl: { ticker: "RCS", decimals: 6, usd: 0.5 },
  t22: { ticker: "RCT", decimals: 9, usd: 2 },
} as const;
