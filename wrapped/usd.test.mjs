import { expect, test } from "bun:test";
import { usd } from "./usd.mjs";
import { summary, known } from "./public/story.mjs";

const [a, b] = [...known.keys()];
const t = {
  won: 1,
  lost: 1,
  gifts: 1,
  volume: "2000000",
  gain: "990000",
  loss: "1000000",
  prize: "1000000",
};
const prices = { at: 1797600000, prices: { [a]: 0.25, [b]: 100 } };

test("cross-token valuation sums before rounding, excludes prizes from net", () => {
  expect(usd({ [a]: t, [b]: t }, prices, 1797600000)).toEqual({
    volume: 70,
    gain: 35,
    loss: 35,
    prize: 35,
    net: -0,
  });
  // Stale snapshot (>24h before cutoff) returns null.
  expect(usd({ [a]: t }, prices, 1797700000)).toBeNull();
  // Missing price for one played token disables USD estimate.
  expect(usd({ [a]: t, [b]: t }, { ...prices, prices: { [a]: 0.25 } }, 1797600000)).toBeNull();
});

test("USD valuation stays valid at exact midnight UTC and after Jan 1, 2027", () => {
  const midnight = Date.UTC(2026, 6, 1, 0, 0, 0) / 1000;
  expect(usd({ [a]: t }, { at: midnight, prices: { [a]: 0.25 } }, midnight)?.volume).toBe(50);

  const end2026 = Date.UTC(2027, 0, 1, 0, 0, 0) / 1000;
  const jan2027 = Date.UTC(2027, 0, 5, 12, 0, 0) / 1000;
  expect(usd({ [a]: t }, { at: jan2027, prices: { [a]: 0.25 } }, end2026)?.volume).toBe(50);
});

test("supports bot-registered tokens beyond the built-in 5 mints, including >9 decimals", () => {
  const customMint = "CustomMint111111111111111111111111111111111";
  const result = usd(
    {
      [customMint]: {
        won: 1,
        lost: 0,
        gifts: 0,
        volume: "1000000000000",
        gain: "900000000000",
        loss: "0",
        prize: "0",
      },
    },
    { at: 1797600000, prices: { [customMint]: 2 } },
    1797600000,
    { [customMint]: ["CUSTOM", 12] },
  );
  expect(result).toEqual({ volume: 200, gain: 180, loss: 0, prize: 0, net: 180 });
});

test("share volume is explicitly opt-in and no other USD values can appear", () => {
  const data = { won: 2, lost: 2, volumeCents: 123456, usd: { gain: 999, net: -99 } };
  expect("volumeCents" in summary(data)).toBe(false);
  const opt = summary({ ...data, showVolume: true });
  expect(opt.volumeCents).toBe(123456);
  expect("usd" in opt).toBe(false);
});
