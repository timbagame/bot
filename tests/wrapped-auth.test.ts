import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { verifyInitData } from "../src/bot/wrapped-auth";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const now = 1797600000;

function makeSigned(fieldsObj: Record<string, string>, botId = "123") {
  const fields = new URLSearchParams(fieldsObj);
  fields.sort();
  const message = botId + ":WebAppData\n" + [...fields].map(([k, v]) => k + "=" + v).join("\n");
  fields.set("signature", sign(null, Buffer.from(message), privateKey).toString("base64url"));
  return fields.toString();
}

test("verifyInitData validates signatures, bounds, encoding, replay keys and display names", () => {
  const withHandle = makeSigned({
    auth_date: String(now),
    user: JSON.stringify({ id: 42, username: "alice_1", first_name: "Alice" }),
  });
  const parsed = verifyInitData(withHandle, "123", now, 300, publicKey);
  expect(parsed).toEqual({
    id: "42",
    authDate: now,
    replayKey: expect.stringMatching(/^[0-9a-f]{128}$/),
    displayName: "@alice_1",
  });

  // Boundary auth_date checks: exact maxAge (300) and exact future skew (30) succeed; 1s beyond fails.
  expect(verifyInitData(withHandle, "123", now + 300, 300, publicKey).id).toBe("42");
  expect(() => verifyInitData(withHandle, "123", now + 301, 300, publicKey)).toThrow(
    "Invalid Telegram launch",
  );
  expect(verifyInitData(withHandle, "123", now - 30, 300, publicKey).id).toBe("42");
  expect(() => verifyInitData(withHandle, "123", now - 31, 300, publicKey)).toThrow(
    "Invalid Telegram launch",
  );

  // First name sanitization strips control chars and @, normalizes NFC, and caps at 24 code points.
  const longFirst = "A\u0007@" + "é".repeat(30);
  const withFirst = makeSigned({
    auth_date: String(now),
    user: JSON.stringify({ id: 42, username: "bad-handle!", first_name: longFirst }),
  });
  const firstResult = verifyInitData(withFirst, "123", now, 300, publicKey);
  expect(firstResult.displayName).toBe("A" + "é".repeat(23));

  // Missing username and first_name yields empty displayName.
  const noName = makeSigned({
    auth_date: String(now),
    user: JSON.stringify({ id: 42 }),
  });
  expect(verifyInitData(noName, "123", now, 300, publicKey).displayName).toBe("");

  // Unsigned hash field is ignored by signature verification and excluded from replayKey.
  expect(verifyInitData(withHandle + "&hash=deadbeef", "123", now, 300, publicKey)).toEqual(parsed);
});

test("verifyInitData rejects malformed botId, encoding, duplicates, field names, control chars and bad users", () => {
  const valid = makeSigned({
    auth_date: String(now),
    user: JSON.stringify({ id: 42 }),
  });

  // Invalid botId formats
  for (const badBot of ["", "0123", "abc", "123x", "1".repeat(17)]) {
    expect(() => verifyInitData(valid, badBot, now, 300, publicKey)).toThrow();
  }
  // Invalid raw inputs, percent-encoding, size cap (>16384)
  expect(() => verifyInitData("x".repeat(16385), "123", now, 300, publicKey)).toThrow();
  expect(() => verifyInitData(valid + "&extra=%ZZ", "123", now, 300, publicKey)).toThrow();
  expect(() => verifyInitData(valid + "&extra=%2", "123", now, 300, publicKey)).toThrow();
  // Duplicate keys, invalid key names, newline/NUL values
  expect(() => verifyInitData(valid + "&auth_date=1", "123", now, 300, publicKey)).toThrow();
  expect(() => verifyInitData(valid + "&bad-key=1", "123", now, 300, publicKey)).toThrow();
  expect(() => verifyInitData(valid + "&extra=a%0Ab", "123", now, 300, publicKey)).toThrow();
  expect(() => verifyInitData(valid + "&extra=a%0Db", "123", now, 300, publicKey)).toThrow();
  expect(() => verifyInitData(valid + "&extra=a%00b", "123", now, 300, publicKey)).toThrow();
  // Missing / wrong-length / invalid signature
  expect(() =>
    verifyInitData(valid.replace(/signature=[^&]+/, "signature=short"), "123", now, 300, publicKey),
  ).toThrow();
  // Wrong signing key (default production Telegram key rejects fixture signature)
  expect(() => verifyInitData(valid, "123", now)).toThrow();
  // Invalid auth_date and user shapes
  expect(() =>
    verifyInitData(
      makeSigned({ auth_date: "0", user: JSON.stringify({ id: 42 }) }),
      "123",
      now,
      300,
      publicKey,
    ),
  ).toThrow();
  expect(() =>
    verifyInitData(
      makeSigned({ auth_date: String(now), user: JSON.stringify({ id: 0 }) }),
      "123",
      now,
      300,
      publicKey,
    ),
  ).toThrow();
  expect(() =>
    verifyInitData(
      makeSigned({ auth_date: String(now), user: JSON.stringify({ id: 42, is_bot: true }) }),
      "123",
      now,
      300,
      publicKey,
    ),
  ).toThrow();
  expect(() =>
    verifyInitData(makeSigned({ auth_date: String(now) }), "123", now, 300, publicKey),
  ).toThrow();
});
