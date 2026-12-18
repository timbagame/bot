const fmt = (x) => x.toLocaleString("en-US");
const gold = "#ffdb50",
  mint = "#66efc7",
  lilac = "#b99bff",
  pink = "#ff99b1";
export const known = new Map([
  ["F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump", ["TIMBA", 6]],
  ["So11111111111111111111111111111111111111112", ["SOL", 9]],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", ["USDC", 6]],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", ["USDT", 6]],
  ["A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4", ["MAGAIBA", 6]],
]);
export function earnedTitle(d) {
  const flips = d.won + d.lost,
    games = d.played ?? flips,
    days = d.days;
  const pool = [];
  if (flips >= 1000)
    pool.push("PROFESSIONAL COIN TOSSER", "PROFESSIONAL COIN TOSSER", "HEADS WAS A VIBE");
  if (games >= 600 || days >= 120) pool.push("THE GROUP CHAT CFO");
  if (d.gifts >= 10 && flips < 1000) pool.push("THE GROUP CHAT CFO");
  if (!pool.length && flips >= 100) pool.push("HEADS WAS A VIBE", "JUST ONE MORE SCREENSHOT");
  if (!pool.length) pool.push("HERE FOR THE LORE", "JUST ONE MORE SCREENSHOT", "MY YEAR ON");
  const seed = [d.year, games, days, d.won, d.lost, d.gifts].join("|");
  let hash = 2166136261;
  for (const ch of seed) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return pool[(hash >>> 0) % pool.length];
}

export const dollars = (cents) =>
  (cents < 0 ? "−" : "") +
  "$" +
  (Math.abs(cents) / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
export function summary(d) {
  // Explicit public allowlist. Never spread a private profile into the sharing context.
  return {
    ...(Number.isInteger(d.played) ? { played: d.played } : {}),
    ...(d.showVolume === true && Number.isSafeInteger(d.volumeCents)
      ? { showVolume: true, volumeCents: d.volumeCents }
      : {}),
    ...(d.showName === true && d.displayName ? { showName: true, displayName: d.displayName } : {}),
    year: d.year,
    asOf: d.asOf,
    won: d.won,
    lost: d.lost,
    gifts: d.gifts,
    days: d.days,
  };
}
export function card(d) {
  const title = earnedTitle(d);
  return [
    gold,
    title,
    "TIMBA",
    String(d.year),
    d.showName ? d.displayName : "My Timba Wrapped",
    d.showVolume ? "Includes estimated entry volume." : "No amounts or wallet address.",
    "card",
  ];
}
function amount(raw, dec) {
  let n = BigInt(raw),
    s = (n < 0n ? -n : n).toString().padStart(dec + 1, "0"),
    frac = s.slice(-dec).replace(/0+$/, "");
  return (n < 0n ? "−" : "") + fmt(BigInt(s.slice(0, -dec))) + (frac ? "." + frac : "");
}
const short = (raw, dec) =>
  Math.abs(Number(raw) / 10 ** dec) < 1000
    ? amount(raw, dec)
    : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 })
        .format(Number(raw) / 10 ** dec)
        .replace("-", "−");
const tokenMeta = (d, key) =>
  (d.tokens && Object.hasOwn(d.tokens, key) ? d.tokens[key] : undefined) ?? known.get(key);
export function stories(d) {
  const n = d.won + d.lost,
    peak = Math.max(...d.months),
    month = d.months.indexOf(peak),
    name = new Date(Date.UTC(d.year, month, 1)).toLocaleString("en-US", {
      month: "long",
      timeZone: "UTC",
    });
  const list = [
    [
      gold,
      "YOUR YEAR ON",
      "TIMBA",
      String(d.year),
      fmt(d.played) + (d.played === 1 ? " game." : " games.") + " Your year.",
      "Tap or swipe to explore.",
      "cover",
    ],
  ];
  if (d.days)
    list.push([
      mint,
      "YOUR CALENDAR",
      fmt(d.days),
      d.days === 1 ? "day played" : "days played",
      name + " was your busiest month.",
      fmt(peak) + " completed " + (peak === 1 ? "game" : "games") + " that month.",
      "calendar",
    ]);
  if (d.tips?.verified)
    list.push([
      mint,
      "GIVE & TAKE",
      fmt(d.tips.sent),
      "tips sent",
      fmt(d.tips.received) + " tips received",
      d.tips.label,
      "tips",
    ]);
  if (n)
    list.push([
      lilac,
      "HEADS OR TAILS",
      fmt(n),
      "coinflips",
      fmt(d.won) + " wins   /   " + fmt(d.lost) + " losses",
      ((100 * d.won) / n).toFixed(1) + "% win rate across all tokens.",
      "flips",
    ]);

  const u = d.usd;
  if (u && n) {
    list.push([
      gold,
      "COINFLIP ENTRIES",
      dollars(u.volume),
      "USD volume",
      "Total entries, including reused funds.",
      "Estimated at " + d.asOf + " prices.",
      "volume",
    ]);
    list.push([
      pink,
      "COINFLIP NET",
      dollars(u.net),
      "USD estimate",
      "Won   +" + dollars(u.gain),
      "Lost   −" + dollars(u.loss),
      "money",
      { gain: u.gain, loss: u.loss, usd: true },
    ]);
  }
  const details = [];
  for (const [key, t] of Object.entries(d.sums)) {
    const meta = tokenMeta(d, key);
    if (!meta) {
      details.push(["Unverified token " + key.slice(0, 5) + "…", "Amounts hidden"]);
      continue;
    }
    const [sym, dec] = meta;
    if (t.won + t.lost) {
      if (!u)
        list.push([
          pink,
          "COINFLIPS · " + sym,
          short(t.net, dec),
          sym + " net",
          "Won   +" + short(t.gain, dec),
          "Lost   −" + short(t.loss, dec),
          "money",
          { gain: Number(t.gain), loss: Number(t.loss) },
        ]);
      details.push(["Coinflips · " + sym, amount(t.net, dec)]);
    }
    if (t.gifts) details.push(["Giveaways · " + sym, "+" + amount(t.prize, dec)]);
  }
  if (d.entered) {
    const prizes = Object.entries(d.sums).filter(([, t]) => t.gifts);
    const one = prizes.length === 1 && tokenMeta(d, prizes[0][0]);
    list.push([
      mint,
      "GIVEAWAYS",
      u ? dollars(u.prize) : one ? short(prizes[0][1].prize, one[1]) : fmt(d.gifts),
      u ? "USD in prizes" : one ? one[0] + " in prizes" : "giveaways won",
      "You won " + fmt(d.gifts) + " of " + fmt(d.entered) + ".",
      u
        ? "Estimated at " + d.asOf + " prices."
        : d.created
          ? "You also hosted " + fmt(d.created) + " completed giveaways."
          : "Only completed draws are included.",
      "gift",
    ]);
  }
  for (let i = 0; i < details.length; i += 3)
    list.push([
      lilac,
      "THE BREAKDOWN",
      String(d.year),
      "by token",
      "Game results only.",
      "Excludes tips, hosting costs and network fees.",
      "detail",
      details.slice(i, i + 3),
    ]);
  list.push(card(d));
  return list;
}
