import test from "node:test";
import assert from "node:assert/strict";
import { usd } from "./usd.mjs";
import { summary, stories, known } from "./public/story.mjs";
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
  assert.deepEqual(usd({ [a]: t, [b]: t }, prices, 1797600000), {
    volume: 70,
    gain: 35,
    loss: 35,
    prize: 35,
    net: -0,
  });
  assert.equal(usd({ [a]: t }, prices, 1797700000), null);
  assert.equal(usd({ [a]: t, [b]: t }, { ...prices, prices: { [a]: 0.25 } }, 1797600000), null);
});
test("share volume is explicitly opt-in and no other USD values can appear", () => {
  const data = { won: 2, lost: 2, volumeCents: 123456, usd: { gain: 999, net: -99 } };
  assert.ok(!("volumeCents" in summary(data)));
  const opt = summary({ ...data, showVolume: true });
  assert.equal(opt.volumeCents, 123456);
  assert.ok(!("usd" in opt));
});
