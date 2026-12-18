import { planWrappedInvite } from "./campaign.ts";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, statSync } from "node:fs";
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
    new Blob([readFileSync(new URL("../src/bot/wrapped-2026.png", import.meta.url))], {
      type: "image/png",
    }),
    "Timba-Wrapped.png",
  );
  form.set("caption", payload.text);
  form.set("parse_mode", payload.parse_mode);
  form.set("reply_markup", JSON.stringify(payload.reply_markup));
  return form;
}
import { setTimeout as pause } from "node:timers/promises";
import { snapshotLookup } from "./snapshot.mjs";
export function launchPlans(cfg, targets, lookup) {
  const ids = new Set();
  const plans = [];
  let skipped = 0;
  for (const target of targets) {
    if (typeof target?.chatId !== "string" || ids.has(target.chatId))
      throw Error("Invalid or repeated destination");
    ids.add(target.chatId);
    const plan = invite(cfg, target);
    if (plan.status !== "ready" || (target.kind === "private" && !lookup(target.chatId))) {
      skipped++;
      continue;
    }
    plans.push({ ...plan, kind: target.kind });
  }
  const groups = plans.filter((p) => p.kind !== "private");
  if (groups.length > 1) throw Error("Use one announcement per launch");
  return { plans: [...groups, ...plans.filter((p) => p.kind === "private")], skipped };
}
export async function launch(plans, db, send, eligible, wait = pause) {
  const counts = {};
  for (const p of plans) {
    let state;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!eligible(p)) {
        state = "skipped";
        break;
      }
      state = await deliver(p, db, send);
      if (state === "duplicate") {
        const previous = db.prepare("SELECT state FROM sent WHERE key=?").get(p.key);
        if (previous.state !== "sent") state = previous.state;
      }
      if (state !== "deferred" || attempt === 2) break;
      const delay =
        db.prepare("SELECT until_ms FROM throttle WHERE id=1").get().until_ms - Date.now();
      if (delay > 120000) break;
      await wait(Math.max(1, delay + 10));
    }
    counts[state] = (counts[state] || 0) + 1;
    if (
      state === "deferred" ||
      state === "uncertain" ||
      (p.kind !== "private" && !["sent", "duplicate"].includes(state))
    )
      return { counts, paused: true };
  }
  return { counts, paused: false };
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
  const targets = () => JSON.parse(readFileSync(e.TARGET_FILE, "utf8"));
  const dest = targets();
  const batch = Array.isArray(dest);
  const lookup = batch
    ? snapshotLookup(
        JSON.parse(readFileSync(e.RECAP_FILE, "utf8")),
        allowed,
        year,
        Number(e.CUTOFF),
      )
    : () => true;
  const build = (items) => launchPlans(cfg, batch ? items : [items], lookup);
  const { plans, skipped } = build(dest);
  const group = plans.find((p) => p.kind !== "private");
  if (!plans.length || process.argv[2] !== (batch ? "--launch" : "--send")) {
    console.log("Preview only", {
      announcement: group?.message,
      privateCount: plans.filter((p) => p.kind === "private").length,
      privateExample: plans.find((p) => p.kind === "private")?.message,
      skipped,
    });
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
  if (!cfg.shortName && (batch || group) && e.START_HANDLER_READY !== "yes")
    throw Error("Missing deep link handler");
  const db = new DatabaseSync(e.LEDGER_FILE);
  try {
    const send = (payload) =>
      year === 2026
        ? request("sendPhoto", invitationPhoto(payload))
        : request("sendMessage", payload);
    let version, active;
    const eligible = (p) => {
      const st = statSync(e.TARGET_FILE, { bigint: true });
      const next = [st.ino, st.size, st.mtimeNs, st.ctimeNs].join("/");
      if (next !== version) {
        active = new Map(build(targets()).plans.map((q) => [q.key, q.kind]));
        version = next;
      }
      return active.get(p.key) === p.kind;
    };
    const result = await launch(plans, db, send, eligible);
    console.log({ skipped, ...result });
    if (result.paused) process.exitCode = 1;
  } finally {
    db.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error("Delivery stopped. Check configuration and ledger before retrying.");
    process.exitCode = 1;
  });
