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
const bot = env.BOT_USERNAME || "timba_game_bot",
  slug = env.APP_SHORT_NAME;
if (!/^[a-z0-9_]{2,29}bot$/i.test(bot) || (slug && !/^[a-zA-Z0-9_]{3,30}$/.test(slug)))
  throw Error("Invalid launch settings");
const launchUrl =
  "https://t.me/" + bot + (slug ? "/" + slug + "?startapp=" : "?start=") + "wrapped_" + year;
const botToken = readFileSync(env.BOT_TOKEN_FILE, "utf8").trim();
const r = await fetch("https://api.telegram.org/bot" + botToken + "/getMe", {
  redirect: "error",
  signal: AbortSignal.timeout(8000),
})
  .then((r) => r.json())
  .catch(() => null);
if (!r?.ok || r.result.username.toLowerCase() !== bot.toLowerCase())
  throw Error("Bot identity check failed");
service({
  botToken,
  origin: env.PUBLIC_ORIGIN,
  allowed,
  lookup: snapshotLookup(JSON.parse(readFileSync(env.RECAP_FILE, "utf8")), allowed, year, cutoff),
  launchUrl,
}).listen(Number(env.PORT || 8787), "127.0.0.1");
