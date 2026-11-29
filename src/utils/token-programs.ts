import { PublicKey } from "#solana";
import type { Connection } from "#solana";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";

export type TokenProgramDetection = {
  programId: PublicKey;
  isToken2022: boolean;
};

type AccountInfoLike = {
  owner?: PublicKey;
};

type AccountInfoLoader = Pick<Connection, "getAccountInfo">;

function isMissingMintAccount(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  return (
    typeof message === "string" &&
    /\bcould not find (?:the )?(?:account|mint)\b|\b(?:account|mint)(?: [1-9A-HJ-NP-Za-km-z]{32,44})?(?: was)? not found\b/i.test(
      message,
    )
  );
}

export function detectTokenProgram(
  connection: AccountInfoLoader,
  mint: string | PublicKey,
  preloadedAccountInfo: AccountInfoLike,
): Promise<TokenProgramDetection>;
export function detectTokenProgram(
  connection: AccountInfoLoader,
  mint: string | PublicKey,
  preloadedAccountInfo?: AccountInfoLike | null,
): Promise<TokenProgramDetection | null>;
export async function detectTokenProgram(
  connection: AccountInfoLoader,
  mint: string | PublicKey,
  preloadedAccountInfo?: AccountInfoLike | null,
): Promise<TokenProgramDetection | null> {
  try {
    const mintKey = typeof mint === "string" ? new PublicKey(mint) : mint;
    let accountInfo = preloadedAccountInfo;
    if (accountInfo == null) {
      try {
        accountInfo = await connection.getAccountInfo(mintKey);
      } catch (error) {
        if (isMissingMintAccount(error)) return null;
        throw error;
      }
    }

    if (!accountInfo) {
      return null;
    }

    if (!accountInfo.owner) {
      throw new Error(`Token mint ${mintKey.toBase58()} is missing an owner`);
    }

    const owner = accountInfo.owner as PublicKey & {
      equals?: (other: PublicKey) => boolean;
    };

    const isToken2022 = Boolean(
      owner && typeof owner.equals === "function" && owner.equals(TOKEN_2022_PROGRAM_ID),
    );

    if (!isToken2022) {
      const isLegacy = Boolean(
        owner && typeof owner.equals === "function" && owner.equals(TOKEN_PROGRAM_ID),
      );

      if (!isLegacy) {
        const ownerLabel = typeof owner.toBase58 === "function" ? owner.toBase58() : String(owner);
        throw new Error(
          `Token mint ${mintKey.toBase58()} is owned by an unknown program (${ownerLabel})`,
        );
      }
    }

    return {
      programId: isToken2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
      isToken2022,
    };
  } catch (error) {
    const mintAddress = typeof mint === "string" ? mint : mint.toBase58();
    console.log(`Error checking token program for ${mintAddress}:`, error);
    throw error;
  }
}
