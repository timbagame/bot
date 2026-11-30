import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Context } from "grammy";
import { PublicKey } from "#solana";
import { GameManager } from "../src/utils/game";
import type { GameMessage } from "../src/types";
import type { CachedPriceLookup } from "../src/utils/price-service";
import { fake, makeTestGameManager } from "./helpers/fakes";

const GAME_ADDRESS = new PublicKey("BPFLoader1111111111111111111111111111111111").toBase58();
const MISSING = new Error("Bad Request: message to edit not found");
const NOT_MODIFIED = new Error("Bad Request: message is not modified");
const NO_TEXT = new Error("Bad Request: there is no text in the message to edit");
const NO_CAPTION = new Error("Bad Request: there is no caption in the message to edit");

type Payload = Awaited<ReturnType<GameManager["buildGameMessagePayload"]>>;
type Edit = (...args: unknown[]) => Promise<unknown>;
type TerminalLookup = GameManager["getPersistedTerminalUpdate"];

let warnSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  GameManager.resetForTest();
  warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  logSpy = spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  logSpy.mockRestore();
  GameManager.resetForTest();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

const build = (
  options: {
    stored?: Record<string, unknown> | null;
    dbMessages?: unknown;
    targets?: GameMessage[] | null;
    media?: Payload["media"];
    api?: Partial<Record<"text" | "caption" | "media" | "markup", Edit>>;
  } = {},
) => {
  const getGameMessages = mock(() => options.dbMessages ?? []);
  const gm = makeTestGameManager({
    db: { getGame: () => options.stored ?? null, getGameMessages },
  });
  const format = spyOn(gm, "formatGameMessage").mockImplementation(
    async (_ctx, _pda, _type, _amount, _creator, status) => ({
      messageText: `card ${status}`,
      keyboard: [[{ text: "Join", callback_data: "join" }]],
    }),
  );
  const payload = mock<GameManager["buildGameMessagePayload"]>(
    async (_ctx, _params, formatted) => ({
      text: formatted?.messageText ?? "",
      keyboard: formatted?.keyboard ?? [],
      media: options.media,
    }),
  );
  gm["buildGameMessagePayload"] = payload;
  const recreate = mock<GameManager["recreateMissingGameMessage"]>(async () => true);
  gm["recreateMissingGameMessage"] = recreate;
  const api = {
    editMessageText: mock(options.api?.text ?? (async () => true)),
    editMessageCaption: mock(options.api?.caption ?? (async () => true)),
    editMessageMedia: mock(options.api?.media ?? (async () => true)),
    editMessageReplyMarkup: mock(options.api?.markup ?? (async () => true)),
  };
  const ctx = fake<Context>({ api });
  if (options.targets !== null) {
    const targets = options.targets ?? [{ chatId: 1, messageId: 10, usesVideo: false }];
    gm["activeGameMessages"].set(
      GAME_ADDRESS,
      new Map(targets.map((target) => [target.chatId, target])),
    );
  }
  const update = (
    status = "Active",
    extra: {
      winner?: string;
      pot?: number;
      signature?: string;
      generation?: number;
      request?: Parameters<GameManager["updateGameMessageInternal"]>[11];
    } = {},
  ) =>
    gm["updateGameMessageInternal"](
      ctx,
      GAME_ADDRESS,
      "coinflip",
      5,
      "creator",
      status,
      "TOK",
      extra.winner,
      extra.pot,
      extra.signature,
      extra.generation,
      extra.request,
    );
  const tracked = () => gm["activeGameMessages"].get(GAME_ADDRESS);
  return { gm, api, format, payload, recreate, update, tracked, getGameMessages };
};

describe("updateGameMessageInternal request and early checks", () => {
  test("without a request the update builds one from its arguments", async () => {
    const { gm, update } = build();
    const original = gm["isSupersededActiveGameMessageUpdate"].bind(gm);
    const superseded = mock<GameManager["isSupersededActiveGameMessageUpdate"]>(original);
    gm["isSupersededActiveGameMessageUpdate"] = superseded;

    await update("Active", { winner: "W", pot: 4, signature: "S", generation: 1 });

    expect(superseded.mock.calls[0]?.[1]).toEqual({
      status: "Active",
      winnerAddress: "W",
      totalPot: 4,
      winnerSignature: "S",
    });
  });

  test("a superseded update formats nothing", async () => {
    const { gm, update, format } = build();
    gm["isSupersededActiveGameMessageUpdate"] = () => true;

    await update();

    expect(format).not.toHaveBeenCalled();
  });

  test("a stored completion is drawn once, with the stored result", async () => {
    const { update, format, api } = build({
      stored: { status: "completed", winner_address: "Win", total_amount: 9 },
    });

    await update("Active");

    expect(format).toHaveBeenCalledTimes(1);
    expect(format.mock.calls[0]?.slice(5, 9)).toEqual(["Completed", "TOK", "Win", 9]);
    expect(api.editMessageText.mock.calls[0]?.[2]).toBe("card Completed");
  });
});

describe("updateGameMessageInternal targets", () => {
  test("an empty target map is restored from the database", async () => {
    const { update, api, tracked } = build({
      targets: [],
      dbMessages: [{ chatId: 3, messageId: 30 }],
    });

    await update();

    expect(api.editMessageCaption.mock.calls[0]?.slice(0, 2)).toEqual([3, 30]);
    expect(tracked()?.get(3)).toEqual({ chatId: 3, messageId: 30, usesVideo: true });
  });

  test.each([
    ["an empty list", []],
    ["no list", null],
  ])("a database with %s restores nothing", async (_name, dbMessages) => {
    const { update, format, tracked, getGameMessages } = build({ targets: null, dbMessages });

    await update();

    expect(getGameMessages).toHaveBeenCalledWith(GAME_ADDRESS);
    expect(tracked()).toBeUndefined();
    expect(format).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("an empty target map that the database cannot fill formats nothing", async () => {
    const { update, format, tracked } = build({ targets: [], dbMessages: [] });

    await update();

    expect(tracked()?.size).toBe(0);
    expect(format).not.toHaveBeenCalled();
  });

  test("an update superseded during the edits skips the chats that have not started", async () => {
    const targets = [1, 2, 3, 4, 5].map((chatId) => ({
      chatId,
      messageId: 10 + chatId,
      usesVideo: false,
    }));
    const { gm, update, payload } = build({ targets });
    let newerUpdate = false;
    gm["isSupersededActiveGameMessageUpdate"] = () => newerUpdate;
    payload.mockImplementation(async (_ctx, _params, formatted) => {
      // A newer update arrives while the first four chats build their payloads.
      await tick();
      newerUpdate = true;
      return { text: formatted?.messageText ?? "", keyboard: [], media: undefined };
    });
    const lookup = mock<TerminalLookup>(() => null);
    gm["getPersistedTerminalUpdate"] = lookup;

    await update();

    expect(payload).toHaveBeenCalledTimes(4);
    // Two reads before the edits, then one before and one after each started payload.
    // The fifth chat starts after the update is known to be superseded and reads nothing.
    expect(lookup).toHaveBeenCalledTimes(10);
  });

  test("the cached price goes to the formatter and to each payload", async () => {
    const { gm, update, format, payload } = build();
    const price: CachedPriceLookup = { price: 2, identifier: "MINT", resolvedAt: 1 };
    gm["gamePriceCache"].setWithTTL(GAME_ADDRESS, price);

    await update();
    gm["gamePriceCache"].clear();

    expect(format.mock.calls[0]?.[10]).toEqual({ priceHint: price, gameAccount: undefined });
    expect(payload.mock.calls[0]?.[1].options).toEqual({ priceHint: price });
  });
});

describe("updateGameMessageInternal completion found during the update", () => {
  const completion = { status: "Completed" as const, winnerAddress: "Win", totalPot: 9 };

  test.each([
    ["before the edits start", 2],
    ["before a chat's payload", 3],
  ])("a completion found %s redraws the card as completed", async (_name, foundAtCall) => {
    const { gm, update, api } = build();
    let calls = 0;
    gm["getPersistedTerminalUpdate"] = mock<TerminalLookup>((_address, status) => {
      calls += 1;
      return calls === foundAtCall || status.toLowerCase() === "completed" ? completion : null;
    });

    await update("Active");

    expect(api.editMessageText.mock.calls.map((call) => call[2])).toEqual(["card Completed"]);
  });
});

describe("updateGameMessageInternal tracked cards", () => {
  test("a caption fallback marks only that chat as media and keeps the other chats", async () => {
    const other = { chatId: 2, messageId: 20, usesVideo: false };
    const { update, tracked } = build({
      targets: [{ chatId: 1, messageId: 10, usesVideo: false }, other],
      api: {
        text: async (chatId) => {
          if (chatId === 1) throw NO_TEXT;
          return true;
        },
      },
    });

    await update();

    expect(tracked()?.get(1)).toEqual({ chatId: 1, messageId: 10, usesVideo: true });
    expect(tracked()?.get(2)).toBe(other);
  });

  test("a chat cleared during its edit is tracked again", async () => {
    const holder: { gm?: GameManager } = {};
    const { gm, update, tracked } = build({
      targets: [{ chatId: 1, messageId: 10, usesVideo: true }],
      api: {
        caption: async () => {
          holder.gm?.["activeGameMessages"].delete(GAME_ADDRESS);
          return true;
        },
      },
    });
    holder.gm = gm;

    await update();

    expect(tracked()?.get(1)).toEqual({ chatId: 1, messageId: 10, usesVideo: true });
  });

  test("a text fallback for a chat cleared during the edit is tracked as text", async () => {
    const holder: { gm?: GameManager } = {};
    const { gm, update, tracked } = build({
      targets: [{ chatId: 1, messageId: 10, usesVideo: true }],
      api: {
        caption: async () => {
          holder.gm?.["activeGameMessages"].delete(GAME_ADDRESS);
          throw NO_CAPTION;
        },
      },
    });
    holder.gm = gm;

    await update();

    expect(tracked()?.get(1)).toEqual({ chatId: 1, messageId: 10, usesVideo: false });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["with a winner video", { fileId: "F", mediaType: "video" as const }],
    ["without a winner video", undefined],
  ])("an unchanged media card %s keeps its tracked entry", async (_name, media) => {
    const target = { chatId: 1, messageId: 10 };
    const { update, tracked, api } = build({
      targets: [target],
      media,
      api: {
        caption: async () => {
          throw NOT_MODIFIED;
        },
      },
    });

    await update("Active");

    expect(api.editMessageCaption).toHaveBeenCalledTimes(1);
    expect(tracked()?.get(1)).toBe(target);
  });
});

describe("updateGameMessageInternal winner media queue", () => {
  const media = { fileId: "F", mediaType: "video" as const };

  test("each chat's winner card has its own edit queue", async () => {
    const { update, api } = build({
      targets: [1, 2, 3].map((chatId) => ({ chatId, messageId: chatId * 10, usesVideo: true })),
      media,
      api: {
        media: async () => {
          await tick();
          return true;
        },
      },
    });

    await update("Completed");

    expect(api.editMessageMedia.mock.calls.map((call) => call[0])).toEqual([1, 2, 3]);
  });

  test("a winner edit replaced by a newer one ends quietly", async () => {
    const { update, api } = build({
      targets: [{ chatId: 1, messageId: 10, usesVideo: true }],
      media,
      api: {
        media: async () => {
          await tick();
          return true;
        },
      },
    });

    await Promise.all([update("Completed"), update("Completed"), update("Completed")]);

    expect(api.editMessageMedia).toHaveBeenCalledTimes(2);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("updateGameMessageInternal deleted cards", () => {
  test("two updates of a deleted card recreate it once", async () => {
    const { update, recreate } = build({
      api: {
        text: async () => {
          throw MISSING;
        },
      },
    });
    recreate.mockImplementation(async () => {
      await tick();
      return true;
    });

    await Promise.all([update(), update()]);

    expect(recreate).toHaveBeenCalledTimes(1);
    expect(recreate.mock.calls[0]?.[2]).toEqual({
      chatId: 1,
      messageText: "card Active",
      inlineKeyboard: { inline_keyboard: [[{ text: "Join", callback_data: "join" }]] },
      gameType: "coinflip",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["a winner card", { fileId: "F", mediaType: "video" as const }, "media"],
    ["a media card", undefined, "caption"],
  ] as const)("a deleted %s is recreated without a warning", async (_name, media, failing) => {
    const { update, recreate } = build({
      targets: [{ chatId: 1, messageId: 10, usesVideo: true }],
      media,
      api: {
        [failing]: async () => {
          throw MISSING;
        },
      },
    });

    await update("Completed");

    expect(recreate).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
