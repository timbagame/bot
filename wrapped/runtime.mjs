import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { resolveDatabaseFilename } from "../src/utils/base-database.ts";

import { verifyInitData } from "../src/bot/wrapped-auth.ts";
import { liveLookup, mappings, oraclePages } from "./live.mjs";
export function launch(loadToken, restart = true) {
  const botId = process.env.TELEGRAM_TOKEN?.split(":")[0],
    token = loadToken();
  if (!token || !botId || !process.env.ORACLE_API_URL) throw Error("Missing configuration");
  const db = new Database(resolveDatabaseFilename("games.sqlite"), { readonly: true });
  const resolve = mappings(db);
  const lookup = liveLookup(resolve, oraclePages(process.env.ORACLE_API_URL, token));
  const origin = "https://wrapped.timba.cc",
    secret = randomBytes(32).toString("hex");
  process.env.WRAPPED_ORIGIN = origin;
  process.env.WRAPPED_SHARE_KEY = secret;
  const child = Bun.spawn([process.execPath, "wrapped/web.mjs"], {
    env: {
      TELEGRAM_BOT_ID: botId,
      WRAPPED_ORIGIN: origin,
      WRAPPED_SHARE_KEY: secret,
      BOT_INTERNAL_PORT: process.env.BOT_INTERNAL_PORT || "3002",
    },
    stdout: "inherit",
    stderr: "inherit",
    async ipc({ key, initData }, proc) {
      try {
        const user = verifyInitData(initData, botId, Math.floor(Date.now() / 1000), 300);
        const data = await lookup(user.id);
        proc.send({ key, data });
      } catch {
        if (proc.exitCode === null) proc.send({ key, error: true });
      }
    },
  });
  child.exited.then(() => {
    resolve.close();
    db.close();
    if (!restart) return;
    console.error("Wrapped stopped. Retrying in 30s.");
    setTimeout(() => start(loadToken), 30000);
  });
  return child;
}
export function start(loadToken) {
  try {
    launch(loadToken);
  } catch {
    console.error("Wrapped unavailable. Retrying in 30s.");
    setTimeout(() => start(loadToken), 30000);
  }
}
