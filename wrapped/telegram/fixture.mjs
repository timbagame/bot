import { generateKeyPairSync, sign } from "node:crypto";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
export { publicKey };
export function signed(user, time, botId = "123") {
  const fields = new URLSearchParams({
    auth_date: String(time),
    start_param: "wrapped_2026",
    user: JSON.stringify(user),
  });
  const message = botId + ":WebAppData\n" + [...fields].map(([k, v]) => k + "=" + v).join("\n");
  fields.set("signature", sign(null, Buffer.from(message), privateKey).toString("base64url"));
  fields.set("hash", "a".repeat(64));
  return fields.toString();
}
