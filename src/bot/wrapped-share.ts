import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Api } from "grammy";
import { readProtectedSecretFile } from "../utils/secrets";
import { verifyInitData } from "./wrapped-auth";

type Bot = {
  botInfo: { id: number; username: string };
  api: Pick<Api, "savePreparedInlineMessage">;
};

export type WrappedIdentity = {
  wallet: string;
  tips: { sent: number; received: number };
  tokens: Record<string, [string, number]>;
};

const YEAR_2026_START = Date.UTC(2026, 0, 1) / 1000;
const YEAR_2026_END = Date.UTC(2027, 0, 1) / 1000;

export function loadWrappedShareKey(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const file = env["WRAPPED_SHARE_KEY_FILE"]?.trim();
  if (file) {
    try {
      return readProtectedSecretFile(file, "Wrapped share key file");
    } catch {
      return undefined;
    }
  }
  return env["WRAPPED_SHARE_KEY"]?.trim() || undefined;
}

async function authenticateRequest(
  request: Request,
  env: Record<string, string | undefined>,
): Promise<{ raw: string } | { response: Response }> {
  const secret = loadWrappedShareKey(env);
  const presented = request.headers.get("authorization") ?? "";
  if (!secret || !/^[a-f0-9]{64}$/.test(secret) || !/^HMAC [a-f0-9]{64}$/.test(presented)) {
    return { response: new Response(null, { status: 403 }) };
  }
  const length = Number(request.headers.get("content-length"));
  if (!length || length > 24000 || request.headers.get("content-type") !== "application/json") {
    return { response: new Response(null, { status: 400 }) };
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 24000) {
    return { response: new Response(null, { status: 400 }) };
  }
  const expected = createHmac("sha256", secret).update(raw).digest("hex");
  if (!timingSafeEqual(Buffer.from(presented.slice(5)), Buffer.from(expected))) {
    return { response: new Response(null, { status: 403 }) };
  }
  return { raw };
}

export async function resolveWrappedIdentity(
  request: Request,
  bot: Pick<Bot, "botInfo">,
  lookup: (telegramId: string, cutoff: number) => WrappedIdentity | null,
  env: Record<string, string | undefined> = process.env,
  check = verifyInitData,
): Promise<Response> {
  const verified = await authenticateRequest(request, env);
  if ("response" in verified) return verified.response;
  try {
    const { initData, cutoff } = JSON.parse(verified.raw) as {
      initData: string;
      cutoff: number;
    };
    if (!Number.isSafeInteger(cutoff) || cutoff <= YEAR_2026_START || cutoff > YEAR_2026_END) {
      return new Response(null, { status: 400 });
    }
    const now = Math.floor(Date.now() / 1000);
    const auth = check(initData, String(bot.botInfo.id), now, 300);
    return Response.json({ identity: lookup(auth.id, cutoff) });
  } catch {
    return new Response(null, { status: 400 });
  }
}

export async function prepareWrappedCard(
  request: Request,
  bot: Bot,
  env: Record<string, string | undefined> = process.env,
  check = verifyInitData,
): Promise<Response> {
  const origin = env["WRAPPED_ORIGIN"];
  if (!origin || !/^https:\/\/[a-z0-9.-]+$/i.test(origin)) {
    return new Response(null, { status: 403 });
  }
  const verified = await authenticateRequest(request, env);
  if ("response" in verified) return verified.response;
  try {
    const { initData, photo, thumb, showName } = JSON.parse(verified.raw) as {
      initData: string;
      photo: string;
      thumb: string;
      showName: boolean;
    };
    if (
      ![photo, thumb].every(
        (path) => typeof path === "string" && /^\/cards\/[a-f0-9]{64}\.jpg$/.test(path),
      )
    ) {
      return new Response(null, { status: 400 });
    }
    const now = Math.floor(Date.now() / 1000);
    const auth = check(initData, String(bot.botInfo.id), now, 1500);
    const name =
      showName === true && auth.displayName
        ? auth.displayName
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;") + " · "
        : "My ";
    const result = await bot.api.savePreparedInlineMessage(
      Number(auth.id),
      {
        type: "photo",
        id: randomUUID(),
        photo_url: origin + photo,
        thumbnail_url: origin + thumb,
        parse_mode: "HTML",
        caption: "<b>" + name + "Timba Wrapped 2026</b>\n\n<i>Think you can beat me?</i>",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "Get your Wrapped",
                url: "https://t.me/" + bot.botInfo.username + "/wrapped?startapp=wrapped_2026",
              },
            ],
          ],
        },
      },
      {
        allow_user_chats: true,
        allow_bot_chats: false,
        allow_group_chats: true,
        allow_channel_chats: true,
      },
    );
    if (!result.id || result.expiration_date <= now) throw Error("Expired preparation");
    return Response.json({ id: result.id });
  } catch {
    return new Response(null, { status: 400 });
  }
}
