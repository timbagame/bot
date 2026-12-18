import { createPublicKey, verify } from "node:crypto";

// Production key from https://core.telegram.org/bots/webapps#validating-data-for-third-party-use
const telegram = createPublicKey({
  key: Buffer.from(
    "302a300506032b6570032100e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d",
    "hex",
  ),
  format: "der",
  type: "spki",
});
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error("Invalid Telegram launch");
}
export function verifyInitData(
  raw: string,
  botId: string,
  now: number,
  maxAge = 300,
  key = telegram,
) {
  requireValid(
    /^[1-9]\d{0,15}$/.test(botId) &&
      typeof raw === "string" &&
      raw.length <= 16384 &&
      !/%(?![\da-f]{2})/i.test(raw),
  );
  const fields = new URLSearchParams(raw);
  const names = [...fields.keys()];
  requireValid(names.length === new Set(names).size);
  for (const [name, value] of fields)
    requireValid(/^[a-z0-9_]+$/i.test(name) && !/[\r\n\0]/.test(value));
  const signature = fields.get("signature");
  requireValid(signature && /^[a-zA-Z0-9_-]{86}(?:==)?$/.test(signature));
  const bytes = Buffer.from(signature, "base64url");
  fields.delete("signature");
  fields.delete("hash");
  fields.sort();
  const message = botId + ":WebAppData\n" + [...fields].map(([k, v]) => k + "=" + v).join("\n");
  requireValid(verify(null, Buffer.from(message), key, bytes));
  const authDate = Number(fields.get("auth_date"));
  requireValid(
    Number.isSafeInteger(authDate) &&
      authDate > 0 &&
      now - authDate <= maxAge &&
      authDate - now <= 30,
  );
  const user = JSON.parse(fields.get("user") ?? "null");
  requireValid(Number.isSafeInteger(user?.id) && user.id > 0 && !user.is_bot);
  const handle =
    typeof user.username === "string" && /^[a-z0-9_]{1,32}$/i.test(user.username)
      ? "@" + user.username
      : "";
  const first =
    typeof user.first_name === "string"
      ? [
          ...user.first_name
            .normalize("NFC")
            .replace(/[\p{C}@]/gu, "")
            .trim(),
        ]
          .slice(0, 24)
          .join("")
      : "";
  return {
    id: String(user.id),
    authDate,
    replayKey: bytes.toString("hex"),
    displayName: handle || first,
  };
}
