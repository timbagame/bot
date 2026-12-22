// Writes referral-claims.json: the transactions with which the TypeScript bot collects the fees of
// swaps. All addresses are made up.
//
// Run from the repository root: bun crates/timba-bot/fixtures/swaps/referral-claims.ts
import { createHash } from "node:crypto";
import { PublicKey, type Connection } from "../../../../src/utils/solana";
import {
  AccountLayout,
  AccountState,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../../../src/utils/token-kit";
import { REFERRAL_PROGRAM_ID, ReferralProvider } from "../../../../src/utils/referral-client";
import { getReferralConfig } from "../../../../src/utils/token-registry";

const key = (name: string): PublicKey => new PublicKey(createHash("sha256").update(name).digest());
const [payer, partner, project, base, admin] = ["payer", "partner", "project", "base", "admin"].map(
  key,
) as [PublicKey, PublicKey, PublicKey, PublicKey, PublicKey];
const referral = new PublicKey(getReferralConfig().referralAccount);

const programAccount = (kind: string, first: PublicKey, second: PublicKey) => ({
  owner: REFERRAL_PROGRAM_ID,
  data: Buffer.concat([
    createHash("sha256").update(`account:${kind}`).digest().subarray(0, 8),
    first.toBuffer(),
    second.toBuffer(),
  ]),
});
const programAccounts = new Map([
  [referral.toBase58(), programAccount("ReferralAccount", partner, project)],
  [project.toBase58(), programAccount("Project", base, admin)],
]);

const tokens = [
  { name: "one", program: TOKEN_PROGRAM_ID, amount: 5_000_000n },
  { name: "two", program: TOKEN_PROGRAM_ID, amount: 1n },
  { name: "three", program: TOKEN_2022_PROGRAM_ID, amount: 7n },
].map((token) => ({
  ...token,
  mint: key(`mint ${token.name}`),
  pubkey: key(`account ${token.name}`),
}));

const connection = {
  getAccountInfo: async (address: PublicKey) => programAccounts.get(address.toBase58()) ?? null,
  getTokenAccountsByOwner: async (_: PublicKey, { programId }: { programId: PublicKey }) => ({
    value: tokens
      .filter((token) => token.program.equals(programId))
      .map(({ pubkey, mint, amount, program }) => {
        const data = Buffer.alloc(AccountLayout.span);
        AccountLayout.encode(
          { mint, owner: referral, amount, state: AccountState.Initialized },
          data,
        );
        return { pubkey, account: { data, owner: program } };
      }),
  }),
  getLatestBlockhash: async () => ({ blockhash: key("blockhash").toBase58() }),
  getAddressLookupTable: async () => ({ value: null }),
} as unknown as Connection;

const transactions = await new ReferralProvider(connection).claimAllV2({
  payerPubKey: payer,
  referralAccountPubKey: referral,
});
const fixture = {
  payer: payer.toBase58(),
  accounts: [...programAccounts].map(([address, { data }]) => ({
    address,
    data: data.toString("base64"),
  })),
  tokens: tokens.map(({ pubkey, mint, amount, program }) => ({
    address: pubkey.toBase58(),
    mint: mint.toBase58(),
    amount: amount.toString(),
    program: program.toBase58(),
  })),
  transactions: transactions.map((transaction) =>
    Buffer.from(transaction.serialize()).toString("base64"),
  ),
};
await Bun.write(
  new URL("referral-claims.json", import.meta.url),
  `${JSON.stringify(fixture, null, 2)}\n`,
);
