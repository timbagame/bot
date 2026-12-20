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

const launch = { auth_date: String(now), user: JSON.stringify({ id: 42 }) };
const valid = makeSigned(launch);
const verify = (raw: string) => verifyInitData(raw, "123", now, 300, publicKey);
const invalid = "Invalid Telegram launch";

test("launches accept unordered fields and fall back to the trimmed name for a bad handle", () => {
  const raw = makeSigned({
    ...launch,
    user: JSON.stringify({ id: 42, username: "!alice", first_name: "  Alice  " }),
  });
  const reversed = raw.split("&").reverse().join("&");
  expect(verify(reversed).displayName).toBe("Alice");
});

test("launch validation rejects malformed fields even with a matching test signature", () => {
  for (const botId of ["", "0123", "abc", "123x", "1".repeat(17)]) {
    expect(() => verifyInitData(makeSigned(launch, botId), botId, now, 300, publicKey)).toThrow(
      invalid,
    );
  }
  for (const name of ["!bad", "bad-key", "bad!"]) {
    expect(() => verify(makeSigned({ ...launch, [name]: "1" }))).toThrow(invalid);
  }
  for (const value of ["a\nb", "a\rb", "a\0b"]) {
    expect(() => verify(makeSigned({ ...launch, extra: value }))).toThrow(invalid);
  }
  for (const authDate of [0, -1, 1.5]) {
    const raw = makeSigned({ ...launch, auth_date: String(authDate) });
    expect(() => verifyInitData(raw, "123", 1, 300, publicKey)).toThrow(invalid);
  }
  for (const user of [null, { id: 0 }, { id: 42, is_bot: true }]) {
    expect(() => verify(makeSigned({ ...launch, user: JSON.stringify(user) }))).toThrow(invalid);
  }
  expect(() => verify(makeSigned({ auth_date: String(now) }))).toThrow(invalid);
});

test("launch input must be a string of up to 16384 characters with unique, well-encoded fields", () => {
  // Telegram omits hash from the signature, so these cases isolate the input checks.
  const full = (valid + "&hash=").padEnd(16384, "a");
  expect(verify(full).id).toBe("42");
  expect(() => verify(full + "a")).toThrow(invalid);
  for (const suffix of ["&hash=%ZZ", "&hash=%2", "&hash=a&hash=b", "&auth_date=1"]) {
    expect(() => verify(valid + suffix)).toThrow(invalid);
  }
  // Simulate a non-string value received from JSON at the bridge boundary.
  expect(() => verify(JSON.parse("null"))).toThrow(invalid);
});

test("the entire signature must be well formed and from the expected key", () => {
  const withoutSignature = valid.replace(/&signature=[^&]+/, "");
  for (const raw of [
    withoutSignature,
    withoutSignature + "&signature=short",
    valid.replace("signature=", "signature=!"),
    valid + "!",
  ]) {
    expect(() => verify(raw)).toThrow(invalid);
  }
  expect(() => verifyInitData(valid, "123", now)).toThrow(invalid);
});
