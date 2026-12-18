import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { verifyInitData } from "../src/bot/wrapped-auth.ts";
import { image } from "./image.mjs";
import { summary } from "./public/story.mjs";

const key = () => randomBytes(32).toString("hex");
const MAX_CARD_BYTES = 64 * 1024 * 1024;
const files = new Map(
  [
    "index.html",
    "app.mjs",
    "story.mjs",
    "draw.mjs",
    "chip.png",
    "archivo.woff2",
    "space.woff2",
  ].map((f) => ["/" + f, readFileSync(new URL("./public/" + f, import.meta.url))]),
);

export function service({
  botId,
  origin,
  verificationKey,
  lookup,
  prepare,
  render = image,
  clock = () => Math.floor(Date.now() / 1000),
}) {
  if (
    !botId ||
    typeof prepare !== "function" ||
    new URL(origin).origin !== origin ||
    !origin.startsWith("https://") ||
    typeof lookup !== "function"
  )
    throw Error("Missing service configuration");
  const sessions = new Map(),
    consumed = new Map(),
    cards = new Map();
  let cachedCardBytes = 0;

  function dropCard(path) {
    const existing = cards.get(path);
    if (!existing) return;
    cachedCardBytes -= existing.bytes.length;
    cards.delete(path);
  }

  return createServer(async (req, res) => {
    const now = clock();
    for (const [k, v] of sessions) if (now >= v.until) sessions.delete(k);
    for (const [k, v] of consumed) if (now >= v.until) consumed.delete(k);
    for (const [k, v] of cards) if (now >= v.until) dropCard(k);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    function send(code, data = {}, type = "application/json") {
      res.writeHead(code, { "Content-Type": type });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    }
    try {
      const path = req.url.split("?")[0].replace(/^\/$/, "/index.html");
      if (req.method === "GET" && path === "/health") return send(200, { status: "ok" });
      if (req.method === "GET" && files.has(path))
        return send(
          200,
          files.get(path),
          {
            html: "text/html; charset=utf-8",
            mjs: "text/javascript",
            png: "image/png",
            woff2: "font/woff2",
          }[path.split(".").pop()],
        );
      if ((req.method === "GET" || req.method === "HEAD") && cards.has(path)) {
        const item = cards.get(path);
        const type = item.format === "png" ? "image/png" : "image/jpeg";
        if (item.format === "png") {
          res.setHeader("Content-Disposition", 'attachment; filename="Timba-Wrapped.png"');
          res.setHeader("Access-Control-Allow-Origin", "https://web.telegram.org");
        }
        res.setHeader("Content-Length", item.bytes.length);
        if (req.method === "HEAD") {
          res.writeHead(200, { "Content-Type": type });
          res.end();
          return;
        }
        return send(200, item.bytes, type);
      }
      if (req.method !== "POST" || !["/api/open", "/api/share", "/api/download"].includes(path))
        return send(404);
      if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json")
        return send(403);
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 20000) return send(413);
      }
      if (path === "/api/open") {
        let auth, initData;
        try {
          initData = JSON.parse(raw).initData;
          auth = verifyInitData(initData, botId, now, 300, verificationKey);
        } catch {
          return send(401);
        }
        if (consumed.has(auth.replayKey)) return send(401);
        if (sessions.size >= 2048) return send(429);
        consumed.set(auth.replayKey, { until: auth.authDate + 301 });
        const profile = await lookup(auth.id, initData);
        if (!profile?.played) return send(404);
        const data = { ...profile, displayName: auth.displayName };
        const session = key();
        sessions.set(session, {
          until: now + 1200,
          id: auth.id,
          initData,
          data: summary(data),
          displayName: auth.displayName,
          volumeCents: data.usd?.volume,
          count: 0,
        });
        return send(200, { session, data });
      }
      const s = sessions.get(req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]);
      if (!s) return send(401);
      if (++s.count > 8 || cards.size >= 4096) return send(429);
      let showName, showVolume;
      try {
        ({ showName, showVolume } = JSON.parse(raw));
      } catch {
        return send(400);
      }
      function asset(format) {
        const cardData = summary({
          ...s.data,
          displayName: s.displayName,
          showName,
          showVolume,
          volumeCents: s.volumeCents,
        });
        const bytes = render(cardData, format);
        while (cards.size && cachedCardBytes + bytes.length > MAX_CARD_BYTES) {
          dropCard(cards.keys().next().value);
        }
        const cardPath = "/cards/" + key() + "." + (format === "png" ? "png" : "jpg");
        cards.set(cardPath, { bytes, until: now + 900, format });
        cachedCardBytes += bytes.length;
        return origin + cardPath;
      }
      if (path === "/api/download") return send(200, { url: asset("png") });
      const id = await prepare({
        initData: s.initData,
        userId: s.id,
        displayName: showName === true ? s.displayName : undefined,
        photoUrl: asset("jpg"),
        thumbnailUrl: asset("thumb"),
        year: s.data.year,
      });
      return send(200, { id });
    } catch (error) {
      console.error("Wrapped HTTP error:", error instanceof Error ? error.message : String(error));
      return send(503);
    }
  });
}
