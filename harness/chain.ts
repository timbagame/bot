// Fixed, deterministic chain state for the fake Solana RPC.
// Imports use absolute paths into the bot's own node_modules (mounted at /app).
import bs58 from "/app/node_modules/bs58/src/esm/index.js";
import { getContractClient } from "/app/node_modules/@timbagame/protocol/dist/contracts/client/index.js";
import {
  getOracleEncoder,
  getGameTokenEncoder,
  findGameTokenPda,
} from "/app/node_modules/@timbagame/protocol/dist/contracts/v0.2.0/generated/index.js";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const PROGRAM_ID = "32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5";
export const OPERATOR = "Gq7ksxa7xYEUGzhyFSyWNt9tXJ2yR9vAAPwGrNJ2XLZf";

export const MINTS: Record<string, { ticker: string; decimals: number; supply: bigint; usd: number }> = {
  So11111111111111111111111111111111111111112: { ticker: "WSOL", decimals: 9, supply: 0n, usd: 150 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { ticker: "USDC", decimals: 6, supply: 10n ** 15n, usd: 1 },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { ticker: "USDT", decimals: 6, supply: 10n ** 15n, usd: 1.0002 },
  F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump: { ticker: "TIMBA", decimals: 6, supply: 10n ** 15n, usd: 0.0023456 },
  A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4: { ticker: "MAGAIBA", decimals: 8, supply: 10n ** 17n, usd: 0.00000123 },
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": { ticker: "WBTC", decimals: 8, supply: 10n ** 12n, usd: 98765.4321 },
};

// Every wallet holds the same balances so the run does not depend on key derivation.
export const SOL_LAMPORTS = 2_345_678_901;
export const HOLDINGS: Array<{ mint: string; raw: bigint }> = [
  { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", raw: 12_500_000n }, // 12.5 USDC
  { mint: "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump", raw: 1_234_567_890_000n }, // 1,234,567.89 TIMBA
  { mint: "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4", raw: 100_000n }, // 0.001 MAGAIBA
];

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};
const key = (a: string) => Buffer.from(bs58.decode(a));

export function mintData(mint: string): Buffer {
  const m = MINTS[mint]!;
  return Buffer.concat([
    u32(1),
    key(OPERATOR),
    u64(m.supply),
    Buffer.from([m.decimals, 1]),
    u32(0),
    Buffer.alloc(32),
  ]);
}

export function tokenAccountData(mint: string, owner: string, amount: bigint): Buffer {
  return Buffer.concat([
    key(mint),
    key(owner),
    u64(amount),
    u32(0),
    Buffer.alloc(32),
    Buffer.from([1]),
    u32(0),
    u64(0n),
    u64(0n),
    u32(0),
    Buffer.alloc(32),
  ]);
}

// Real associated token account address per (owner, mint).
import { getProgramDerivedAddress, getAddressEncoder } from "/app/node_modules/@solana/kit/dist/index.node.mjs";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const ataCache = new Map<string, string>();
export async function tokenAccountAddress(owner: string, mint: string): Promise<string> {
  const k = `${owner}:${mint}`;
  const hit = ataCache.get(k);
  if (hit) return hit;
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM as any,
    seeds: [enc.encode(owner as any), enc.encode(TOKEN_PROGRAM as any), enc.encode(mint as any)],
  });
  ataCache.set(k, pda);
  return pda;
}

let oraclePda = "";
const gameTokenPdas = new Map<string, string>();

export async function initChain() {
  const client = getContractClient("0.2.0");
  [oraclePda] = await client.findOraclePda({ programAddress: PROGRAM_ID });
  for (const mint of Object.keys(MINTS)) {
    const [pda] = await findGameTokenPda({ tokenMint: mint }, { programAddress: PROGRAM_ID });
    gameTokenPdas.set(pda, mint);
  }
}

export function oracleData(): Buffer {
  return Buffer.from(
    getOracleEncoder().encode({
      operator: OPERATOR,
      feePercentage: 5,
      oracleBufferTime: 3600n,
      maxTickets: 100,
      maxTimeout: 604800n,
      minTimeout: 60n,
    }),
  );
}

export type FakeAccount = { data: Buffer; owner: string; lamports: number; executable?: boolean };

// Owner index: token account address -> {owner, mint, amount}
const tokenAccounts = new Map<string, { owner: string; mint: string; raw: bigint }>();

const knownOwners = new Set<string>();
export async function holdingsFor(owner: string) {
  const out = [];
  for (const h of HOLDINGS) {
    const address = await tokenAccountAddress(owner, h.mint);
    tokenAccounts.set(address, { owner, mint: h.mint, raw: h.raw });
    out.push({ address, ...h });
  }
  knownOwners.add(owner);
  return out;
}
/** Register a wallet address so its token accounts exist before the bot asks for them. */
export async function noteOwner(address: string) {
  if (knownOwners.has(address) || accountFor(address)) return;
  try {
    await holdingsFor(address);
  } catch {
    // not a valid address
  }
}

export function accountFor(address: string): FakeAccount | null {
  if (address === oraclePda) return { data: oracleData(), owner: PROGRAM_ID, lamports: 1_000_000 };
  if (address === PROGRAM_ID)
    return { data: Buffer.alloc(36), owner: "BPFLoaderUpgradeab1e11111111111111111111111", lamports: 1, executable: true };
  const gtMint = gameTokenPdas.get(address);
  if (gtMint) {
    const m = MINTS[gtMint]!;
    const data = Buffer.from(
      getGameTokenEncoder().encode({ tokenMint: gtMint, vaultBump: 254, minAmount: 10n ** BigInt(m.decimals), feeAmount: 0n, enabled: m.ticker !== "USDT" }),
    );
    return { data, owner: PROGRAM_ID, lamports: 1_000_000 };
  }
  if (MINTS[address]) return { data: mintData(address), owner: TOKEN_PROGRAM, lamports: 1_461_600 };
  const ta = tokenAccounts.get(address);
  if (ta) return { data: tokenAccountData(ta.mint, ta.owner, ta.raw), owner: TOKEN_PROGRAM, lamports: 2_039_280 };
  return null;
}

export const isGameTokenPda = (a: string) => gameTokenPdas.has(a);
