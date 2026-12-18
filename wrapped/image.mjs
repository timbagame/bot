import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { fileURLToPath } from "node:url";
import { draw } from "./public/draw.mjs";
import { summary, card } from "./public/story.mjs";
const file = (name) => fileURLToPath(new URL("./public/" + name, import.meta.url));
for (const [font, alias] of [
  ["space", "Space"],
  ["archivo", "Archivo"],
])
  GlobalFonts.registerFromPath(file(font + ".woff2"), alias);
const chip = await loadImage(file("chip.png"));
export function image(data, format) {
  const clean = summary(data),
    cv = createCanvas(1080, 1920);
  draw(cv.getContext("2d"), chip, clean, card(clean));
  if (format === "thumb") {
    const small = createCanvas(180, 320);
    small.getContext("2d").drawImage(cv, 0, 0, 180, 320);
    return small.toBuffer("image/jpeg", 80);
  }
  return format === "png" ? cv.toBuffer("image/png") : cv.toBuffer("image/jpeg", 91);
}
