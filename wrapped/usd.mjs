import { known } from "./public/story.mjs";

function lookupMeta(tokens, mint) {
  if (tokens instanceof Map) return tokens.get(mint);
  return tokens && Object.hasOwn(tokens, mint) ? tokens[mint] : undefined;
}

// Snapshot valuation. Keep atomic amounts exact and round only after summing across mints.
export function usd(sums, snapshot, cutoff, tokens = known) {
  if (
    !snapshot ||
    !Number.isSafeInteger(snapshot.at) ||
    snapshot.at <= 0 ||
    cutoff - snapshot.at > 86400
  )
    return null;
  const totals = { volume: 0n, gain: 0n, loss: 0n, prize: 0n };
  for (const [mint, t] of Object.entries(sums)) {
    if (!t.won && !t.lost && !t.gifts) continue;
    const meta = lookupMeta(tokens, mint) ?? known.get(mint),
      rate = snapshot.prices?.[mint];
    if (
      !meta ||
      !Number.isInteger(meta[1]) ||
      meta[1] < 0 ||
      meta[1] > 18 ||
      !Number.isFinite(rate) ||
      rate <= 0 ||
      rate >= 1e12
    )
      return null;
    const mul = BigInt(rate.toFixed(18).replace(".", "")) * 10n ** BigInt(18 - meta[1]);
    if (!mul) return null;
    for (const field of Object.keys(totals)) totals[field] += BigInt(t[field]) * mul;
  }
  totals.net = totals.gain - totals.loss;
  const unit = 10n ** 34n;
  return Object.fromEntries(
    Object.entries(totals).map(([key, v]) => {
      const cents = ((v < 0n ? -v : v) + unit / 2n) / unit;
      if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("Amount outside UI bounds");
      return [key, Number(cents) * (v < 0n ? -1 : 1)];
    }),
  );
}
