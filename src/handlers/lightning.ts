import { InlineKeyboard, InputFile, type Bot, type Context } from "grammy";
import {
  FixedFloatClient,
  fixedFloatConfig,
  DepositInputError,
} from "../services/lightning/fixedfloat";
import { DepositStore, type Deposit } from "../services/lightning/store";
import { LightningDeposits, hasSettlementTransfer } from "../services/lightning/service";
import type { WalletManager } from "../utils/wallet";
import { escapeHtml } from "../utils/format-amount";
import QRCode from "qrcode";
import { respondWithMenu } from "../utils/menu-response";
import { showCustomAmountPrompt } from "../utils/wallet-ui";
import { replyEphemeralToSender } from "../utils/context-helpers";
import {
  findInputSession,
  getInputSession,
  clearInputSession,
  clearInputSessionsWhere,
  markInputSessionProcessing,
  clearInputSessionProcessing,
} from "../utils/user-state";
import {
  depositUsdLimits,
  depositUsdPresets,
  usdToSats,
  usdLabel,
  type DepositMarket,
} from "../services/lightning/usd";

export function depositQuoteErrorMessage(error: unknown): string {
  return error instanceof DepositInputError
    ? error.message
    : "Unable to get a quote right now. Please try again shortly.";
}

export function depositMessage(deposit: Deposit) {
  const order = deposit.order;
  const keyboard = new InlineKeyboard();
  const payUsd = order?.from.usd ?? deposit.payUsd;
  const receiveUsd = order?.to.usd ?? deposit.receiveUsd;
  const sats = BigInt(deposit.sats).toLocaleString("en-US");
  const pay = `${sats} sats${payUsd ? ` (≈ ${usdLabel(payUsd)})` : ""}`;
  const receive = `${escapeHtml(order?.to.amount ?? deposit.quotedSol)} SOL${receiveUsd ? ` (≈ ${usdLabel(receiveUsd)})` : ""}`;
  let text: string;
  if (deposit.state === "quoted") {
    text = `⚡ <b>Deposit via Lightning</b>\n\nYou pay: ${pay}\nYou receive: ≈ ${receive}\nFee: 1%\n\nQuote valid for one minute.`;
    keyboard
      .text("Create invoice", `ln_create:${deposit.id}`)
      .row()
      .text("Change amount", `ln_cancel:${deposit.id}`)
      .text("← Deposit", "wallet_deposit");
  } else if (deposit.state === "completed") {
    const amount = order?.to.tx?.amount ?? order?.to.amount ?? deposit.quotedSol;
    const actualUsd =
      receiveUsd && Number(order?.to.amount) > 0
        ? (Number(receiveUsd) * Number(amount)) / Number(order!.to.amount)
        : undefined;
    text = `✅ <b>Deposit received</b>\n\n${escapeHtml(amount)} SOL${actualUsd ? ` (≈ ${usdLabel(actualUsd)})` : ""} arrived in your wallet.`;
    if (order?.to.tx?.id)
      keyboard
        .url("View transaction", `https://solscan.io/tx/${encodeURIComponent(order.to.tx.id)}`)
        .row();
  } else if (deposit.state === "unknown" || deposit.state === "creating") {
    text =
      "The invoice request could not be confirmed. Please contact support before creating another deposit.";
    if (order) text += `\nFixedFloat order: ${escapeHtml(order.id)}`;
  } else if (deposit.state === "expired" || deposit.state === "failed") {
    text = "This deposit request has expired or could not be created. Do not pay an old invoice.";
    keyboard.text("New deposit", "wallet_deposit").row();
  } else if (deposit.state === "emergency") {
    text = `FixedFloat needs your attention for order ${escapeHtml(order?.id ?? "")}. Open the order to review its exchange or refund options.`;
  } else if (deposit.state === "settling" || (order && order.status !== "NEW")) {
    text = `⏳ <b>Deposit processing</b>\n\nPayment received. Waiting for SOL to arrive.\nYou receive: ≈ ${receive}\n\nThis card updates automatically.`;
  } else if (order && order.time.expiration * 1000 > Date.now()) {
    text = `⚡ <b>Pay with Lightning</b>\n\nYou pay: ${pay}\nYou receive: ≈ ${receive}\nFee: 1%\n\n<code>${escapeHtml(order.from.address)}</code>\n\nTap the invoice to copy. Pay once before ${new Date(order.time.expiration * 1000).toISOString().slice(11, 16)} UTC.`;
  } else {
    text = "This invoice has expired. Do not pay it. Checking the final order status…";
  }
  if (order && ["active", "settling", "emergency", "expired"].includes(deposit.state))
    keyboard.url("Open FixedFloat order", `https://ff.io/order/${order.id}`).row();
  if (["active", "settling", "emergency", "unknown", "creating"].includes(deposit.state))
    keyboard.text("🔁 Refresh", `ln_status:${deposit.id}`).row();
  if (deposit.state === "quoted" || (deposit.state === "active" && order?.status === "NEW"))
    text +=
      '\n\nExchange provided by <a href="https://ff.io/terms-of-service">FixedFloat service rules</a>.';
  if (deposit.state !== "quoted")
    keyboard.text("← Deposit", "wallet_deposit").text("← Wallet", "main_wallet");
  return { text, keyboard };
}

export function depositMethodsMessage(lightningEnabled: boolean) {
  const keyboard = new InlineKeyboard().text("◎ Solana", "deposit_solana");
  if (lightningEnabled) keyboard.text("⚡ Lightning", "wallet_lightning");
  keyboard.row().text("← Wallet", "main_wallet");
  return { text: "💰 <b>Deposit</b>\n\nChoose a deposit method.", keyboard };
}

export function depositAmountMessage(market: DepositMarket, error?: string) {
  const { min, max } = depositUsdLimits(market);
  const keyboard = new InlineKeyboard();
  const presets = depositUsdPresets(market);
  for (const amount of presets) keyboard.text(`$${amount}`, `ln_usd:${amount}`);
  if (presets.length > 0) keyboard.row();
  keyboard.text("✏️ Custom Amount", "ln_custom").row().text("← Deposit", "wallet_deposit");
  return {
    text: `⚡ <b>Deposit via Lightning</b>\n\n${error ? `${escapeHtml(error)}\n\n` : ""}Choose an amount in USD.\nLimits: ${usdLabel(min)} to ${usdLabel(max)}`,
    keyboard,
  };
}

export function registerLightningDeposits(
  bot: Bot,
  wallet: WalletManager,
  clearWalletCache: (id: bigint) => void | Promise<void>,
  dependencies?: { client: FixedFloatClient; store: DepositStore },
) {
  // The client, store and service exist together or not at all.
  const connect = (client: FixedFloatClient, store: DepositStore) => ({
    client,
    store,
    service: new LightningDeposits(store, client, async (signature, destination, lamports) => {
      const tx = await wallet.getConnection().getParsedTransaction(signature, {
        commitment: "finalized",
        maxSupportedTransactionVersion: 0,
      });
      return hasSettlementTransfer(tx, destination, lamports);
    }),
  });
  type Backend = ReturnType<typeof connect>;
  const config = dependencies ? null : fixedFloatConfig();
  const backend: Backend | null = dependencies
    ? connect(dependencies.client, dependencies.store)
    : config
      ? connect(
          new FixedFloatClient(config),
          new DepositStore(
            config.secret,
            process.env["FIXEDFLOAT_DATABASE_FILE"] ?? "lightning.sqlite",
            true,
          ),
        )
      : null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  /** Returns the sender's id in a private chat; elsewhere it tells them to open one. */
  const privateOwner = async (ctx: Context): Promise<string | undefined> => {
    if (ctx.chat?.type === "private" && ctx.from) return String(ctx.from.id);
    if (ctx.callbackQuery)
      await ctx.answerCallbackQuery({ text: "Open a private chat with the bot to deposit." });
    else await replyEphemeralToSender(ctx, "Open a private chat with the bot to deposit.");
    return undefined;
  };
  // Navigation invalidates amount prompts and detaches status updates from reused cards.
  bot.use(async (ctx, next) => {
    if (
      ctx.chat?.type === "private" &&
      ctx.from &&
      (ctx.callbackQuery || ctx.message?.text?.startsWith("/"))
    ) {
      const owner = String(ctx.from.id);
      clearInputSessionsWhere(
        (_key, session) => session.type === "deposit_usd" && session.initiatorId === owner,
      );
      const message = ctx.callbackQuery?.message;
      if (message) backend?.store.detachMessage(owner, message.message_id);
    }
    await next();
  });
  const render = async (
    ctx: Context,
    payload: { text: string; keyboard: InlineKeyboard },
    target?: number,
  ) => {
    const message = ctx.callbackQuery?.message;
    // Telegram cannot turn a photo into text. Replace media cards so a Solana QR
    // is never left above Lightning payment instructions. Replace old reply cards
    // too: editing their text cannot remove Telegram's reply header.
    const replaceCard = Boolean(
      message &&
      (!("text" in message) || "reply_to_message" in message || "external_reply" in message),
    );
    const result = await respondWithMenu(ctx, payload, {
      // respondWithMenu edits the target chat only together with a target message.
      targetChatId: ctx.chatId,
      targetMessageId: target,
      replyToMessageId: null,
      skipEdit: replaceCard,
    });
    if (replaceCard && result.respondedWithReply) await ctx.deleteMessage().catch(() => {});
    return result;
  };
  const show = async (ctx: Context, store: DepositStore, deposit: Deposit, target?: number) => {
    const message = await render(ctx, depositMessage(deposit), target);
    // Stryker disable next-line ConditionalExpression: respondWithMenu returns a null id only for a sent message without message_id, which the Bot API never returns.
    if (message.messageId) {
      store.rememberMessage(deposit.id, message.messageId);
      store.markNotified(deposit.id);
    }
  };
  const methods = async (ctx: Context) => {
    const owner = await privateOwner(ctx);
    if (owner === undefined) return;
    if (backend) {
      const active = backend.store.active(owner);
      if (active?.state === "quoted") backend.store.cancelQuote(active.id, active.owner);
    }
    await render(ctx, depositMethodsMessage(Boolean(backend)));
  };
  // Every caller has checked that the update comes from the owner's private chat.
  const amount = async (ctx: Context, owner: string, input?: string, target?: number) => {
    if (!backend) {
      await render(
        ctx,
        {
          text: "Lightning deposits are temporarily unavailable.",
          keyboard: depositMethodsMessage(false).keyboard,
        },
        target,
      );
      return;
    }
    const { client, service, store } = backend;
    try {
      const active = store.active(owner);
      if (active) return await show(ctx, store, active, target);
      const market = await client.getMarket();
      if (!input) {
        await render(ctx, depositAmountMessage(market), target);
        return;
      }
      let sats: string;
      try {
        sats = usdToSats(input, market);
      } catch (error) {
        if (target) {
          await showCustomAmountPrompt({
            ctx,
            userId: owner,
            title: "✏️ <b>Deposit amount</b>",
            instructions: [
              escapeHtml(depositQuoteErrorMessage(error)),
              "Reply with an amount in USD.",
            ],
            cancelCallback: "wallet_lightning",
            cancelLabel: "← Back",
            state: { type: "deposit_usd", chatId: ctx.chatId, messageId: target },
          });
          return false;
        }
        await render(ctx, depositAmountMessage(market, depositQuoteErrorMessage(error)), target);
        return;
      }
      const destination = (await wallet.getPublicKey(BigInt(owner))).toBase58();
      try {
        await show(ctx, store, await service.quote(owner, destination, sats), target);
      } catch (error) {
        // Refresh moving limits without exposing obsolete sats-based instructions.
        await render(
          ctx,
          depositAmountMessage(
            await client.getMarket(),
            error instanceof DepositInputError
              ? "The deposit limits have changed. Choose another amount."
              : depositQuoteErrorMessage(error),
          ),
          target,
        );
      }
    } catch (error) {
      await render(
        ctx,
        {
          text: depositQuoteErrorMessage(error),
          keyboard: new InlineKeyboard()
            .text("🔁 Retry", "wallet_lightning")
            .row()
            .text("← Deposit", "wallet_deposit"),
        },
        target,
      );
    }
  };
  bot.callbackQuery(
    ["wallet_deposit", "wallet_lightning", "deposit_solana", "ln_custom"],
    async (ctx) => {
      const owner = await privateOwner(ctx);
      if (owner === undefined) return;
      await ctx.answerCallbackQuery();
      if (ctx.callbackQuery.data === "wallet_deposit") return await methods(ctx);
      if (ctx.callbackQuery.data === "wallet_lightning") return await amount(ctx, owner);
      if (ctx.callbackQuery.data === "ln_custom") {
        if (!backend) return await amount(ctx, owner);
        const active = backend.store.active(owner);
        if (active) return await show(ctx, backend.store, active);
        await showCustomAmountPrompt({
          ctx,
          userId: owner,
          title: "✏️ <b>Deposit amount</b>",
          instructions: ["Reply with an amount in USD, such as 20 or 20.50."],
          cancelCallback: "wallet_lightning",
          cancelLabel: "← Back",
          state: { type: "deposit_usd" },
        });
        return;
      }
      const address = (await wallet.getPublicKey(BigInt(owner))).toBase58();
      const caption = `◎ <b>Deposit on Solana</b>\n\nSend SOL or Solana tokens to this address.\n\n<code>${escapeHtml(address)}</code>\n\nTap the address to copy, or scan the QR code.`;
      const reply_markup = new InlineKeyboard()
        .text("← Deposit", "wallet_deposit")
        .text("← Wallet", "main_wallet");
      const photo = new InputFile(
        await QRCode.toBuffer(address, { width: 512, margin: 4 }),
        "solana-deposit.png",
      );
      await ctx.editMessageMedia(
        { type: "photo", media: photo, caption, parse_mode: "HTML" },
        { reply_markup },
      );
    },
  );
  bot.callbackQuery(/^ln_usd:(\d+(?:\.\d{1,2})?)$/, async (ctx) => {
    const owner = await privateOwner(ctx);
    if (owner === undefined) return;
    await ctx.answerCallbackQuery();
    await amount(ctx, owner, ctx.match[1]);
  });
  // Old sats buttons must never be reinterpreted as dollars.
  bot.callbackQuery(/^ln_quote:\d+$/, async (ctx) => {
    const owner = await privateOwner(ctx);
    if (owner === undefined) return;
    await ctx.answerCallbackQuery();
    await amount(ctx, owner);
  });
  bot.on("message:text", async (ctx, next) => {
    // The navigation middleware above already ended this user's amount prompts for a command.
    if (ctx.chat.type !== "private") return await next();
    const reply = ctx.message.reply_to_message?.message_id;
    const pending = reply
      ? { key: `${ctx.chat.id}_${reply}`, session: getInputSession(`${ctx.chat.id}_${reply}`) }
      : findInputSession(
          (_key, session) =>
            session.chatId === ctx.chat.id && session.initiatorId === String(ctx.from.id),
        );
    if (
      !pending?.session ||
      pending.session.type !== "deposit_usd" ||
      pending.session.initiatorId !== String(ctx.from.id)
    )
      return await next();
    const lockerId = String(ctx.message.message_id);
    if (!markInputSessionProcessing(pending.key, lockerId)) return;
    try {
      const accepted = await amount(
        ctx,
        String(ctx.from.id),
        ctx.message.text,
        pending.session.messageId,
      );
      if (accepted !== false) clearInputSession(pending.key, lockerId);
    } finally {
      clearInputSessionProcessing(pending.key, lockerId);
    }
  });
  bot.callbackQuery(/^ln_(create|status|cancel):([0-9a-f-]{36})$/, async (ctx) => {
    const owner = await privateOwner(ctx);
    if (owner === undefined) return;
    await ctx.answerCallbackQuery();
    if (!backend) return await amount(ctx, owner);
    const { store, service } = backend;
    const id = ctx.match[2]!;
    const deposit = store.get(id);
    if (!deposit || deposit.owner !== owner) return;
    if (ctx.match[1] === "cancel") {
      store.cancelQuote(id, owner);
      await amount(ctx, owner);
      return;
    }
    try {
      await show(ctx, store, ctx.match[1] === "create" ? await service.create(id, owner) : deposit);
    } catch {
      await render(ctx, {
        text: "Unable to load the deposit. Please try again shortly.",
        keyboard: new InlineKeyboard().text("← Deposit", "wallet_deposit"),
      });
    }
  });
  async function tick({ service, store }: Backend) {
    if (running) return;
    running = true;
    try {
      await service.poll();
      for (const deposit of store.notifications()) {
        const { text, keyboard } = depositMessage(deposit);
        try {
          if (deposit.state === "completed") await clearWalletCache(BigInt(deposit.owner));
          // Stryker disable next-line OptionalChaining: deposit rows are never deleted, so this row exists.
          if (store.get(deposit.id)?.messageId !== deposit.messageId) continue;
          try {
            await bot.api.editMessageText(deposit.owner, deposit.messageId!, text, {
              parse_mode: "HTML",
              reply_markup: keyboard,
              link_preview_options: { is_disabled: true },
            });
          } catch (error) {
            if (!(error instanceof Error) || !error.message.includes("no text")) throw error;
            await bot.api.editMessageCaption(deposit.owner, deposit.messageId!, {
              caption: text,
              parse_mode: "HTML",
              reply_markup: keyboard,
            });
          }
          store.markNotified(deposit.id);
        } catch (error) {
          if (
            error instanceof Error &&
            [
              "message is not modified",
              "message to edit not found",
              "bot was blocked",
              "chat not found",
            ].some((message) => error.message.includes(message))
          )
            store.markNotified(deposit.id);
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    open: methods,
    start() {
      if (timer || !backend) return;
      const started = backend;
      timer = setInterval(() => {
        void tick(started).catch(() => {});
      }, 10_000);
      timer.unref();
      void tick(started).catch(() => {});
    },
    stop() {
      // clearInterval ignores undefined.
      clearInterval(timer);
      timer = undefined;
    },
  };
}
