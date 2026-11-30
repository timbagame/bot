import { parseGameCommandInput } from "../handlers/game-command-input";
import {
  findChallengeNames,
  namedReplyRefusal,
  resolveChallengeTarget,
} from "../utils/game-challenge";
import { replaceCommandWord } from "../utils/user-mention";
import { registerEvmSetup } from "./setup";
import { inferMaxPlayers } from "../utils/arg-parsing";
import { buildWalletCaption } from "../utils/wallet-ui";
import { createWalletKeyboard } from "../utils/keyboards";
import { respondWithMenu } from "../utils/menu-response";
import { routeNetworkCommand } from "./command-router";
import { evmGameActions } from "@timbagame/protocol/evm";
import { buildGameHeader, buildGameStatus, buildPrizeLine } from "../utils/game-ui";
import { escapeHtml } from "../utils/format-amount";
import { parseTokenAmount, formatTokenAmount } from "@timbagame/protocol/amounts";
import { GrammyError, Bot, InlineKeyboard, Context } from "grammy";
import type { Message, Update } from "grammy/types";
import { erc20Abi, formatUnits, getAddress, type Hex } from "viem";
import {
  validateGameDraft,
  gameCapabilities,
  GAME_DEFAULTS,
  gamePath,
} from "@timbagame/protocol/games";
import { timbaAbi } from "@timbagame/protocol/evm/v0.1.0";
import { loadEvmBotConfig } from "./config";
import { EvmBotStore, json, type EvmAction } from "./store";
import { EvmBotService, type ActionBody } from "./service";
import { loadWalletMnemonic, readProtectedSecretFile } from "../utils/secrets";

/** The words of a command, without empty strings. */
const words = (text: string) => text.match(/\S+/g) ?? [];

export function gameCallback(action: string, game: Hex) {
  return `evm:${action}:${Buffer.from(game.slice(2), "hex").toString("base64url")}`;
}
export function callbackGame(value: string): Hex {
  // A 32-byte id has 43 unpadded base64url characters. Bound the input before decoding.
  if (value.length !== 43) throw new Error("Invalid game callback");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new Error("Invalid game callback");
  return `0x${bytes.toString("hex")}`;
}
export function registerEvmBot(
  bot: Bot<Context>,
  file: string,
  defaults?: (
    chat: number,
    type: "coinflip" | "giveaway",
  ) => { maxPlayers: number; minPlayers: number; timeout: number; isPrivate: boolean },
  resolveSolana?: (
    token: string | undefined,
    chat: number,
  ) => Promise<{ address: string; symbol: string } | null>,
  dispatchSolana?: (ctx: Context) => Promise<void>,
) {
  const config = loadEvmBotConfig(file);
  const store = new EvmBotStore(
    config.database,
    `${config.chainId}:${config.address.toLowerCase()}`,
  );
  let service: EvmBotService;
  try {
    service = new EvmBotService(
      config,
      loadWalletMnemonic(),
      readProtectedSecretFile(config.oracleTokenFile, "EVM oracle API token"),
      store,
    );
  } catch (error) {
    // Close the database that the store opened, so a failed start leaves no open handle.
    store.close();
    throw error;
  }
  // A failed lookup counts as not found.
  const findSolana = (token: string | undefined, chat: number) =>
    resolveSolana ? resolveSolana(token, chat).catch(() => undefined) : Promise.resolve(undefined);
  const findMetadata = () => service.metadata().catch(() => undefined);
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS token_choices (id TEXT PRIMARY KEY, body TEXT NOT NULL, selected TEXT)",
  );
  bot.callbackQuery(/^game_choice:(\d+):(solana|evm)$/, async (ctx) => {
    const row = store.db
      .query<{ body: string; selected: string | null }, [string]>(
        "SELECT body,selected FROM token_choices WHERE id=?",
      )
      .get(ctx.match[1]!);
    if (!row) {
      await ctx.answerCallbackQuery("Selection unavailable.");
      return;
    }
    // The middleware saves only text commands.
    const saved = JSON.parse(row.body) as {
      update: Update & { message: Message.TextMessage };
      user: number;
      chat: number;
      solana: string;
      evm: string;
    };
    if (saved.user !== ctx.from.id || saved.chat !== ctx.chat?.id) {
      await ctx.answerCallbackQuery("Only the creator can choose.");
      return;
    }
    const chain = (row.selected ?? ctx.match[2]) as "solana" | "evm";
    store.db
      .query("UPDATE token_choices SET selected=? WHERE id=? AND selected IS NULL")
      .run(chain, ctx.match[1]!);
    const original = saved.update.message;
    // Find the token as when the command arrived, skipping whoever it names.
    const named = findChallengeNames(original);
    const parts = named?.args ?? words(original.text);
    const index = parseGameCommandInput(parts.slice(1)).mode === "menu" ? 1 : 2;
    const message = replaceCommandWord(original, named?.positions[index] ?? index, saved[chain]);
    const restored = new Context({ ...saved.update, message }, ctx.api, ctx.me);
    store.commandNetwork(String(restored.update.update_id), String(saved.chat), chain);
    await ctx.answerCallbackQuery();
    if (chain === "solana") await dispatchSolana?.(restored);
    else {
      const route = routeNetworkCommand(message.text, ctx.me.username, "evm")!;
      restored.match = route.args;
      await handlers.get(route.command)!(restored);
    }
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() });
  });
  const handlers = new Map<string, (ctx: Context) => Promise<void>>();
  const command = (name: string, handler: (ctx: Context) => Promise<void>) => {
    handlers.set(name, handler);
    bot.command(name, handler);
  };
  // Canonical commands route before the Solana handlers. Old EVM commands remain aliases.
  bot.on("message:text", async (ctx, next) => {
    const candidate = routeNetworkCommand(ctx.message.text, ctx.me.username, "evm");
    if (!candidate) return next();
    if (candidate.command === "ecf" || candidate.command === "egiveaway") {
      // Whoever a coinflip names is not its token.
      const named = candidate.command === "ecf" ? findChallengeNames(ctx.message) : null;
      const args = named?.args.slice(1) ?? words(candidate.args);
      const { token: tokenInput } = parseGameCommandInput(args);
      const preferred = store.network(String(ctx.chat.id));
      let selected: "solana" | "evm" = preferred;
      if (tokenInput) {
        const [solana, metadata] = await Promise.all([
          findSolana(tokenInput, ctx.chat.id),
          findMetadata(),
        ]);
        if (!metadata && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(tokenInput)) {
          await ctx.reply("Token lookup is temporarily unavailable. Please try again shortly.");
          return;
        }
        const tokens = metadata?.tokens ?? [];
        const evm = tokens.find(
          (t) =>
            t.symbol.toLowerCase() === tokenInput.toLowerCase() ||
            t.address.toLowerCase() === tokenInput.toLowerCase(),
        );
        if (!evm && !solana) {
          await ctx.reply("Token unavailable. Check its symbol or address.");
          return;
        }
        if (solana && evm) {
          const defaultSolana =
            preferred === "solana" ? await findSolana(undefined, ctx.chat.id) : null;
          // Stryker disable next-line OptionalChaining: evm was found in tokens, so tokens has a first entry.
          const defaultEvm = store.token(String(ctx.chat.id)) ?? tokens[0]?.address;
          const matchesDefault =
            preferred === "solana"
              ? defaultSolana?.address === solana.address
              : defaultEvm === evm.address;
          if (!matchesDefault) {
            store.db.query("INSERT OR IGNORE INTO token_choices (id,body) VALUES (?,?)").run(
              String(ctx.update.update_id),
              JSON.stringify({
                update: ctx.update,
                user: ctx.from.id,
                chat: ctx.chat.id,
                solana: solana.address,
                evm: evm.address,
              }),
            );
            await ctx.reply("Choose the token for this game:", {
              reply_markup: new InlineKeyboard()
                .text(`${solana.symbol} on Solana`, `game_choice:${ctx.update.update_id}:solana`)
                .text(`${evm.symbol} on ${config.name}`, `game_choice:${ctx.update.update_id}:evm`),
            });
            return;
          }
        } else selected = solana ? "solana" : "evm";
      }
      const network = store.commandNetwork(
        String(ctx.update.update_id),
        String(ctx.chat.id),
        selected,
      );
      if (network !== "evm") return next();
    } else if (candidate.command === "ewithdraw") {
      // The router puts the token first: SYMBOL AMOUNT ADDRESS, one space apart.
      const symbol = candidate.args.replace(/ .*/, "");
      const native = symbol.toUpperCase() === "ETH";
      const [solana, metadata] = await Promise.all([
        findSolana(symbol, ctx.chat.id),
        findMetadata(),
      ]);
      if (!metadata && !native) {
        await ctx.reply("Token lookup is temporarily unavailable. Please try again shortly.");
        return;
      }
      const evm =
        metadata?.tokens.some((token) => token.symbol.toLowerCase() === symbol.toLowerCase()) ||
        native;
      const selected =
        evm && !solana ? "evm" : solana && !evm ? "solana" : store.network(String(ctx.chat.id));
      if (
        store.commandNetwork(String(ctx.update.update_id), String(ctx.chat.id), selected) !== "evm"
      )
        return next();
    } else {
      const network =
        candidate.command === "evm"
          ? store.network(String(ctx.chat.id))
          : store.commandNetwork(String(ctx.update.update_id), String(ctx.chat.id));
      if (network !== "evm") return next();
    }
    ctx.match = candidate.args;
    await handlers.get(candidate.command)!(ctx);
  });

  bot.callbackQuery(/^game_network(?::(solana|evm))?$/, async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    if (ctx.chat.type !== "private") {
      const member = await ctx.getChatMember(ctx.from.id);
      if (member.status !== "creator" && member.status !== "administrator") {
        await ctx.answerCallbackQuery("Only group admins can change the network.");
        return;
      }
    }
    const choice = ctx.match[1];
    if (choice === "solana" || choice === "evm") store.setNetwork(String(ctx.chat.id), choice);
    await ctx.answerCallbackQuery();
    const selected = store.network(String(ctx.chat.id));
    await ctx.reply(
      `Network: ${selected === "evm" ? config.name : "Solana"}\nThis applies to new commands. Existing games and pending transactions stay on their original network.`,
      {
        reply_markup: new InlineKeyboard()
          .text("Solana", "game_network:solana")
          .text(config.name, "game_network:evm"),
      },
    );
  });
  bot.callbackQuery(/^(?:game_network_token|game_token:(0x[0-9a-fA-F]{40}))$/, async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    if (ctx.chat.type !== "private") {
      const member = await ctx.getChatMember(ctx.from.id);
      if (member.status !== "creator" && member.status !== "administrator") {
        await ctx.answerCallbackQuery("Only group admins can change the token.");
        return;
      }
    }
    try {
      const metadata = await service.metadata();
      const chosen = ctx.match[1];
      if (chosen) {
        const token = metadata.tokens.find(
          (token) => token.address.toLowerCase() === chosen.toLowerCase(),
        );
        // Stryker disable next-line CallExpression,StringLiteral: without this throw, token.address throws in the same try, and the catch gives the same answer.
        if (!token) throw new Error("Unsupported token");
        store.setToken(String(ctx.chat.id), token.address);
        store.setNetwork(String(ctx.chat.id), "evm");
      }
      const keyboard = new InlineKeyboard();
      for (const token of metadata.tokens)
        keyboard.text(token.symbol, `game_token:${token.address}`).row();
      await ctx.answerCallbackQuery();
      await ctx.reply(
        `Default token on ${config.name}: ${metadata.tokens.find((token) => token.address === store.token(String(ctx.chat!.id)))?.symbol ?? metadata.tokens[0]?.symbol ?? "none"}\nChoose a token for new games.`,
        { reply_markup: keyboard },
      );
    } catch {
      await ctx.answerCallbackQuery("Token settings are temporarily unavailable.");
    }
  });
  let busy = false;
  let stopped = false;
  let lastWarning = 0;
  const user = (ctx: Context) => {
    // Stryker disable next-line CallExpression,StringLiteral: without this throw, ctx.from.id throws on the next line, and every caller handles both errors the same way.
    if (!ctx.from) throw new Error("Missing user");
    return String(ctx.from.id);
  };
  const queue = (
    ctx: Context,
    kind: EvmAction["kind"],
    body: ActionBody,
    message: number,
    phase: EvmAction["phase"] = "new",
    requestId = String(ctx.update.update_id),
  ) => {
    const id = requestId;
    if (store.action(id)) return id;
    store.add({
      id,
      user: user(ctx),
      chat: ctx.chat!.id,
      message,
      kind,
      body: json({ ...body, createdAt: Date.now() }),
      phase,
      raw: null,
      hash: null,
    });
    return id;
  };
  const openSetup = registerEvmSetup(bot, store, config.name, async (ctx, setup) => {
    if (store.action(`setup:${setup.id}`)) return;
    const amount = validateGameDraft(
      {
        type: setup.type,
        tokenMint: setup.token.address,
        amount: setup.amount,
        minPlayers: setup.minPlayers,
        maxPlayers: setup.players,
        timeoutMinutes: setup.timeoutSeconds / 60,
        isPrivate: setup.isPrivate,
      },
      {
        decimals: setup.token.decimals,
        minimumAmount: formatTokenAmount(BigInt(setup.token.minimumAmount), setup.token.decimals),
      },
      gameCapabilities("evm"),
    );
    const balance = await service.client.readContract({
      address: setup.token.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [service.account(setup.user).address],
    });
    // Stryker disable next-line StringLiteral: the setup catch sends the same answer for every error.
    if (balance < amount) throw new Error("Insufficient token balance");
    queue(
      ctx,
      "create",
      {
        token: setup.token.address,
        amount: amount.toString(),
        gameType: setup.type === "coinflip" ? 0 : 1,
        minPlayers: setup.minPlayers,
        maxPlayers: setup.players,
        timeout: setup.timeoutSeconds,
        isPrivate: setup.isPrivate,
      },
      setup.message,
      "new",
      `setup:${setup.id}`,
    );
    await ctx.api
      .editMessageText(setup.chat, setup.message, "⏳ Creating game…")
      .catch(() => undefined);
  });
  command("evm", async (ctx) => {
    // Stryker disable next-line OptionalChaining: without a chat, ctx.reply below throws too.
    if (ctx.chat?.type !== "private") {
      await ctx.reply("Open a private chat with me and use /balance to view your wallet.");
      return;
    }
    try {
      const metadata = await service.metadata();
      const account = service.account(user(ctx));
      const native = await service.client.getBalance({ address: account.address });
      const balances = await Promise.all(
        metadata.tokens.map(async (token) => ({
          ticker: token.symbol,
          mint: token.address,
          amount: formatUnits(
            await service.client.readContract({
              address: token.address,
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [account.address],
            }),
            token.decimals,
          ),
        })),
      );
      await respondWithMenu(ctx, {
        text: buildWalletCaption(
          account.address,
          [{ ticker: "ETH", amount: formatUnits(native, 18) }, ...balances],
          { networkName: config.name, explorerUrl: null },
        ),
        parseMode: "HTML",
        keyboard: createWalletKeyboard(undefined, {
          swap: "",
          positions: "",
          withdraw: "evm_wallet_withdraw",
          refresh: "evm_wallet_refresh",
          settings: "game_network",
        }),
      });
    } catch {
      await ctx.reply(`${config.name} wallet is temporarily unavailable.`);
    }
  });
  bot.callbackQuery("evm_wallet_refresh", async (ctx) => {
    await ctx.answerCallbackQuery();
    await handlers.get("evm")!(ctx);
  });
  bot.callbackQuery("evm_wallet_withdraw", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.chat?.type !== "private") return;
    await ctx.reply(
      `To withdraw on ${config.name}, use /withdraw ADDRESS AMOUNT TOKEN. You will review the destination and amount before confirming.`,
    );
  });
  const registerGameCommand = command;
  for (const [command, gameType] of [
    ["ecf", 0],
    ["egiveaway", 1],
  ] as const)
    registerGameCommand(command, async (ctx) => {
      try {
        if (store.action(String(ctx.update.update_id))) return;
        // EVM games have no challenge support; never open one to everyone instead.
        if (
          gameType === 0 &&
          // Stryker disable next-line OptionalChaining: only a channel post comes here without a message, and it has no sender, so user(ctx) throws in the same try.
          (ctx.message?.external_reply ||
            resolveChallengeTarget(ctx.message, BigInt(user(ctx))) ||
            findChallengeNames(ctx.message) ||
            namedReplyRefusal(ctx.message, BigInt(user(ctx))))
        ) {
          await ctx.reply("Challenges only work with Solana tokens.");
          return;
        }
        if (store.pending().some((action) => action.user === user(ctx))) {
          await ctx.reply(
            `Your ${config.name} wallet still has a transaction awaiting confirmation.`,
          );
          return;
        }
        const type = gameType === 0 ? "coinflip" : "giveaway";
        const settings = defaults?.(ctx.chat!.id, type) ?? {
          ...GAME_DEFAULTS[type],
          timeout: 3600,
          isPrivate: false,
        };
        const args = words(String(ctx.match));
        const input = parseGameCommandInput(args);
        const amountText = input.amount;
        if (input.mode === "direct") args.shift();
        const playersText = args.find((arg) => /^[0-9]+$/.test(arg));
        const visibility = args.find((arg) => arg === "private" || arg === "public");
        const symbol = args.find(
          (arg) => arg !== playersText && arg !== visibility && arg.toUpperCase() !== "USD",
        );
        const metadata = await service.metadata();
        const token = symbol
          ? metadata.tokens.find(
              (token) =>
                token.symbol.toLowerCase() === symbol.toLowerCase() ||
                token.address.toLowerCase() === symbol.toLowerCase(),
            )
          : (metadata.tokens.find((token) => token.address === store.token(String(ctx.chat!.id))) ??
            metadata.tokens[0]);
        // Stryker disable next-line StringLiteral: the catch sends the same usage for every error.
        if (!token) throw new Error("Invalid token");
        if (!amountText) {
          await openSetup(ctx, token, type, settings);
          return;
        }
        if (amountText.includes("$") || args.some((arg) => arg.toUpperCase() === "USD")) {
          await ctx.reply(
            "USD pricing is unavailable for this token on this network. Enter the amount in token units.",
          );
          return;
        }
        const inferred = inferMaxPlayers(
          // args never holds an empty string, so dropping undefined drops exactly the missing parts.
          [command, amountText, symbol, playersText].filter(
            (arg): arg is string => arg !== undefined,
          ),
          1,
          Boolean(symbol),
          settings.maxPlayers,
          gameType === 0 ? 2 : 1,
          100,
        );
        // Stryker disable next-line CallExpression: validateGameDraft refuses a missing player count too, and the catch sends the same usage.
        if (!inferred.ok) throw new Error(inferred.error);
        const players = inferred.value;
        const minPlayers = Math.min(settings.minPlayers, players);
        const isPrivate = visibility ? visibility === "private" : settings.isPrivate;
        const amount = validateGameDraft(
          {
            type,
            tokenMint: token.address,
            amount: amountText,
            minPlayers,
            maxPlayers: players,
            timeoutMinutes: settings.timeout / 60,
            isPrivate,
          },
          {
            decimals: token.decimals,
            minimumAmount: formatTokenAmount(BigInt(token.minimumAmount), token.decimals),
          },
          gameCapabilities("evm"),
        );
        const address = service.account(user(ctx)).address;
        const balance = await service.client.readContract({
          address: token.address,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [address],
        });
        if (balance < amount) {
          await ctx.reply(
            `Insufficient ${token.symbol}. Use /balance in private chat to fund your ${config.name} wallet.`,
          );
          return;
        }
        const message = await ctx.reply("⏳ Creating game…");
        queue(
          ctx,
          "create",
          {
            token: token.address,
            amount: amount.toString(),
            gameType,
            minPlayers,
            maxPlayers: players,
            isPrivate,
            timeout: settings.timeout,
          },
          message.message_id,
        );
      } catch {
        await ctx.reply(
          `Use /${gameType === 0 ? "cf" : "ga"} AMOUNT [TOKEN] [PLAYERS] [private]. Check the token minimum and your wallet balance.`,
        );
      }
    });
  command("einvite", async (ctx) => {
    try {
      const [game, player] = words(String(ctx.match));
      if (!game || !/^0x[0-9a-fA-F]{64}$/.test(game) || !player)
        // Stryker disable next-line StringLiteral: the catch sends the same usage for every error.
        throw new Error("Invalid invitation");
      const invitation = await service.invite(game as Hex, user(ctx), player);
      store.invite(game as Hex, player, json(invitation));
      await ctx.reply(
        "Invitation saved for five minutes. The invited player can use the game's Join button.",
      );
    } catch {
      await ctx.reply(
        "Only the creator can invite a Telegram ID to an open private game. Use /invite GAME_ID TELEGRAM_ID.",
      );
    }
  });
  command("ewithdraw", async (ctx) => {
    // Stryker disable next-line OptionalChaining: commands always come with a chat.
    if (ctx.chat?.type !== "private") return;
    try {
      // Stryker disable next-line StringLiteral: a missing amount or address fails the checks below either way, and the catch sends the same usage.
      const [symbol, amountText = "", recipientText = ""] = words(String(ctx.match));
      const metadata = await service.metadata();
      // Without a token word, symbol is undefined. Each OptionalChaining mutant below then
      // throws in this try, and the catch sends the same usage.
      // Stryker disable next-line OptionalChaining: see above.
      const native = symbol?.toUpperCase() === "ETH";
      const token = metadata.tokens.find(
        // Stryker disable next-line OptionalChaining: see above.
        (token) => token.symbol.toLowerCase() === symbol?.toLowerCase(),
      );
      // Stryker disable next-line OptionalChaining: an unknown token throws here too, in the same try.
      const decimals = native ? 18 : token?.decimals;
      // parseTokenAmount refuses a missing decimals count too. This check narrows the type.
      // Stryker disable next-line CallExpression,StringLiteral: see above.
      if (decimals === undefined) throw new Error("Unknown token");
      // parseTokenAmount also takes ".5" and "1.", which this command refuses.
      // Stryker disable next-line StringLiteral: the catch sends the same usage for every error.
      if (!/^\d+(\.\d+)?$/.test(amountText)) throw new Error("Invalid amount format");
      const recipient = getAddress(recipientText);
      // parseTokenAmount refuses more decimal places than the token has.
      const amount = parseTokenAmount(amountText, decimals);
      // Stryker disable next-line StringLiteral: the catch sends the same usage for every error.
      if (amount <= 0n) throw new Error("Invalid amount");
      // The store refuses a new action while the wallet is busy. Refuse before the proposal
      // is sent, so the user does not get a proposal without buttons.
      if (store.pending().some((action) => action.user === user(ctx))) {
        await ctx.reply(
          `Your ${config.name} wallet still has a transaction awaiting confirmation.`,
        );
        return;
      }
      const reply = await ctx.reply(
        `Withdraw ${amountText} ${native ? "ETH" : token!.symbol} on ${config.name} to ${recipient}? Network fees are paid from this wallet's ETH balance.`,
      );
      const id = queue(
        ctx,
        "withdraw",
        { token: token?.address, native, amount: amount.toString(), recipient },
        reply.message_id,
        "proposal",
      );
      await ctx.api.editMessageReplyMarkup(ctx.chat.id, reply.message_id, {
        reply_markup: new InlineKeyboard()
          .text("Confirm withdrawal", `evm:w:${id}`)
          .text("Cancel", `evm:x:${id}`),
      });
    } catch {
      await ctx.reply("Use /withdraw ADDRESS AMOUNT TOKEN in private chat.");
    }
  });
  bot.callbackQuery(/^evm:([a-z]):(.+)$/, async (ctx) => {
    try {
      // Both groups always take part in a match. The defaults only narrow the types.
      // Stryker disable next-line StringLiteral: see above.
      const [, operation = "", value = ""] = ctx.match;
      if (operation === "w" || operation === "x") {
        const action = store.action(value);
        if (
          !action ||
          action.user !== user(ctx) ||
          // Stryker disable next-line OptionalChaining: without a chat, ctx.chat.id throws in the same try, and the catch sends the same alert.
          action.chat !== ctx.chat?.id ||
          action.phase !== "proposal"
        )
          // Stryker disable next-line StringLiteral: the catch sends the same alert for every error.
          throw new Error("Unavailable withdrawal");
        const body = JSON.parse(action.body) as ActionBody;
        if (operation === "x" || Date.now() - (body.createdAt ?? 0) > 300_000)
          action.phase = "failed";
        else {
          if (store.pending().some((row) => row.user === action.user))
            // Stryker disable next-line StringLiteral: the catch sends the same alert for every error.
            throw new Error("Wallet busy");
          action.phase = "new";
        }
        store.update(action);
        await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() });
      } else {
        const game = callbackGame(value);
        if (!["j", "r", "c"].includes(operation))
          // Stryker disable next-line StringLiteral: the catch sends the same alert for every error.
          throw new Error("Invalid action");
        const account = service.account(user(ctx)).address;
        const data = await service.game(game);
        const limits = await service.client.readContract({
          address: config.address,
          abi: timbaAbi,
          functionName: "config",
        });
        const actions = evmGameActions(
          data,
          account,
          (await service.client.getBlock()).timestamp,
          BigInt(limits[1]),
        );
        const actionName = operation === "j" ? "join" : operation === "r" ? "refund" : "close";
        const cleanup =
          operation === "c" &&
          actions.creator &&
          data.gameType === 0 &&
          data.participants[0] &&
          evmGameActions(
            data,
            data.participants[0],
            (await service.client.getBlock()).timestamp,
            BigInt(limits[1]),
          ).refund;
        // Stryker disable next-line StringLiteral: the catch sends the same alert for every error.
        if (!actions[actionName] && !cleanup) throw new Error("Action unavailable");
        const invitation = store.invitation(game, user(ctx));
        if (operation === "j" && data.isPrivate && !invitation)
          // Stryker disable next-line StringLiteral: the catch sends the same alert for every error.
          throw new Error("Invitation required");
        queue(
          ctx,
          actionName,
          {
            game,
            invitation: invitation
              ? (JSON.parse(invitation.body) as ActionBody["invitation"])
              : undefined,
          },
          ctx.callbackQuery.message!.message_id,
        );
      }
      await ctx.answerCallbackQuery();
    } catch {
      await ctx.answerCallbackQuery({
        text: "Action unavailable. Check your wallet, invitation or pending transaction.",
        show_alert: true,
      });
    }
  });
  async function refresh() {
    if (busy || stopped) return;
    busy = true;
    try {
      for (const action of store.pending()) {
        try {
          await service.step(action);
        } catch {
          const body = JSON.parse(action.body) as ActionBody;
          if (!action.raw && Date.now() - (body.createdAt ?? 0) > 120_000) {
            action.phase = "failed";
            store.update(action);
          }
        }
      }
      for (const action of store.unnotified()) {
        try {
          if (action.kind === "create" && action.phase === "failed")
            await bot.api.editMessageText(
              action.chat,
              action.message,
              `Game creation failed. Check your ${config.name} wallet balance.`,
            );
          if (action.kind === "withdraw")
            await bot.api.editMessageText(
              action.chat,
              action.message,
              action.phase === "done"
                ? `Withdrawal confirmed on ${config.name}. Transaction: ${action.hash}`
                : "Withdrawal failed. Check your token and ETH balances.",
            );
          if (action.phase === "failed" && !["create", "withdraw"].includes(action.kind))
            await bot.api.sendMessage(
              Number(action.user),
              `Your ${config.name} ${action.kind} could not complete. Use /balance to check your wallet and try the game button again.`,
            );
          store.notified(action.id);
        } catch (error) {
          if (error instanceof GrammyError && [400, 403].includes(error.error_code))
            store.notified(action.id);
        }
      }
      const metadata = await service.metadata();
      for (const row of store.messages()) {
        try {
          const game = await service.game(row.game);
          const token = metadata.tokens.find(
            (token) => token.address.toLowerCase() === game.token.toLowerCase(),
          );
          if (!token) continue;
          const state =
            game.status === 2
              ? "Completed"
              : game.status === 3
                ? "Closed"
                : buildGameStatus(game.participants.length, game.minPlayers, game.maxPlayers);
          let result = "";
          if (game.status === 2) {
            const indexed = (await service.oracle(`/evm/games/${row.game}`)) as {
              events: { event: { kind: string; winner?: string; prize?: string } }[];
            };
            const completed = indexed.events.find((item) => item.event.kind === "completed")?.event;
            if (completed?.winner && completed.prize)
              result = `\nWinner: ${completed.winner}\nPrize: ${formatUnits(BigInt(completed.prize), token.decimals)} ${token.symbol}`;
          }
          const text = `${buildGameHeader(game.gameType === 0 ? "🪙 Coinflip" : "🎁 Giveaway", formatUnits(game.gameType === 0 ? game.ticketAmount : game.totalAmount, token.decimals), token.symbol, game.creator, game.participants.length, game.maxPlayers)}\nNetwork: ${escapeHtml(config.name)}\n${buildPrizeLine(true, formatUnits(game.totalAmount, token.decimals), token.symbol)}\n${game.participants
            .slice(0, 10)
            .map((player) => escapeHtml(player))
            .join("\n")}\nStatus: ${state}${escapeHtml(result)}\nGame: ${row.game}`;

          if (text === row.body) {
            store.deferMessage(
              row,
              game.status === 1 || (game.status === 2 && !result) ? 2000 : 3600_000,
            );
            continue;
          }
          const keyboard = new InlineKeyboard().url(
            "View game",
            `${config.webUrl.replace(/\/$/, "")}/en${gamePath({ chain: "evm", chainId: BigInt(config.chainId), deployment: config.address, gameId: row.game })}`,
          );
          if (game.status === 1)
            keyboard
              .row()
              .text("Join", gameCallback("j", row.game))
              .text("Refund", gameCallback("r", row.game))
              .text("Close", gameCallback("c", row.game));
          await bot.api.editMessageText(row.chat, row.message, text, {
            reply_markup: keyboard,
            parse_mode: "HTML",
          });
          store.message({ ...row, body: text });
        } catch {
          store.deferMessage(row, 30_000);
        }
      }
    } catch {
      if (Date.now() - lastWarning > 60_000) {
        lastWarning = Date.now();
        console.warn("EVM bot refresh unavailable; durable actions retained");
      }
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(() => {
    void refresh();
  }, 2000);
  timer.unref();
  return {
    service,
    refresh,
    network: (chatId: number) => ({
      chain: store.network(String(chatId)),
      name: config.name,
      token: store.token(String(chatId)),
    }),
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
