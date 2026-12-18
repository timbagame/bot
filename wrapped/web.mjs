import { service } from "./server.mjs";
import { shareClient } from "./telegram/telegram.mjs";
import { randomUUID } from "node:crypto";
if (process.env.TELEGRAM_TOKEN || process.env.ORACLE_API_TOKEN)
  throw Error("Unexpected credentials");
const pending = new Map();
process.on("disconnect", () => process.exit(0));
process.on("message", ({ key, data, error }) => {
  const p = pending.get(key);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(key);
  if (error) p.reject(Error("Recap unavailable"));
  else p.resolve(data);
});
function lookup(_, initData) {
  return new Promise((resolve, reject) => {
    if (pending.size >= 64) throw Error("Busy");
    const key = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(key);
      reject(Error("Timeout"));
    }, 50000);
    pending.set(key, { timer, resolve, reject });
    process.send({ key, initData });
  });
}
service({
  botId: process.env.TELEGRAM_BOT_ID,
  origin: process.env.WRAPPED_ORIGIN,
  lookup,
  prepare: shareClient(process.env.WRAPPED_SHARE_KEY),
}).listen(8787, "0.0.0.0");
