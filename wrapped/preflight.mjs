import { fromSqlite } from "./data.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { stories } from "./public/story.mjs";
import { pathToFileURL } from "node:url";
export function check(ids, lookup) {
  const out = { ready: 0, unmappedOrAmbiguous: 0, inactive: 0, missingUsd: 0, invalid: 0 };
  for (const id of new Set(ids)) {
    try {
      const d = lookup(id);
      if (!d) out.unmappedOrAmbiguous++;
      else if (!d.played && !d.gifts) out.inactive++;
      else if (!d.usd) out.missingUsd++;
      else if (stories(d).length < 2) out.invalid++;
      else out.ready++;
    } catch {
      out.invalid++;
    }
  }
  return out;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let lookup;
  try {
    const e = process.env,
      ids = (e.PILOT_IDS || "").split(","),
      year = Number(e.YEAR || 2026),
      end = Number(e.CUTOFF);
    if (
      ids.some((id) => !/^[1-9]\d{0,15}$/.test(id)) ||
      !Number.isInteger(year) ||
      !Number.isSafeInteger(end) ||
      end > Date.now() / 1000 ||
      end <= Date.UTC(year, 0, 1) / 1000 ||
      end > Date.UTC(year + 1, 0, 1) / 1000
    )
      throw Error();
    lookup = fromSqlite(
      e.BOT_DB,
      e.ORACLE_DB,
      year,
      end,
      JSON.parse(readFileSync(e.PRICE_FILE, "utf8")),
    );
    const records = new Map();
    const out = check(ids, (id) => {
      const data = lookup(id);
      records.set(id, data);
      return data;
    });
    console.log(JSON.stringify(out));
    if (out.ready !== new Set(ids).size) process.exitCode = 1;
    else if (process.argv[2] === "--export") {
      writeFileSync(
        e.RECAP_FILE,
        JSON.stringify({ year, cutoff: end, records: Object.fromEntries(records) }),
        { mode: 0o600, flag: "wx" },
      );
    }
  } catch {
    console.error("Preflight failed. Check pilot IDs, cutoff, snapshots, price file and schema.");
    process.exitCode = 2;
  } finally {
    lookup?.close();
  }
}
