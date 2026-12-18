import { usd } from "./usd.mjs";

import { aggregate } from "./engine/index.mjs";
export function recap(rows, year, cutoff, snapshot) {
  const { coverage, warnings, ...data } = aggregate(rows, { year, cutoff });
  if (coverage.rejected || coverage.duplicates) throw Error("Incomplete game records");
  data.asOf = new Date((cutoff - 1) * 1000)
    .toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    })
    .toUpperCase();
  data.usd = usd(data.sums, snapshot, cutoff);
  return data;
}
