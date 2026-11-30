import { describe, expect, mock, test } from "bun:test";
import { PublicKey } from "#solana";
import { EVENT_DISCRIMINATORS } from "@timbagame/protocol/contracts/events";
import {
  LEGACY_PLAYER_REFUNDED_DISCRIMINATOR,
  decodeLegacyPlayerRefunded,
  decodeProgramEventLog,
  parseProgramEventLogs,
  parseProgramEventsFromTransaction,
} from "../src/utils/program-event-parser";
import { itemAt } from "./helpers/fakes";

const GAME = new PublicKey("11111111111111111111111111111112");
const PLAYER = new PublicKey("So11111111111111111111111111111111111111112");

test.each([
  [0, "coinflip"],
  [1, "giveaway"],
] as const)("adapts a published %s game type to the bot's %s data", (tag, name) => {
  const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const payload = Buffer.alloc(146);
  Buffer.from(EVENT_DISCRIMINATORS.GameCreated).copy(payload, 0);
  GAME.toBuffer().copy(payload, 8);
  PLAYER.toBuffer().copy(payload, 40);
  payload.writeUInt8(tag, 72);
  mint.toBuffer().copy(payload, 97);
  const fallback = mock(() => null);
  const event = decodeProgramEventLog(payload.toString("base64"), fallback);
  expect(event).toMatchObject({
    name: "GameCreated",
    data: { gameKey: GAME, creator: PLAYER, tokenMint: mint, gameType: { [name]: {} } },
  });
  expect(fallback).not.toHaveBeenCalled();
});

test("does not invent events from a missing transaction log", () => {
  const program = { programId: GAME };
  expect(parseProgramEventsFromTransaction(program, null)).toEqual([]);
  expect(parseProgramEventsFromTransaction(program, undefined)).toEqual([]);
});

/** Encode a pre-moved_participant v0.2 PlayerUnjoined program-data payload. */
function encodeLegacyPlayerRefunded(fields: {
  gameKey: PublicKey;
  player: PublicKey;
  totalAmount: bigint;
  ticketsCount: number;
  ticketIndex: number;
  lastSlot: bigint;
  timestamp: bigint;
}): string {
  const body = Buffer.alloc(96);
  let o = 0;
  body.set(fields.gameKey.toBytes(), o);
  o += 32;
  body.set(fields.player.toBytes(), o);
  o += 32;
  body.writeBigUInt64LE(fields.totalAmount, o);
  o += 8;
  body.writeUInt32LE(fields.ticketsCount, o);
  o += 4;
  body.writeUInt32LE(fields.ticketIndex, o);
  o += 4;
  body.writeBigUInt64LE(fields.lastSlot, o);
  o += 8;
  body.writeBigUInt64LE(fields.timestamp, o);
  return Buffer.concat([LEGACY_PLAYER_REFUNDED_DISCRIMINATOR, body]).toString("base64");
}

function encodeGameCompleted(feeAmount: bigint): string {
  const payload = Buffer.alloc(8 + 32 + 32 + 4 + 8 + 8 + 8);
  Buffer.from([103, 26, 106, 108, 240, 191, 179, 120]).copy(payload, 0);
  GAME.toBuffer().copy(payload, 8);
  PLAYER.toBuffer().copy(payload, 40);
  payload.writeUInt32LE(1, 72);
  payload.writeBigUInt64LE(10n, 76);
  payload.writeBigUInt64LE(feeAmount, 84);
  payload.writeBigUInt64LE(100n, 92);
  return payload.toString("base64");
}

describe("legacy PlayerRefunded layout", () => {
  test("decodes pre-moved_participant events with movedParticipant null", () => {
    // lastSlot LE first byte = 7 would be an invalid Option tag under the new layout.
    const log = encodeLegacyPlayerRefunded({
      gameKey: GAME,
      player: PLAYER,
      totalAmount: 1_000_000n,
      ticketsCount: 3,
      ticketIndex: 1,
      lastSlot: 7n,
      timestamp: 1_700_000_000n,
    });

    const event = decodeLegacyPlayerRefunded(log);
    expect(event).not.toBeNull();
    expect(event!.name).toBe("PlayerRefunded");
    expect((event!.data["gameKey"] as PublicKey).equals(GAME)).toBe(true);
    expect((event!.data["player"] as PublicKey).equals(PLAYER)).toBe(true);
    expect(event!.data["totalAmount"]).toBe(1_000_000n);
    expect(event!.data["ticketsCount"]).toBe(3);
    expect(event!.data["ticketIndex"]).toBe(1);
    expect(event!.data["movedParticipant"]).toBeNull();
    expect(event!.data["lastSlot"]).toBe(7n);
    expect(event!.data["timestamp"]).toBe(1_700_000_000n);
  });

  test("rejects current-layout (longer) payloads so the IDL handles them", () => {
    const legacy = Buffer.from(
      encodeLegacyPlayerRefunded({
        gameKey: GAME,
        player: PLAYER,
        totalAmount: 1n,
        ticketsCount: 0,
        ticketIndex: 0,
        lastSlot: 1n,
        timestamp: 2n,
      }),
      "base64",
    );
    // Option::None + rest already in buffer would be wrong size; append one byte.
    const longer = Buffer.concat([legacy, Buffer.from([0])]).toString("base64");
    expect(decodeLegacyPlayerRefunded(longer)).toBeNull();
  });

  test("does not recognize arbitrary data that happens to have the legacy length", () => {
    expect(decodeLegacyPlayerRefunded(Buffer.alloc(104).toString("base64"))).toBeNull();
  });
});

describe("decodeProgramEventLog", () => {
  test("adapts the moved participant in the current refund layout to a public key", () => {
    const movedParticipant = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const legacy = Buffer.from(
      encodeLegacyPlayerRefunded({
        gameKey: GAME,
        player: PLAYER,
        totalAmount: 40n,
        ticketsCount: 2,
        ticketIndex: 0,
        lastSlot: 17n,
        timestamp: 123n,
      }),
      "base64",
    );
    const payload = Buffer.concat([
      Buffer.from(EVENT_DISCRIMINATORS.PlayerRefunded),
      legacy.subarray(8, 88),
      Buffer.from([1]),
      movedParticipant.toBuffer(),
      legacy.subarray(88),
    ]);

    const event = decodeProgramEventLog(payload.toString("base64"));
    expect(event).toEqual({
      name: "PlayerRefunded",
      data: {
        gameKey: GAME,
        player: PLAYER,
        totalAmount: 40n,
        ticketsCount: 2,
        ticketIndex: 0,
        movedParticipant,
        lastSlot: 17n,
        timestamp: 123n,
      },
    });
  });

  test("uses legacy layout before current IDL so last_slot is not misread as Option", () => {
    const log = encodeLegacyPlayerRefunded({
      gameKey: GAME,
      player: PLAYER,
      totalAmount: 5n,
      ticketsCount: 1,
      ticketIndex: 0,
      // First byte 1 would look like Option::Some to the new layout.
      lastSlot: 1n,
      timestamp: 99n,
    });

    const currentCalled: string[] = [];
    const event = decodeProgramEventLog(log, (entry) => {
      currentCalled.push(entry);
      throw new Error("should not reach current IDL for exact legacy size");
    });

    expect(currentCalled).toEqual([]);
    expect(event?.data["movedParticipant"]).toBeNull();
    expect(event?.data["lastSlot"]).toBe(1n);
  });

  test("falls back to null when current IDL throws and payload is not legacy unjoin", () => {
    const event = decodeProgramEventLog("AAAA", () => {
      throw new Error("Invalid option movedParticipant");
    });
    expect(event).toBeNull();
  });

  test("returns current IDL events when decode succeeds", () => {
    const event = decodeProgramEventLog("payload", () => ({
      name: "GameCompleted",
      data: { feeAmount: 10n },
    }));
    expect(event).toEqual({ name: "GameCompleted", data: { feeAmount: 10n } });
  });
});

describe("parseProgramEventLogs", () => {
  test("decodes historical v0.2 fee events with the fallback coder", () => {
    const programId = new PublicKey("32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5");
    const operator = new PublicKey("11111111111111111111111111111112");
    const mint = new PublicKey("So11111111111111111111111111111111111111112");
    const payload = Buffer.alloc(8 + 32 + 32 + 8);
    Buffer.from([92, 98, 195, 90, 108, 129, 244, 119]).copy(payload, 0);
    operator.toBuffer().copy(payload, 8);
    mint.toBuffer().copy(payload, 40);
    payload.writeBigUInt64LE(123n, 72);

    const events = parseProgramEventLogs(programId, [
      `Program ${programId.toBase58()} invoke [1]`,
      `Program data: ${payload.toString("base64")}`,
      `Program ${programId.toBase58()} success`,
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]?.name).toBe("TokenFeeWithdrawn");
    expect((events[0]?.data["tokenMint"] as PublicKey).equals(mint)).toBe(true);
    expect(events[0]?.data["operator"]).toEqual(operator);
    expect(events[0]?.data["amount"]?.toString()).toBe("123");
  });

  test("recovers a legacy unjoin without aborting the log stream", () => {
    const programId = new PublicKey("32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5");
    const legacyLog = encodeLegacyPlayerRefunded({
      gameKey: GAME,
      player: PLAYER,
      totalAmount: 42n,
      ticketsCount: 2,
      ticketIndex: 1,
      lastSlot: 0x05n,
      timestamp: 123n,
    });

    const events = parseProgramEventLogs(programId, [
      `Program ${programId.toBase58()} invoke [1]`,
      `Program data: ${legacyLog}`,
      `Program ${programId.toBase58()} success`,
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]!.name).toBe("PlayerRefunded");
    expect(itemAt(events, 0).data["movedParticipant"]).toBeNull();
    expect(itemAt(events, 0).data["totalAmount"]).toBe(42n);
  });

  test("still surfaces fee events when a prior log would have thrown under the current IDL", () => {
    const programId = new PublicKey("32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5");
    const legacyLog = encodeLegacyPlayerRefunded({
      gameKey: GAME,
      player: PLAYER,
      totalAmount: 1n,
      ticketsCount: 0,
      ticketIndex: 0,
      lastSlot: 9n,
      timestamp: 1n,
    });
    const feeLog = encodeGameCompleted(7n);

    const events = parseProgramEventLogs(programId, [
      `Program ${programId.toBase58()} invoke [1]`,
      `Program data: ${legacyLog}`,
      `Program data: ${feeLog}`,
      `Program ${programId.toBase58()} success`,
    ]);

    expect(events.map((e) => e.name)).toEqual(["PlayerRefunded", "GameCompleted"]);
    expect(events[1]!.data["feeAmount"]).toBe(7n);
  });
  test("skips malformed program data without dropping later events", () => {
    const programId = new PublicKey("32Jr4JnXWvqq9GqPQynkooHsszaucUUvZfNLh2hdX2L5");
    const truncated = Buffer.concat([LEGACY_PLAYER_REFUNDED_DISCRIMINATOR, Buffer.alloc(10)]);

    const events = parseProgramEventLogs(programId, [
      `Program ${programId.toBase58()} invoke [1]`,
      `Program data: ${truncated.toString("base64")}`,
      `Program data: ${Buffer.alloc(104).toString("base64")}`,
      `Program data: ${encodeGameCompleted(3n)}`,
      `Program ${programId.toBase58()} success`,
    ]);

    expect(events.map((e) => e.name)).toEqual(["GameCompleted"]);
    expect(itemAt(events, 0).data["feeAmount"]).toBe(3n);
    expect(itemAt(events, 0).data["winner"]).toEqual(PLAYER);
    expect(itemAt(events, 0).data).not.toHaveProperty("gameType");
  });
});
