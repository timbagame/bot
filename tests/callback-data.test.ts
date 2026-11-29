import { expect, test } from "bun:test";
import fc from "fast-check";
import * as callback from "../src/utils/callback-data";

const base = { gameType: "coinflip" as const, amount: "0.0100200", creatorId: "9007199254740993" };
const common = { ...base, amount: "0.01002" };
const confirm = { ...base, players: 2, timeoutSeconds: 3600, minPlayers: 2, isPrivate: false };
const timeout = { ...base, players: 2, deltaMinutes: -20 };
const visibility = { ...base, players: 2, isPrivate: true };
const minimum = { ...base, players: 2, deltaPlayers: -1 };
const players = { ...base, players: 2 };

const fixtures = [
  {
    name: "confirmation",
    encode: () => callback.encodeGameConfirmPayload(confirm),
    decode: callback.decodeGameConfirmPayload,
    expected: { ...confirm, ...common },
    invalid: [1, 2, 3, 4, 5, 7],
  },
  {
    name: "timeout change",
    encode: () => callback.encodeTimeoutChangePayload(timeout),
    decode: callback.decodeTimeoutChangePayload,
    expected: { ...timeout, ...common },
    invalid: [1, 2, 3, 4, 5],
  },
  {
    name: "visibility",
    encode: () => callback.encodeVisibilityPayload(visibility),
    decode: callback.decodeVisibilityPayload,
    expected: { ...visibility, ...common },
    invalid: [1, 2, 3, 5],
  },
  {
    name: "minimum players",
    encode: () => callback.encodeMinPlayersChangePayload(minimum),
    decode: callback.decodeMinPlayersChangePayload,
    expected: { ...minimum, ...common },
    invalid: [1, 2, 3, 4, 5],
  },
  {
    name: "amount selection",
    encode: () => callback.encodeAmountSelectionPayload(base),
    decode: callback.decodeAmountSelectionPayload,
    expected: common,
    invalid: [1, 2, 3],
  },
  {
    name: "players selection",
    encode: () => callback.encodePlayersSelectionPayload(players),
    decode: callback.decodePlayersSelectionPayload,
    expected: { ...players, ...common },
    invalid: [1, 2, 3, 4],
  },
  {
    name: "custom players",
    encode: () => callback.encodeCustomPlayersPayload(base),
    decode: callback.decodeCustomPlayersPayload,
    expected: common,
    invalid: [1, 2, 3],
  },
];

for (const fixture of fixtures) {
  test("round-trips " + fixture.name + " and refuses malformed fields", () => {
    const payload = fixture.encode();
    if (!payload) throw new Error("Expected a valid fixture");
    expect(fixture.decode(payload)).toEqual(fixture.expected);
    expect(fixture.decode(undefined)).toBeNull();
    expect(fixture.decode(payload + "|")).toBeNull();
    expect(fixture.decode(payload.replace(/^[^|]+/, "unknown"))).toBeNull();
    for (const index of fixture.invalid) {
      const parts = payload.split("|");
      parts[index] = "!";
      expect(fixture.decode(parts.join("|"))).toBeNull();
    }
  });
}

test("includes the exact 64-byte Telegram boundary", () => {
  const payload = callback.encodeAmountSelectionPayload({
    ...base,
    amount: "1",
    creatorId: "x".repeat(40),
  });
  if (!payload) throw new Error("Expected the exact-limit payload");
  expect(Buffer.byteLength(payload)).toBe(64);
  expect(callback.isCallbackSafeLength(payload)).toBe(true);
  expect(
    callback.encodeAmountSelectionPayload({ ...base, amount: "1", creatorId: "x".repeat(41) }),
  ).toBeNull();
  expect(callback.isCallbackSafeLength("é".repeat(32))).toBe(true);
  expect(callback.isCallbackSafeLength("é".repeat(33))).toBe(false);
  expect(callback.isCallbackSafeLength("")).toBe(false);
});

test("round-trips Unicode creator IDs as text", () => {
  const payload = { ...base, gameType: "giveaway" as const, amount: "7", creatorId: "club-é-🟢" };
  expect(
    callback.decodeCustomPlayersPayload(callback.encodeCustomPlayersPayload(payload) ?? undefined),
  ).toEqual(payload);
});

test("matches creator IDs by their whole value and refuses empty encoded amounts", () => {
  const payload = { ...base, amount: "1", creatorId: "42players" };
  expect(
    callback.decodeAmountSelectionPayload(
      callback.encodeAmountSelectionPayload(payload) ?? undefined,
    ),
  ).toEqual(payload);
  for (const parts of [
    ["ga", "c", "0:", "n1"],
    ["ga", "c", "0:1", "n!"],
    ["ga", "c", "0:1", "n"],
    ["ga", "c", "", "n1"],
  ]) {
    expect(callback.decodeAmountSelectionPayload(parts.join("|"))).toBeNull();
  }
});

test("preserves token precision through the highest decimal count", () => {
  const valid = { ...base, amount: "0." + "0".repeat(254) + "1" };
  expect(
    callback.decodeAmountSelectionPayload(
      callback.encodeAmountSelectionPayload(valid) ?? undefined,
    ),
  ).toEqual(valid);
  expect(
    callback.encodeAmountSelectionPayload({ ...valid, amount: "0." + "0".repeat(255) + "1" }),
  ).toBeNull();
});

test("keeps decimal amounts exact through callback encoding", () => {
  fc.assert(
    fc.property(
      fc.bigInt({ min: 0n, max: 10n ** 20n }),
      fc.integer({ min: 0, max: 18 }),
      (value, scale) => {
        const divisor = 10n ** BigInt(scale);
        const integer = String(value / divisor);
        const places = String(value % divisor)
          .padStart(scale, "0")
          .replace(/0+$/, "");
        const amount = places ? integer + "." + places : integer;
        const payload = { ...base, amount: " 000" + amount + " ", creatorId: "12345" };
        expect(
          callback.decodeAmountSelectionPayload(
            callback.encodeAmountSelectionPayload(payload) ?? undefined,
          ),
        ).toEqual({ ...payload, amount });
      },
    ),
    { seed: 451 },
  );
});
