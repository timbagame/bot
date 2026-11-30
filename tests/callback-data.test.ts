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

test("keeps already-sent game buttons compatible with the current bot", () => {
  const input = { gameType: "giveaway" as const, amount: "1.25", creatorId: "42", players: 35 };
  const confirm = { ...input, timeoutSeconds: 600, minPlayers: 1, isPrivate: true };
  const timeout = { ...input, deltaMinutes: -1 };
  const minimum = { ...input, deltaPlayers: 1 };
  const visibility = { ...input, isPrivate: false };
  const amount = { gameType: input.gameType, amount: input.amount, creatorId: input.creatorId };

  expect(callback.encodeGameConfirmPayload(confirm)).toBe("cg|g|2:3h|z|go|1|1|n16");
  expect(callback.decodeGameConfirmPayload("cg|g|2:3h|z|go|1|1|n16")).toEqual(confirm);
  expect(callback.encodeTimeoutChangePayload(timeout)).toBe("ct|g|2:3h|z|-1|n16");
  expect(callback.decodeTimeoutChangePayload("ct|g|2:3h|z|-1|n16")).toEqual(timeout);
  expect(callback.encodeMinPlayersChangePayload(minimum)).toBe("cm|g|2:3h|z|1|n16");
  expect(callback.decodeMinPlayersChangePayload("cm|g|2:3h|z|1|n16")).toEqual(minimum);
  expect(callback.encodeVisibilityPayload(visibility)).toBe("cv|g|2:3h|z|0|n16");
  expect(callback.decodeVisibilityPayload("cv|g|2:3h|z|0|n16")).toEqual(visibility);
  expect(callback.encodePlayersSelectionPayload(input)).toBe("gp|g|2:3h|z|n16");
  expect(callback.decodePlayersSelectionPayload("gp|g|2:3h|z|n16")).toEqual(input);
  expect(callback.encodeAmountSelectionPayload(amount)).toBe("ga|g|2:3h|n16");
  expect(callback.decodeAmountSelectionPayload("ga|g|2:3h|n16")).toEqual(amount);
  expect(callback.encodeCustomPlayersPayload(amount)).toBe("gcp|g|2:3h|n16");
  expect(callback.decodeCustomPlayersPayload("gcp|g|2:3h|n16")).toEqual(amount);
});

test.each([
  ["zero", 0, "0", 0],
  ["negative zero", -0, "0", 0],
  ["round up", 1.5, "2", 2],
  ["upper safe integer", 9_007_199_254_740_991, "2gosa7pa2gv", 9_007_199_254_740_991],
] as const)("encodes the expected player count for %s", (_label, count, encoded, rounded) => {
  const input = { gameType: "coinflip" as const, amount: "0", creatorId: "0", players: count };
  expect(callback.encodePlayersSelectionPayload(input)).toBe(`gp|c|0:0|${encoded}|n0`);
  const decoded = callback.decodePlayersSelectionPayload(`gp|c|0:0|${encoded}|n0`);
  expect(decoded?.players).toBe(rounded);
  expect(decoded?.amount).toBe("0");
  expect(decoded?.creatorId).toBe("0");
});

test.each([
  ["negative", -1],
  ["negative fraction", -0.1],
  ["not a number", NaN],
  ["infinite", Infinity],
  ["outside the safe integer range", Number.MAX_SAFE_INTEGER + 1],
] as const)("rejects a %s unsigned player count", (_label, count) => {
  expect(callback.encodePlayersSelectionPayload({ ...base, players: count })).toBeNull();
});

test.each(["", "2"])("rejects an unknown visibility field '%s'", (value) => {
  expect(callback.decodeGameConfirmPayload(`cg|g|2:3h|z|go|1|${value}|n16`)).toBeNull();
  expect(callback.decodeVisibilityPayload(`cv|g|2:3h|z|${value}|n16`)).toBeNull();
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

test.each(["+5", " 5", "5+", "5!", ""])(
  "refuses the signed delta %p, which is not plain base 36",
  (delta) => {
    expect(callback.decodeTimeoutChangePayload(`ct|c|0:5|3|${delta}|n1`)).toBeNull();
  },
);

test("decodes a negative base 36 delta", () => {
  expect(callback.decodeTimeoutChangePayload("ct|c|0:5|3|-z|n1")).toEqual({
    gameType: "coinflip",
    amount: "5",
    players: 3,
    deltaMinutes: -35,
    creatorId: "1",
  });
});

test.each([
  ["15", "an amount without a scale separator"],
  ["74:1", "a scale above the mint decimal limit"],
  ["!:1", "a scale that is not base 36"],
])("refuses the encoded amount %p (%s)", (amount) => {
  expect(callback.decodeTimeoutChangePayload(`ct|c|${amount}|3|1|n1`)).toBeNull();
});

test("accepts the highest scale", () => {
  expect(callback.decodeTimeoutChangePayload("ct|c|73:1|3|1|n1")?.amount).toBe(
    "0." + "0".repeat(254) + "1",
  );
});

test("drops every trailing zero before it encodes an amount", () => {
  const payload = { gameType: "coinflip" as const, players: 3, deltaMinutes: 1, creatorId: "1" };
  expect(callback.encodeTimeoutChangePayload({ ...payload, amount: "1.500" })).toBe(
    "ct|c|1:f|3|1|n1",
  );
});

test("refuses callback data over the Telegram limit even when the fields are valid", () => {
  const data = `ct|c|0:5|3|1|n${"1".repeat(60)}`;
  expect(data.length).toBeGreaterThan(callback.CALLBACK_DATA_LIMIT);
  expect(callback.decodeTimeoutChangePayload(data)).toBeNull();
  expect(callback.decodeTimeoutChangePayload(data.slice(0, 64))).not.toBeNull();
});

test("refuses a negative count in an unsigned field", () => {
  const payload = callback.encodeGameConfirmPayload(confirm);
  if (!payload) throw new Error("Expected a valid fixture");
  // Players, timeout and minimum players are unsigned. "-1" is -1 in base 36.
  for (const index of [3, 4, 5]) {
    const parts = payload.split("|");
    parts[index] = "-1";
    expect(callback.decodeGameConfirmPayload(parts.join("|"))).toBeNull();
  }
});
