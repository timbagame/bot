import { dollars } from "./story.mjs";
export function draw(c, chip, data, scene, progress = 1) {
  const ink = "#161324",
    gold = "#ffdb50",
    mint = "#66efc7",
    lilac = "#b99bff",
    pink = "#ff99b1",
    fmt = (x) => x.toLocaleString("en-US");
  function box(x, y, w, h, color, r = 0) {
    c.fillStyle = color;
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fill();
  }
  function text(t, x, y, size, col = ink, font = "Space", max = 965, align = "center") {
    c.font = size + "px " + font;
    c.textAlign = align;
    c.fillStyle = col;
    c.fillText(t, x, y, max);
  }
  function star(x, y, r, color) {
    c.fillStyle = color;
    c.beginPath();
    for (let i = 0; i < 8; i++) {
      let a = (i * Math.PI) / 4,
        s = i % 2 ? r * 0.23 : r;
      c.lineTo(x + Math.cos(a) * s, y + Math.sin(a) * s);
    }
    c.closePath();
    c.fill();
  }
  function coin(x, y, w, a) {
    c.save();
    c.translate(x, y);
    c.rotate(a);
    c.beginPath();
    c.arc(0, w * 0.035, w * 0.495, 0, Math.PI * 2);
    c.clip();
    c.imageSmoothingEnabled = false;
    for (let i = 6; i >= 0; i--) {
      c.drawImage(chip, -w / 2, -w / 2 + i * w * 0.012, w, w);
    }
    c.restore();
  }
  function orbit(y, r, angle, col) {
    c.beginPath();
    c.ellipse(540, y, r, r * 0.31, angle, 0, Math.PI * 2);
    c.strokeStyle = col;
    c.lineWidth = 5;
    c.stroke();
  }
  function render(t = 1) {
    let [bg, title, big, sub, line, small, type] = scene,
      card = type === "card",
      cover = type === "cover",
      dy = (1 - t) * 95;
    box(0, 0, 1080, 1920, bg);
    for (let x = 18; x < 1080; x += 27)
      for (let y = 15; y < 1920; y += 27)
        if (Math.abs(x - 540) > 430 || y > 1480) box(x, y, 3, 3, "#16132426");
    coin(99, 122, 68, -0.15);
    text("TIMBA", 152, 141, 52, ink, "Archivo", 340, "left");
    if (card && data.showName && data.displayName) {
      const width = Math.min(625, 76 + Array.from(data.displayName).length * 34);
      box(1010 - width, 71, width, 103, ink, 52);
      text(data.displayName, 1010 - width / 2, 141, 51, gold, "Space", width - 50);
    } else text("WRAPPED   /   " + data.year, 1010, 137, 37, ink, "Space", 460, "right");
    if (cover || card) {
      text(title, 540, card ? 278 : 315, card ? 49 : 58);
      text(big, 540, card ? 462 : 545, card ? 212 : 268, ink, "Archivo");
      text(sub, 540, card ? 646 : 787, card ? 244 : 315, ink, "Archivo");
      let y = card ? 935 : 1198;
      for (let i = 0; i < 5; i++) orbit(y, 560 + i * 48, -0.32 + i * 0.07, ink);
      coin(540, y + dy, card ? 413 : 635, -0.24 + (1 - t) * 0.5);
      coin(145, y - 126 - dy, 142, 0.42);
      coin(929, y + 126 + dy, 165, 0.3);
      star(909, y - 191, 64, ink);
      star(167, y + 205, 65, ink);
      star(769, y - 166, 33, "white");
      if (card) {
        let rows = [
          ["Coinflips", fmt(data.won + data.lost)],
          ["Coinflip wins", data.won],
          ["Giveaways won", data.gifts],
        ];
        rows.push(
          data.showVolume
            ? ["Est. entries · USD", dollars(data.volumeCents)]
            : ["Days played", data.days],
        );
        box(56, 1174, 968, 533, ink, 54);
        rows.forEach(([k, v], i) => {
          let y = 1174 + ((i + 0.5) * 533) / rows.length;
          text(k, 108, y + 17, 46, "white", "Space", 525, "left");
          text(typeof v === "number" ? fmt(v) : v, 968, y + 20, 58, gold, "Archivo", 355, "right");
          if (i) box(107, y - 266 / rows.length, 863, 2, "#ffffff42");
        });
      } else {
        text(line, 540, 1652, 64, ink, "Archivo");
        text(small, 540, 1730, 43);
      }
    } else {
      box(540 - 287, 222, 574, 88, ink, 50);
      text(title, 540, 282, 43, bg);
      text(big, 540, 562, ["money", "gift", "volume"].includes(type) ? 192 : 260, ink, "Archivo");
      text(sub, 540, 706, type === "gift" ? 78 : 94, ink, "Archivo");
      c.save();
      c.translate(0, dy);
      if (type === "calendar") {
        box(55, 794, 970, 640, ink, 58);
        for (let j = 0; j < 12; j++) {
          let h = (435 * data.months[j]) / Math.max(1, ...data.months),
            x = 104 + 74 * j;
          box(x, 1300 - h, 52, h, data.months[j] === Math.max(...data.months) ? gold : mint, 16);
          text("JFMAMJJASOND"[j], x + 26, 1370, 36, "white");
          text(data.months[j] + "", x + 26, 1280 - h, 30, "white");
        }
      }
      if (type === "detail") {
        box(60, 765, 960, 699, ink, 46);
        let rows = scene[7];
        rows.forEach(([k, v], i) => {
          let y = 850 + i * 222;
          text(k, 120, y, 45, "white", "Space", 820, "left");
          text(v, 120, y + 100, 80, i === 2 ? mint : gold, "Archivo", 838, "left");
        });
      }
      if (type === "flips") {
        box(64, 815, 952, 580, ink, 60);
        for (let i = 0; i < 128; i++) {
          let x = 116 + (i % 16) * 53,
            y = 871 + Math.floor(i / 16) * 56;
          box(x, y, 40, 40, i < (128 * data.won) / (data.won + data.lost) ? gold : "#625583", 20);
        }
        text("●  Wins", 126, 1350, 36, gold, "Space", 360, "left");
        text("●  Losses", 945, 1350, 36, lilac, "Space", 360, "right");
      }
      if (type === "money") {
        for (let j = 0; j < 2; j++) {
          let x = 324 + j * 427;
          let height = Math.round(
            (12 * (j ? scene[7].loss : scene[7].gain)) / Math.max(1, scene[7].loss, scene[7].gain),
          );
          for (let i = 0; i < height; i++) box(x - 178, 1335 - i * 42, 356, 56, j ? ink : gold, 24);
          if (height) coin(x, 1367 - height * 42, 232, j ? 0.26 : -0.22);
          else text("0", x, 1290, 124, ink, "Archivo");
        }
        text("Won", 324, 1452, 41);
        text("Lost", 751, 1452, 41);
      }
      if (type === "volume" || type === "tips") {
        for (let i = 0; i < 4; i++) orbit(1098, 560 + i * 34, -0.48, ink);
        coin(335, 1175, 399, -0.4);
        coin(751, 981, 368, 0.4);
        star(322, 866, 95, ink);
        star(798, 1298, 87, ink);
      }
      if (type === "gift") {
        box(259, 1060, 562, 343, ink, 28);
        box(496, 1060, 88, 343, gold);
        coin(478, 941, 294, -0.3);
        coin(734, 873, 168, 0.45);
        c.save();
        c.translate(529, 1034);
        c.rotate(-0.11);
        box(-324, -62, 648, 112, ink, 22);
        box(-41, -62, 88, 112, gold);
        c.restore();
        star(189, 948, 97, ink);
        star(898, 1174, 78, ink);
      }
      c.restore();
      text(line, 540, 1580, 62, ink, "Archivo");
      text(small, 540, 1675, type === "money" ? 55 : 40);
      if (type === "money")
        text(
          scene[7].usd
            ? "After entries · " + data.asOf + " prices"
            : "Wins are shown after subtracting your entry.",
          540,
          1758,
          34,
        );
    }
    box(67, 1802, 946, 3, ink);
    text("TIMBA.CC", 68, 1870, 37, ink, "Archivo", 350, "left");
    text(
      (card && data.showVolume ? "PRICES   /   " : "SOLANA   /   ") + data.asOf,
      1010,
      1870,
      32,
      ink,
      "Space",
      610,
      "right",
    );
  }

  render(progress);
}
