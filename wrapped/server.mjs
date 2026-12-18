import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { verifyInitData } from "../src/bot/wrapped-auth.ts";
import { image } from "./image.mjs";
import { summary } from "./public/story.mjs";
const key = () => randomBytes(32).toString("hex");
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
  return createServer(async (req, res) => {
    const now = clock();
    for (const registry of [sessions, consumed, cards])
      for (const [k, v] of registry) if (now >= v.until) registry.delete(k);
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
        if (item.format === "png") {
          res.setHeader("Content-Disposition", 'attachment; filename="Timba-Wrapped.png"');
          res.setHeader("Access-Control-Allow-Origin", "https://web.telegram.org");
        }
        const bytes = image(item.data, item.format);
        res.setHeader("Content-Length", bytes.length);
        return send(200, bytes, item.format === "png" ? "image/png" : "image/jpeg");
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
        const data = { ...(await lookup(auth.id, initData)), displayName: auth.displayName };
        if (!data?.played) return send(404);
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
        const path = "/cards/" + key() + "." + (format === "png" ? "png" : "jpg");
        cards.set(path, {
          data: summary({
            ...s.data,
            displayName: s.displayName,

            showName,
            showVolume,
            volumeCents: s.volumeCents,
          }),
          until: now + 900,
          format,
        });
        return origin + path;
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
    } catch {
      return send(503);
    }
  });
}
