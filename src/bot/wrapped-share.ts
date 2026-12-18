import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Api } from "grammy";
import { verifyInitData } from "./wrapped-auth.ts";

type Bot = {
  botInfo: { id: number; username: string };
  api: Pick<Api, "savePreparedInlineMessage">;
};
export async function prepareWrappedCard(
  request: Request,
  bot: Bot,
  env: Record<string, string | undefined> = process.env,
  check = verifyInitData,
) {
  const origin = env["WRAPPED_ORIGIN"],
    secret = env["WRAPPED_SHARE_KEY"];
  const presented = request.headers.get("authorization") ?? "";
  if (
    !secret ||
    !/^[a-f0-9]{64}$/.test(secret) ||
    !origin ||
    !/^https:\/\/[a-z0-9.-]+$/i.test(origin) ||
    !/^HMAC [a-f0-9]{64}$/.test(presented)
  )
    return new Response(null, { status: 403 });
  try {
    const length = Number(request.headers.get("content-length"));
    if (!length || length > 24000 || request.headers.get("content-type") !== "application/json")
      return new Response(null, { status: 400 });
    const raw = await request.text();
    const expected = createHmac("sha256", secret).update(raw).digest("hex");
    if (!timingSafeEqual(Buffer.from(presented.slice(5)), Buffer.from(expected)))
      return new Response(null, { status: 403 });
    const { initData, photo, thumb, showName } = JSON.parse(raw) as {
      initData: string;
      photo: string;
      thumb: string;
      showName: boolean;
    };
    if (
      ![photo, thumb].every(
        (path) => typeof path === "string" && /^\/cards\/[a-f0-9]{64}\.jpg$/.test(path),
      )
    )
      return new Response(null, { status: 400 });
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
