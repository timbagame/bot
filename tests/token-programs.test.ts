import { describe, test, expect, spyOn } from "bun:test";
import { Connection, PublicKey, SolanaJSONRPCError } from "#solana";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "#token";
import { detectTokenProgram } from "../src/utils/token-programs";

class StubConnection {
  constructor(private readonly owners: Record<string, PublicKey | null | undefined>) {}

  async getAccountInfo(pubkey: PublicKey) {
    const owner = this.owners[pubkey.toBase58()];
    if (owner === null) {
      return null;
    }
    if (typeof owner === "undefined") {
      return {};
    }
    return { owner } as any;
  }
}

describe("detectTokenProgram", () => {
  test("returns Token-2022 program when mint owned by Token-2022", async () => {
    const mint = new PublicKey("9wXc1ctv4EN6y7p6o1g2yDqvY9W6H3EAgL3rb9J6t22X");
    const conn = new StubConnection({ [mint.toBase58()]: TOKEN_2022_PROGRAM_ID });

    const result = await detectTokenProgram(conn as any, mint);
    expect(result).not.toBeNull();
    expect(result!.isToken2022).toBe(true);
    expect(result!.programId.equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
  });

  test("throws when mint owner is missing", async () => {
    const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const conn = new StubConnection({});

    await expect(detectTokenProgram(conn as any, mint)).rejects.toThrow(/missing an owner/);
  });

  test("uses provided account info without RPC lookup", async () => {
    const mint = new PublicKey("4Nd1mKaoE8Gk7fS3nFdo9szgjKfZstPg7EdMfFoKwA9u");
    const throwingConn = {
      async getAccountInfo() {
        throw new Error("should not call getAccountInfo");
      },
    };

    const result = await detectTokenProgram(throwingConn as any, mint, {
      owner: TOKEN_2022_PROGRAM_ID,
    });

    expect(result).not.toBeNull();
    expect(result!.isToken2022).toBe(true);
    expect(result!.programId.equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
  });

  test("recognizes a preloaded legacy owner and does not guess a malformed owner", async () => {
    const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const connection = new Connection("http://localhost:8899");
    const getAccount = spyOn(connection, "getAccountInfo").mockRejectedValue(
      new Error("unexpected lookup"),
    );
    const report = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await detectTokenProgram(connection, mint, { owner: TOKEN_PROGRAM_ID })).toEqual({
        programId: TOKEN_PROGRAM_ID,
        isToken2022: false,
      });
      await expect(
        detectTokenProgram(connection, mint, {
          owner: "provider-owner-string" as unknown as PublicKey,
        }),
      ).rejects.toThrow(
        `Token mint ${mint} is owned by an unknown program (provider-owner-string)`,
      );
      expect(getAccount).not.toHaveBeenCalled();
    } finally {
      report.mockRestore();
    }
  });

  test("returns null when mint account is missing", async () => {
    const mint = new PublicKey("2zsB6q5fkvMS4L7HhQTF19EaiqRkJWhGXZ6Q3A1tqhzd");
    const conn = new StubConnection({ [mint.toBase58()]: null });

    const result = await detectTokenProgram(conn as any, mint);
    expect(result).toBeNull();
  });

  test("throws when mint is owned by a non-token program", async () => {
    const mint = new PublicKey("7VFso2duJhy3ACRfjmqRriFwHjpRpPR4Kn6gdVd7FFzW");
    const randomOwner = new PublicKey("11111111111111111111111111111111");
    const conn = new StubConnection({ [mint.toBase58()]: randomOwner });

    await expect(detectTokenProgram(conn as any, mint)).rejects.toThrow(/unknown program/);
  });
  test("returns null when the RPC reports the mint account cannot be found", async () => {
    for (const failure of [
      new Error("Could not find account 2zsB6q5fkvMS4L7HhQTF19EaiqRkJWhGXZ6Q3A1tqhzd"),
      "Account NOT FOUND",
      "Mint 2zsB6q5fkvMS4L7HhQTF19EaiqRkJWhGXZ6Q3A1tqhzd was not found",
    ]) {
      const conn = {
        async getAccountInfo() {
          throw failure;
        },
      };

      const result = await detectTokenProgram(
        conn as any,
        "2zsB6q5fkvMS4L7HhQTF19EaiqRkJWhGXZ6Q3A1tqhzd",
      );
      expect(result).toBeNull();
    }
  });

  test("logs and rethrows unexpected RPC failures", async () => {
    const failure = new Error("503 Service Unavailable");
    const conn = {
      async getAccountInfo() {
        throw failure;
      },
    };
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(
        detectTokenProgram(conn as any, "2zsB6q5fkvMS4L7HhQTF19EaiqRkJWhGXZ6Q3A1tqhzd"),
      ).rejects.toBe(failure);
      expect(logSpy).toHaveBeenCalledWith(
        "Error checking token program for 2zsB6q5fkvMS4L7HhQTF19EaiqRkJWhGXZ6Q3A1tqhzd:",
        failure,
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  test.each([
    ["missing RPC method", new SolanaJSONRPCError({ code: -32601, message: "Method not found" })],
    ["missing RPC endpoint", "Endpoint NOT FOUND"],
    ["untyped provider failure", { status: 404 }],
    ["non-text failure that prints as a miss", { toString: (): string => "Account not found" }],
  ] as const)("reports %s rather than calling the mint absent", async (_name, failure) => {
    const mint = TOKEN_PROGRAM_ID;
    const connection = new Connection("http://localhost:8899");
    const lookup = spyOn(connection, "getAccountInfo").mockRejectedValue(failure);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(detectTokenProgram(connection, mint)).rejects.toBe(failure);
      expect(lookup).toHaveBeenCalledWith(mint);
      expect(log).toHaveBeenCalledWith(
        `Error checking token program for ${mint.toBase58()}:`,
        failure,
      );
    } finally {
      log.mockRestore();
      lookup.mockRestore();
    }
  });

  test("does not classify a malformed preloaded owner as a provider miss", async () => {
    const mint = TOKEN_PROGRAM_ID;
    const connection = new Connection("http://localhost:8899");
    const lookup = spyOn(connection, "getAccountInfo").mockRejectedValue(
      new Error("unexpected lookup"),
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(
        detectTokenProgram(connection, mint, {
          owner: "account not found" as unknown as PublicKey,
        }),
      ).rejects.toThrow(
        `Token mint ${mint.toBase58()} is owned by an unknown program (account not found)`,
      );
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      lookup.mockRestore();
    }
  });

  test("keeps the caller's key at the RPC boundary and reports canonical mint and owner addresses", async () => {
    class DisplayKey extends PublicKey {
      override toString(): string {
        return "display-only";
      }
    }

    const mint = new DisplayKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const owner = new DisplayKey("11111111111111111111111111111111");
    const connection = new Connection("http://localhost:8899");
    const lookup = spyOn(connection, "getAccountInfo").mockResolvedValue({
      owner,
      data: Buffer.alloc(0),
      executable: false,
      lamports: 0n,
      rentEpoch: 0n,
      space: 0n,
    });
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(detectTokenProgram(connection, mint)).rejects.toThrow(
        `Token mint ${mint.toBase58()} is owned by an unknown program (${owner.toBase58()})`,
      );
      expect(lookup.mock.calls[0]?.[0]).toBe(mint);
      expect(log).toHaveBeenCalledWith(
        `Error checking token program for ${mint.toBase58()}:`,
        expect.any(Error),
      );
    } finally {
      lookup.mockRestore();
      log.mockRestore();
    }
  });
});
