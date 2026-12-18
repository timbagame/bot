import { planWrappedInvite } from "./campaign.ts";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function links({ botUsername, shortName, year, origin }, kind) {
  if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw Error("Invalid HTTPS origin");
  if (
    !/^[a-z0-9_]{2,29}bot$/i.test(botUsername) ||
    !/^20\d\d$/.test(String(year)) ||
    (shortName && !/^[A-Za-z0-9_]{3,30}$/.test(shortName))
  )
    throw Error("Invalid campaign");
  const prefix = "https://t.me/" + botUsername;
  const url = shortName
    ? prefix + "/" + shortName + "?startapp=wrapped_" + year
    : prefix + "?start=wrapped_" + year;
  return kind === "private"
    ? { text: "Open my Wrapped", web_app: { url: origin + "/" } }
    : { text: shortName ? "Open my Wrapped" : "Get my Wrapped in private", url };
}
export function invite(config, destination) {
  const plan = planWrappedInvite(
    { ...config, shortName: config.shortName || "recap" },
    destination,
    { nowMs: Date.now(), nextSlotMs: 0, reserved: new Set() },
  );
  if (plan.status !== "ready") return plan;
  plan.message.reply_markup.inline_keyboard = [[links(config, destination.kind)]];
  return plan;
}
export async function deliver(plan, db, send, now = Date.now()) {
  if (plan.status !== "ready") return plan.status;
  db.exec(
    "CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY,state TEXT); CREATE TABLE IF NOT EXISTS throttle(id INTEGER PRIMARY KEY,until_ms INTEGER); BEGIN IMMEDIATE",
  );
  try {
    if (db.prepare("SELECT state FROM sent WHERE key=?").get(plan.key)) {
      db.exec("ROLLBACK");
      return "duplicate";
    }
    if (db.prepare("SELECT until_ms FROM throttle WHERE id=1").get()?.until_ms > now) {
      db.exec("ROLLBACK");
      return "deferred";
    }
    db.prepare("INSERT INTO sent VALUES (?, 'uncertain')").run(plan.key);
    db.prepare("INSERT OR REPLACE INTO throttle VALUES(1,?)").run(now + 1000);
    db.exec("COMMIT");
  } catch {
    db.exec("ROLLBACK");
    throw Error("Reservation failed");
  }
  let result;
  try {
    result = await send({ chat_id: plan.chatId, ...plan.message });
  } catch {
    return "uncertain";
  }
  if (result?.error_code === 429) {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE throttle SET until_ms=max(until_ms,?) WHERE id=1").run(
      Date.now() + 1000 * Math.max(1, Number(result.parameters?.retry_after) || 60),
    );
    db.prepare("DELETE FROM sent WHERE key=?").run(plan.key);
    db.exec("COMMIT");
    return "deferred";
  }
  const state = result?.ok ? "sent" : result?.error_code === 403 ? "blocked" : "uncertain";
  db.prepare("UPDATE sent SET state=? WHERE key=?").run(state, plan.key);
  return state;
}
export function invitationPhoto(payload) {
  const form = new FormData();
  form.set("chat_id", String(payload.chat_id));
  form.set(
    "photo",
    new Blob([readFileSync(new URL("./invitation.png", import.meta.url))], { type: "image/png" }),
    "Timba-Wrapped.png",
  );
  form.set("caption", payload.text);
  form.set("reply_markup", JSON.stringify(payload.reply_markup));
  return form;
}
async function main() {
  const e = process.env,
    year = Number(e.YEAR || 2026),
    botUsername = e.BOT_USERNAME || "timba_game_bot";
  const allowed = new Set((e.PILOT_IDS || "").split(",").filter(Boolean));
  const groupIds = (e.APPROVED_CHAT_IDS || "").split(",").filter((x) => /^-[1-9]\d*$/.test(x));
  const cfg = {
    year,
    botUsername,
    origin: e.PUBLIC_ORIGIN,
    allowlist: new Set([...allowed, ...groupIds]),
    shortName: e.APP_SHORT_NAME,
  };
  const dest = JSON.parse(readFileSync(e.TARGET_FILE, "utf8"));
  const plan = invite(cfg, dest);
  if (plan.status !== "ready") {
    console.log(plan.status);
    return;
  }
  if (process.argv[2] !== "--send") {
    console.log("Preview only", plan.message);
    return;
  }
  if (!e.LEDGER_FILE || e.LEDGER_FILE === ":memory:") throw Error("Persistent ledger required");
  const token = readFileSync(e.BOT_TOKEN_FILE, "utf8").trim();
  const request = async (method, args) =>
    fetch("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: args instanceof FormData ? undefined : { "Content-Type": "application/json" },
      body: args instanceof FormData ? args : JSON.stringify(args),
    }).then((r) => r.json());
  const me = await request("getMe", {});
  if (!me.ok || me.result.username.toLowerCase() !== botUsername.toLowerCase())
    throw Error("Bot mismatch");
  if (!cfg.shortName && dest.kind !== "private" && e.START_HANDLER_READY !== "yes")
    throw Error("Missing deep link handler");
  const db = new DatabaseSync(e.LEDGER_FILE);
  try {
    console.log(
      await deliver(plan, db, (payload) =>
        year === 2026
          ? request("sendPhoto", invitationPhoto(payload))
          : request("sendMessage", payload),
      ),
    );
  } finally {
    db.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error("Delivery stopped. Check configuration and ledger before retrying.");
    process.exitCode = 1;
  });
