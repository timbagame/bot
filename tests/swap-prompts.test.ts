import { expect, test } from "bun:test";
import { INPUT_TIMEOUT_HINT } from "../src/utils/constants";
import { buildCustomTokenPrompt } from "../src/utils/swap/prompts";

test("buildCustomTokenPrompt escapes HTML-sensitive token symbols", () => {
  const prompt = buildCustomTokenPrompt('<img src=x onerror="alert(1)">');

  expect(prompt).toContain("Swapping FROM: <b>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</b>");
  expect(prompt).not.toContain('<img src=x onerror="alert(1)">');
});

test("keeps the selected input, reply instructions and both supported example inputs separate", () => {
  const prompt = buildCustomTokenPrompt("SOL");
  const paragraphs = prompt.split("\n\n");
  expect(paragraphs).toHaveLength(5);
  expect(paragraphs.every((paragraph) => paragraph.trim().length > 0)).toBe(true);
  expect(paragraphs[1]).toContain("<b>SOL</b>");
  expect(paragraphs[2]).toMatch(/reply.+mint address or symbol/i);
  // The examples start with their label line.
  expect(paragraphs[3]?.split("\n")[0]).toBe("<b>Examples:</b>");
  const examples = Array.from(
    (paragraphs[3] ?? "").matchAll(/<code>([^<]+)<\/code>/g),
    (match) => match[1],
  );
  expect(examples).toEqual(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "BONK"]);
  expect(paragraphs[4]).toBe(INPUT_TIMEOUT_HINT);
});
