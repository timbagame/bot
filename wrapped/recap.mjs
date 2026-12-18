import { usd } from "./usd.mjs";
import { aggregate } from "./engine/index.mjs";
import { known } from "./public/story.mjs";

export function recap(rows, year, cutoff, snapshot, tokens) {
  const { coverage, warnings, ...data } = aggregate(rows, { year, cutoff });
  if (coverage.rejected) throw Error("Incomplete game records");
  void warnings;
  data.asOf = new Date((cutoff - 1) * 1000)
    .toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    })
    .toUpperCase();
  const merged = new Map(known);
  if (tokens) {
    const entries = tokens instanceof Map ? tokens.entries() : Object.entries(tokens);
    for (const [mint, meta] of entries) {
      if (
        Array.isArray(meta) &&
        typeof meta[0] === "string" &&
        meta[0] &&
        Number.isInteger(meta[1]) &&
        meta[1] >= 0 &&
        meta[1] <= 18
      ) {
        merged.set(mint, [meta[0], meta[1]]);
      }
    }
  }
  const usedTokens = {};
  for (const mint of Object.keys(data.sums)) {
    const meta = merged.get(mint);
    if (meta && !known.has(mint)) usedTokens[mint] = meta;
  }
  if (Object.keys(usedTokens).length) data.tokens = usedTokens;
  data.usd = usd(data.sums, snapshot, cutoff, merged);
  return data;
}
