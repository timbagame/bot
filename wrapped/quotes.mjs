import { writeFileSync } from "node:fs";
const r = await fetch("https://timba.cc/api/worker/api/tokens", {
  signal: AbortSignal.timeout(12000),
  redirect: "error",
});
if (!r.ok) throw Error("Price service unavailable");
const { tokens } = await r.json();
const prices = Object.fromEntries(
  tokens
    .filter((t) => Number.isFinite(t.priceUsd) && t.priceUsd > 0)
    .map((t) => [t.tokenMint, t.priceUsd]),
);
if (!Object.keys(prices).length) throw Error("No usable prices");
const at = Math.floor(Date.now() / 1000);
writeFileSync("quotes-" + at + ".json", JSON.stringify({ at, prices }), { flag: "wx" });
console.log("Price snapshot saved. UTC seconds:", at);
