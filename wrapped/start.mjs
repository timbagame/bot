import { shareClient } from "./telegram/telegram.mjs";
import { snapshotLookup } from "./snapshot.mjs";
import { service } from "./server.mjs";
import { readFileSync } from "node:fs";
const env = process.env;
const year = Number(env.YEAR || 2026),
  cutoff = Number(env.CUTOFF);
if (
  !Number.isInteger(year) ||
  !Number.isSafeInteger(cutoff) ||
  cutoff > Date.now() / 1000 ||
  cutoff <= Date.UTC(year, 0, 1) / 1000 ||
  cutoff > Date.UTC(year + 1, 0, 1) / 1000
)
  throw Error("Set a valid exclusive CUTOFF in UTC seconds");
const allowed = new Set((env.PILOT_IDS || "").split(",").filter(Boolean));
if (!allowed.size || [...allowed].some((x) => !/^[1-9]\d{0,15}$/.test(x)))
  throw Error("Pilot IDs required");
if (env.TELEGRAM_TOKEN || env.BOT_TOKEN_FILE)
  throw Error("Do not supply Telegram credentials to Wrapped");
const botId = env.TELEGRAM_BOT_ID;
if (!/^[1-9]\d{0,15}$/.test(botId) || year !== 2026) throw Error("Invalid bot ID or year");
const prepare = shareClient(readFileSync(env.WRAPPED_SHARE_KEY_FILE, "utf8").trim());
service({
  botId,
  prepare,
  origin: env.PUBLIC_ORIGIN,
  allowed,
  lookup: snapshotLookup(JSON.parse(readFileSync(env.RECAP_FILE, "utf8")), allowed, year, cutoff),
}).listen(Number(env.PORT || 8787), "127.0.0.1");
