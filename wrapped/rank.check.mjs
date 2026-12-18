import { earnedTitle, card, summary } from "./public/story.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const stats = { year: 2026, played: 1200, days: 180, won: 500, lost: 600, gifts: 5 };
test("only the six original captions are assigned", () => {
  const seen = new Set();
  for (let n = 1; n <= 2100; n++)
    seen.add(
      earnedTitle({ ...stats, played: n, days: Math.min(n, 100), won: n, lost: 0, gifts: 0 }),
    );
  assert.deepEqual(
    seen,
    new Set([
      "HERE FOR THE LORE",
      "THE GROUP CHAT CFO",
      "HEADS WAS A VIBE",
      "JUST ONE MORE SCREENSHOT",
      "PROFESSIONAL COIN TOSSER",
      "MY YEAR ON",
    ]),
  );
});
test("automatic title stays fixed across privacy controls and client overrides", () => {
  const changed = {
    ...stats,
    titleIndex: 2,
    displayName: "@demo",
    showName: true,
    showVolume: true,
    volumeCents: 999999,
  };
  assert.equal(card(stats)[1], card(summary(summary(changed)))[1]);
  assert.equal(earnedTitle(stats), "THE GROUP CHAT CFO");
});
