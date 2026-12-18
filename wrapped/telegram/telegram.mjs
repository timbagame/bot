import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

function requireValid(ok) {
  if (!ok) throw new Error("Invalid Telegram input");
}

function checkToken(token) {
  requireValid(typeof token === "string" && /^[0-9]+:[A-Za-z0-9_-]+$/.test(token));
}

function userNumber(id) {
  requireValid(typeof id === "string" && /^[1-9][0-9]{0,15}$/.test(id));
  requireValid(Number.isSafeInteger(Number(id)));
  return Number(id);
}

// Call on the server, using the unmodified Telegram.WebApp.initData string.
export function verifyInitData(raw, botToken, nowSeconds = Math.floor(Date.now() / 1000)) {
  checkToken(botToken);
  requireValid(typeof raw === "string" && raw.length > 0 && raw.length <= 16384);
  requireValid(!/%(?![0-9a-f]{2})/i.test(raw));
  const params = new URLSearchParams(raw);
  const keys = [...params.keys()];
  requireValid(new Set(keys).size === keys.length);
  for (const [key, value] of params) {
    requireValid(/^[a-zA-Z0-9_]+$/.test(key) && !/[\r\n\0]/.test(value));
  }
  const hash = params.get("hash");
  requireValid(hash && /^[a-f0-9]{64}$/.test(hash));
  params.delete("hash");
  // Telegram's bot-token HMAC includes signature when present.
  params.sort();
  const data = [...params].map(([key, value]) => key + "=" + value).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(data).digest();
  requireValid(timingSafeEqual(expected, Buffer.from(hash, "hex")));
  const date = params.get("auth_date");
  requireValid(date && /^[0-9]{1,12}$/.test(date) && Number.isSafeInteger(nowSeconds));
  const authDate = Number(date);
  requireValid(authDate > 0 && nowSeconds - authDate <= 300 && authDate - nowSeconds <= 30);
  let user;
  try {
    user = JSON.parse(params.get("user"));
  } catch {
    throw new Error("Invalid Telegram input");
  }
  requireValid(Number.isSafeInteger(user?.id) && user.id > 0 && !user.is_bot);
  const handle =
    typeof user.username === "string" && /^[a-z0-9_]{1,32}$/i.test(user.username)
      ? "@" + user.username
      : "";
  const first =
    typeof user.first_name === "string"
      ? [
          ...user.first_name
            .normalize("NFC")
            .replace(/[\p{C}@]/gu, "")
            .trim(),
        ]
          .slice(0, 24)
          .join("")
      : "";
  return { id: String(user.id), authDate, replayKey: hash, displayName: handle || first };
}

function cardURL(raw) {
  requireValid(
    typeof raw === "string" && /^https:\/\/[a-z0-9.-]+(?::\d+)?\/[a-z0-9_./-]+$/i.test(raw),
  );
  const url = new URL(raw);
  requireValid(!/\.(?:png|gif|webp)$/i.test(url.pathname));
  return url;
}

// Only pass server-generated card URLs. This never sends a chat message.
export async function prepareShare({
  botToken,
  userId,
  photoUrl,
  thumbnailUrl,
  launchUrl,
  year,
  displayName,
}) {
  checkToken(botToken);
  const user_id = userNumber(userId);
  const photo = cardURL(photoUrl);
  const thumb = cardURL(thumbnailUrl);
  requireValid(photo.origin === thumb.origin);
  requireValid(/^20[0-9]{2}$/.test(String(year)));
  requireValid(
    typeof launchUrl === "string" &&
      /^https:\/\/t\.me\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)?(?:\?start(?:app)?=[A-Za-z0-9_-]{1,512})?$/.test(
        launchUrl,
      ),
  );
  const body = {
    user_id,
    result: {
      type: "photo",
      id: randomUUID(),
      photo_url: photo.href,
      thumbnail_url: thumb.href,
      parse_mode: "HTML",
      caption:
        "<b>" +
        (displayName
          ? displayName.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") +
            " · "
          : "My ") +
        "Timba Wrapped " +
        year +
        "</b>\n\n<i>Think you can beat me?</i>",
      reply_markup: { inline_keyboard: [[{ text: "Get your Wrapped", url: launchUrl }]] },
    },
    allow_user_chats: true,
    allow_bot_chats: false,
    allow_group_chats: true,
    allow_channel_chats: true,
  };
  try {
    const res = await fetch(
      "https://api.telegram.org/bot" + botToken + "/savePreparedInlineMessage",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (res.ok) {
      const msg = await res.json();
      if (
        msg.ok === true &&
        typeof msg.result?.id === "string" &&
        msg.result.id.length > 0 &&
        Number.isSafeInteger(msg.result.expiration_date) &&
        msg.result.expiration_date > Date.now() / 1000
      ) {
        return msg.result.id;
      }
    }
  } catch {
    /* Transport errors can contain the bot token. */
  }
  throw new Error("Telegram sharing unavailable");
}
