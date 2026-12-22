/**
 * Records what the TypeScript stores do. The Rust stores must give the same answers and leave
 * the same rows, see `src/store/testing.rs`.
 *
 * Run from the repository root:
 *   bun crates/timba-bot/fixtures/stores/generate.ts            writes the fixtures
 *   bun crates/timba-bot/fixtures/stores/generate.ts <dir> <n>  writes n other random traces to dir
 *   bun crates/timba-bot/fixtures/stores/generate.ts play <traces.json> <dir> <turn>
 *     runs one turn of every trace on the files in dir, for `cross-version.sh`
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvmBotStore } from "../../../../src/evm/store";
import { DepositStore } from "../../../../src/services/lightning/store";
import { ChatDatabase } from "../../../../src/utils/chat-database";
import { FaucetDatabase } from "../../../../src/utils/faucet-database";
import { GameDatabase } from "../../../../src/utils/game-database";
import { HoldMarksDatabase } from "../../../../src/utils/hold-marks-database";
import { TokenDatabase } from "../../../../src/utils/token-database";
import { TransactionHistory } from "../../../../src/utils/transaction-history";

console.log = () => {};
console.error = () => {};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };
/** Time, method, arguments, answer. */
type Step = [number, string, Json[], Json];
type Random = {
  int: (limit: number) => number;
  pick: <T>(options: readonly T[]) => T;
  chance: (share: number) => boolean;
};
type Store = {
  file: string;
  open: () => object;
  /** Returns the next call, or `null` when this method cannot run now. */
  calls: Record<string, (random: Random, state: State) => Json[] | null>;
  /** Methods that the others depend on. */
  often: string[];
  /** Set when another entry has the traces of old files for the same store. */
  onlyTraces?: true;
  /** Reduces an answer to what the Rust test compares. */
  answer?: (method: string, result: unknown) => unknown;
};
/** What earlier calls created. */
type State = { now: number; names: string[]; ids: number; claims: Json[][]; steps: Step[] };

const here = import.meta.dir;
const START = 1_760_000_000_000;
/** The store opens its file again after so many steps, as after a restart of the bot. */
const TURN = 25;
let clock = START;
Date.now = () => clock;

const randomFrom = (seed: number): Random => {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (limit: number) => Math.floor(next() * limit);
  return {
    int,
    pick: (options) => options[int(options.length)]!,
    chance: (share) => next() < share,
  };
};

const plain = (value: unknown): Json => {
  if (value instanceof Map) return Object.fromEntries(value) as Json;
  return JSON.parse(JSON.stringify(value ?? null)) as Json;
};

// Games

const USERS = ["7", "8", "9", "10"];
const CHATS = [-100, -200, 7];
const TOKENS = [null, "", "MintA", "MintB"];
const TEXTS = [null, "", "plain", "ñandú 🎲", "x".repeat(600)];
const STATES = ["prepared", "submitted", "unknown", "confirmed", "delivered", "failed"];
const LEASES = ["lease-a", "lease-a", "lease-a", "lease-b"];
const games = ["gameA", "gameB", "gameC", "gameD"];
const wallet = (user: string) => `wallet-${user}`;
const creation = (random: Random, state: State) =>
  state.names.length === 0 || random.chance(0.03) ? "missing" : random.pick(state.names.slice(-2));
/** The arguments of the last call of a method, so that a question about them has an answer. */
const lastCall = (state: State, method: string) =>
  state.steps.findLast((step) => step[1] === method)?.[2] ?? [];
/** The signature a creation has now, or an old one. */
const signature = (random: Random, name: string) =>
  random.chance(0.85) ? `sig-${name}` : random.pick([`sig2-${name}`, "sig-other"]);
const some = <T>(random: Random, options: readonly T[]) =>
  options.filter(() => random.chance(0.5)) as T[];

const gameStore: Store = {
  file: "games.sqlite",
  often: [
    "saveGame",
    "saveGameParticipant",
    "saveGameParticipantAddresses",
    "getGameParticipantAddresses",
    "saveMembershipCacheBatch",
    "getCachedMemberships",
    "reserveGameMessageDelivery",
  ],
  open: () => new (GameDatabase as unknown as new () => object)(),
  answer: (method, result) =>
    Array.isArray(result) && /^get(All|Active|Recent|Pending|Games)/.test(method)
      ? result.map((row: { game_address?: string }) => row.game_address ?? row)
      : result,
  calls: {
    saveGame: (random, { now }) => [
      random.pick(games),
      random.pick([...USERS, "", "unknown"]),
      random.pick([0, 1, 1_500_000, 2 ** 53 + 2, 2 ** 62, 2 ** 63, 2 ** 64]),
      random.pick(["coinflip", "coinflip", "giveaway"]),
      random.pick(TOKENS),
      random.pick([null, "", "AAA"]),
      random.pick([null, 0, 2, 50]),
      random.pick([null, 0, 2]),
      random.pick([null, 0, ...CHATS]),
      random.pick([null, 0, 600]),
      random.pick([null, 0, now + 600_000]),
      random.pick([null, now - 5_000, now - 86_400_000]),
    ],
    getGame: (random) => [random.pick([...games, "missing"])],
    gameExists: (random) => [random.pick([...games, "missing"])],
    getAllGames: () => [],
    getActiveGames: (random) => [random.pick(USERS)],
    getActiveGamesByChat: (random) => [random.pick(CHATS)],
    getAllActivePublicGames: () => [],
    countActiveGamesByCreator: (random) => [random.pick(USERS)],
    countRecentGamesByCreator: (random, state) => [
      lastCall(state, "saveGame")[1] ?? random.pick(USERS),
      state.now - 3_600_000,
    ],
    // Without a wallet the TypeScript bot omits joined games. A player without one has none.
    getRecentGames: (random, { names }) =>
      names.length > 0 ? [random.pick(names), random.pick([1, 10])] : null,
    getGamesExpiringBefore: (random, { now }) => [
      now + random.pick([0, 600_000]),
      random.pick([1, 2, 25]),
      some(random, games),
    ],
    completeGame: (random, { now }) => [
      random.pick(games),
      random.pick(["cancelled", "Cancelled", ...USERS.map(wallet)]),
      now,
      ...random.pick([[], [3_000_000], [2 ** 63]]),
    ],
    recordGameCompletionFinance: (random) => [
      random.pick(games),
      {
        ...random.pick([{}, { feeAmountRaw: "1500" }]),
        ...random.pick([{}, { signature: "done" }]),
        ...random.pick([{}, { networkFeeLamports: 5000 }]),
      },
    ],
    setGameChainTiming: (random, { now }) => [random.pick(games), now - 1000, now + 60_000],
    setGameOriginChat: (random) => [random.pick(games), random.pick(CHATS)],
    updateGameLastSlotWithTimestamp: (random, { now }) => [
      random.pick(games),
      random.pick(["100", "101"]),
      random.pick([now, now - 1000, START]),
    ],
    getGameLastSlotWithTimestamp: (random, state) => [
      lastCall(state, "updateGameLastSlotWithTimestamp")[0] ?? random.pick([...games, "missing"]),
    ],
    getCreatorTelegramId: (random) => [random.pick([...games, "missing"])],
    getCreatorInfo: (random) => [random.pick([...games, "missing"])],
    getGameParticipantAddresses: (random, state) => [
      lastCall(state, "saveGameParticipantAddresses")[0] ?? random.pick([...games, "missing"]),
    ],
    saveGameParticipantAddresses: (random) => [
      random.pick(games),
      random.pick([[], ["a", "b", "a", " ", "c"], USERS.map(wallet)]),
    ],
    recordGameParticipantJoined: (random) => [
      random.pick(games),
      wallet(random.pick(USERS)),
      random.int(5),
      random.int(5),
    ],
    recordGameParticipantUnjoined: (random) => [
      random.pick(games),
      wallet(random.pick(USERS)),
      random.int(5),
      random.int(5),
      random.pick([null, "", wallet(random.pick(USERS))]),
    ],
    saveGameChallenge: (random, { now }) => [
      random.pick(games),
      random.pick([
        [],
        [{ telegramId: "7", displayName: "Ana" }],
        [
          { telegramId: "8", displayName: "Beto" },
          { telegramId: "7", displayName: "Ana" },
          { telegramId: "9", displayName: "Caro" },
        ],
      ]),
      now,
    ],
    getGameChallenge: (random) => [random.pick(games)],
    saveGameMessage: (random) => [random.pick(games), random.int(90) + 1, random.pick(CHATS)],
    getGameMessages: (random) => [random.pick(games)],
    reserveGameMessageDelivery: (random, state) => {
      const [game, chat] = lastCall(state, "reserveGameMessageDelivery");
      return game && random.chance(0.5)
        ? [game, chat!, state.now]
        : [random.pick(games), random.pick(CHATS), state.now];
    },
    completeGameMessageDelivery: (random, { now }) => [
      random.pick(games),
      random.pick(CHATS),
      random.int(90) + 1,
      now,
    ],
    releaseGameMessageDelivery: (random) => [random.pick(games), random.pick(CHATS)],
    migrateChatId: (random) => [random.pick(CHATS), random.pick([-100, -200])],

    saveGameParticipant: (random, { now }) => {
      const user = random.pick(USERS);
      const confirmed = random.chance(0.7);
      return [
        random.pick(games),
        user,
        wallet(user),
        {
          status: confirmed ? "confirmed" : "pending",
          joinSignature: random.pick([null, "join"]),
          lastVerifiedAt: confirmed ? now : null,
        },
      ];
    },
    getGameParticipants: (random) => [random.pick(games)],
    getGameParticipantsPreview: (random) => [random.pick(games), random.int(3)],
    getGameParticipantsCount: (random) => [random.pick(games)],
    isGameParticipant: (random) => [random.pick(games), random.pick(USERS)],
    getPendingParticipants: (random) => [random.pick(games)],
    removeGameParticipant: (random) => [random.pick(games), random.pick(USERS)],
    savePlayerMapping: (random, state) => {
      const user = random.pick(USERS);
      const key = random.pick([` ${wallet(user)} `, wallet(user), ""]);
      if (key) state.names.push(user);
      return [key, user, random.pick(["Ana", " Beto "])];
    },
    getAllPlayerMappings: () => [],
    getPlayerTelegramId: (random) => [random.pick([" ", "nobody", ...USERS.map(wallet)])],
    getPlayerPublicKey: (random) => [random.pick(USERS)],
    getPlayerDisplayName: (random) => [random.pick(USERS)],
    saveUsernameMapping: (random) => [
      random.pick(["", "ana", " Beto "]),
      random.pick([...USERS, "7x", ""]),
      random.pick([null, " ", "Ana"]),
    ],
    findTelegramIdByUsername: (random) => [random.pick(["", "@", "@ANA", "beto", " @beto "])],
    deleteUsernameMapping: (random) => [random.pick(["ana", "beto"]), random.pick(USERS)],
    deleteUsernameMappingsForTelegramId: (random) => [random.pick(USERS)],
    saveMembershipCacheBatch: (random) => [
      random.pick(CHATS),
      some(random, USERS).map((telegramId) => ({ telegramId, isMember: random.chance(0.5) })),
    ],
    getCachedMemberships: (random, state) => [
      lastCall(state, "saveMembershipCacheBatch")[0] ?? random.pick(CHATS),
      some(random, USERS),
      random.pick([1000, 1_800_000]),
    ],
    reserveWrappedAnnouncement: (random) => [random.pick(CHATS)],
    recordWrappedTip: (random) => [
      random.pick([" ", `tip${random.int(5)}`]),
      random.pick(USERS),
      random.pick(USERS),
    ],
    getWrappedPlayerContext: (random, { now }) => [random.pick(USERS), now - 1_000_000, now],
  },
};

/** Recovery of a failed creation never ends in the Rust bot, because its chat has to hear about it. */
const withEndlessFailures = (games: GameDatabase): GameDatabase => {
  const schedule = games.scheduleGameCreationRecovery.bind(games);
  games.scheduleGameCreationRecovery = (name, ...rest) => {
    const before = games.getPendingGameCreation(name);
    schedule(name, ...rest);
    if (before?.state !== "failed" || before.recovery_paused_at) return;
    const file = new Database(join(process.env["BOT_DB_DIR"]!, "games.sqlite"));
    file.run("UPDATE pending_game_creations SET recovery_paused_at = NULL WHERE game_address = ?", [
      name,
    ]);
    file.close();
  };
  return games;
};
const creationStore: Store = {
  ...gameStore,
  open: () => withEndlessFailures(gameStore.open() as GameDatabase),
  onlyTraces: true,
  often: [
    "savePendingGameCreation",
    "claimPendingGameCreationSubmission",
    "claimPendingGameCreationSubmission",
    "finishPendingGameCreationSubmission",
    "setPendingGameCreationStateIfCurrent",
    "replaceExpiredGameCreation",
  ],
  calls: {
    savePendingGameCreation: (random, state) => {
      const name = `new${(state.ids += 1)}`;
      state.names.push(name);
      return [
        {
          gameAddress: name,
          creatorTelegramId: random.pick(USERS),
          creatorDisplayName: random.pick([null, "Ana"]),
          amount: random.pick([1, 2 ** 63]),
          gameType: "coinflip",
          tokenMint: "MintA",
          tokenTicker: "AAA",
          maxPlayers: 2,
          minPlayers: 2,
          chatId: random.pick(CHATS),
          timeoutSeconds: 600,
          expiresAt: state.now + random.pick([60_000, 3_600_000, 36_000_000]),
          transactionSignature: `sig-${name}`,
          state: "prepared",
          isPrivate: random.chance(0.5),
          transactionBlockhash: "hash",
          lastValidBlockHeight: 123,
          signedTransactionBase64: "AAEC",
          replyToMessageId: random.pick([null, 1, 2, 3]),
          now: state.now,
        },
      ];
    },
    hasGameCreationRequest: (random, state) => {
      const [saved] = lastCall(state, "savePendingGameCreation") as [Record<string, Json>?];
      return saved && random.chance(0.7)
        ? [saved["creatorTelegramId"]!, saved["chatId"]!, saved["replyToMessageId"] ?? 1]
        : [random.pick(USERS), random.pick(CHATS), random.int(3) + 1];
    },
    getPendingGameCreation: (random, state) => [creation(random, state)],
    getPendingGameCreations: (random, { now }) => [now, random.pick([1, 25])],
    getPendingGameCreationAuditRecords: () => [],
    claimPendingGameCreationSubmission: (random, state) => {
      const name = creation(random, state);
      const claim = [name, random.pick(LEASES), state.now + 120_000, state.now];
      return random.chance(0.5) ? claim : [...claim, signature(random, name)];
    },
    finishPendingGameCreationSubmission: (random, state) => [
      creation(random, state),
      random.pick(LEASES),
      random.pick(["submitted", "unknown", "failed"]),
      { error: random.pick(TEXTS), now: state.now },
    ],
    failPreparedGameCreationIfCurrent: (random, state) => [
      creation(random, state),
      random.pick(["expired", "x".repeat(600)]),
      state.now,
    ],
    setPendingGameCreationStateIfCurrent: (random, state) => {
      const name = creation(random, state);
      return [
        name,
        some(random, STATES),
        random.pick(STATES),
        {
          error: random.pick(TEXTS),
          now: state.now,
          clearSubmissionLease: random.chance(0.5),
          ...random.pick([{}, { submissionLeaseId: random.pick(LEASES) }]),
          ...random.pick([{}, { expectedSignature: signature(random, name) }]),
        },
      ];
    },
    clearPendingGameCreationIfState: (random, state) => [
      creation(random, state),
      some(random, STATES),
    ],
    clearPendingGameCreation: (random, state) =>
      random.chance(0.2) ? [creation(random, state)] : null,
    resolvePendingGameCreation: (random, state) => [
      creation(random, state),
      random.pick(["prepared", "submitted", "unknown", "confirmed"]),
      random.pick(["  ", "seen on chain", "🎲".repeat(300)]),
      random.pick(["", " admin ", "y".repeat(300)]),
      state.now,
    ],
    scheduleGameCreationRecovery: (random, state) => {
      const name = creation(random, state);
      return [
        name,
        signature(random, name),
        random.pick(["timeout", "x".repeat(600)]),
        state.now + random.pick([5_000, 60_000]),
        random.pick([null, state.now + 30_000]),
        state.now,
      ];
    },
    resumeGameCreationRecovery: (_random, { now }) => [now],
    saveCreationRecoveryCheckpoint: (random, state) => {
      const name = creation(random, state);
      return [name, signature(random, name), '{"slot":5}'];
    },
    replaceExpiredGameCreation: (random, state) => {
      const name = creation(random, state);
      const replacement = {
        signature: random.pick([`sig-${name}`, `sig2-${name}`]),
        blockhash: "hash2",
        lastValidBlockHeight: 456,
        wire: "AwQF",
      };
      return [name, signature(random, name), replacement, state.now];
    },
    setPendingCreationMessage: (random, state) => [
      creation(random, state),
      random.pick([null, 55]),
    ],
    setPendingGameCreationChainTiming: (random, state) => [
      creation(random, state),
      state.now - 1000,
      state.now + 600_000,
      state.now,
    ],
    migrateChatId: (random) => [random.pick(CHATS), random.pick([-100, -200])],
  },
};

/** Calls that need every amount below 2^53, because the TypeScript sums are not exact above. */
const statsStore: Store = {
  ...gameStore,
  onlyTraces: true,
  often: ["saveGame", "completeGame", "saveGameParticipant"],
  calls: {
    ...Object.fromEntries(
      ["completeGame", "saveGameParticipant", "savePlayerMapping"].map((name) => [
        name,
        gameStore.calls[name]!,
      ]),
    ),
    saveGame: (random, state) => {
      const game = gameStore.calls["saveGame"]!(random, state)!;
      return [game[0]!, game[1]!, random.pick([0, 7, 1_500_000]), ...game.slice(3)];
    },
    completeGame: (random, { now }) => [
      random.pick(games),
      random.pick(["cancelled", ...USERS.map(wallet), ...USERS.map(wallet)]),
      now,
      ...random.pick([[], [3_000_000]]),
    ],
    getPlayerGlobalStats: (random) => [random.pick(USERS)],
    getLeaderboardStats: (random) => [random.pick(CHATS)],
    getGlobalLeaderboardStats: () => [],
  },
};

// Faucets. The TypeScript methods take a Telegram ID as a bigint, which JSON does not have.

const CLAIMANTS = [7, 8, 9, 10];
const faucet = (random: Random, state: State) =>
  Math.max(1, state.ids - random.pick([0, 0, 0, 1, 1, 2]));
/** A faucet and a user, mostly of a claim that started before. */
const claim = (random: Random, state: State): Json[] =>
  state.claims.length > 0 && random.chance(0.8)
    ? random.pick(state.claims.slice(-3))
    : [faucet(random, state), random.pick(CLAIMANTS)];

const faucetStore: Store = {
  file: "faucets.sqlite",
  often: ["reserveClaim", "reserveClaim", "recordClaimSignature", "completeClaim"],
  open: () => {
    const database = new (FaucetDatabase as unknown as new () => FaucetDatabase)();
    return {
      ...Object.fromEntries(
        ["getClaim", "reserveClaim", "recordClaimSignature", "completeClaim", "failClaim"]
          .concat(["markNotificationSent", "recordNotificationFailure", "cancelFaucet"])
          .map((name) => [
            name,
            (id: number, user: number, ...rest: unknown[]) =>
              (database as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(
                id,
                BigInt(user),
                ...rest,
              ),
          ]),
      ),
      ...Object.fromEntries(
        ["setMessageId", "getFaucet", "getProgress", "expireDue", "getSubmittedClaims"]
          .concat(["getPendingNotifications", "markFaucetEmpty", "migrateChatId"])
          .map((name) => [
            name,
            (...args: unknown[]) =>
              (database as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(
                ...args,
              ),
          ]),
      ),
      createFaucet: (input: { creatorId: number }) =>
        database.createFaucet({ ...input, creatorId: BigInt(input.creatorId) } as never),
      getReservedAmount: (creator: number, mint: string, isSol: boolean, now: number) =>
        database.getReservedAmount(BigInt(creator), mint, isSol, now),
      releaseStaleProcessing: (cutoff: number, now: number, keep: string[]) =>
        database.releaseStaleProcessing(cutoff, now, new Set(keep)),
    };
  },
  calls: {
    createFaucet: (random, state) => {
      state.ids += 1;
      return [
        {
          creatorId: random.pick(CLAIMANTS),
          chatId: random.pick(CHATS),
          creatorDisplayName: "Ana",
          tokenMint: random.pick(["MintA", "MintB"]),
          tokenTicker: "AAA",
          decimals: 6,
          isSol: random.chance(0.3),
          amountPerClaim: random.pick([1, 250_000, 2 ** 53 - 1]),
          maxClaims: random.pick([1, 2, 2, 4]),
          displayAmount: "0.25 AAA",
          createdAt: state.now,
          expiresAt: state.now + random.pick([600_000, 86_400_000, 86_400_000]),
        },
      ];
    },
    setMessageId: (random, state) => [faucet(random, state), random.int(90) + 1],
    getFaucet: (random, state) => [random.pick([faucet(random, state), 999])],
    getClaim: claim,
    getProgress: (random, state) => [random.pick([faucet(random, state), 999])],
    getReservedAmount: (random, state) => {
      const [saved] = lastCall(state, "createFaucet") as [Record<string, Json>?];
      return saved
        ? [saved["creatorId"]!, saved["tokenMint"]!, saved["isSol"]!, state.now]
        : [random.pick(CLAIMANTS), "MintA", false, state.now];
    },
    expireDue: (_random, { now }) => [now],
    reserveClaim: (random, state) => {
      const key = random.chance(0.3)
        ? claim(random, state)
        : [random.chance(0.05) ? 999 : faucet(random, state), random.pick(CLAIMANTS)];
      state.claims.push(key);
      return [...key, state.now, ...random.pick([[], ["Beto"], ["Ana"]])];
    },
    recordClaimSignature: (random, state) => [
      ...claim(random, state),
      `sig${state.steps.length}`,
      state.now,
    ],
    getSubmittedClaims: () => [],
    releaseStaleProcessing: (random, { now }) => [
      now - 300_000,
      now,
      some(random, [1, 2, 3, 4]).map((id) => `${id}:${random.pick(CLAIMANTS)}`),
    ],
    completeClaim: (random, state) => [
      ...claim(random, state),
      `paid${state.steps.length}`,
      state.now,
    ],
    getPendingNotifications: (_random, { now }) => [now],
    markNotificationSent: (random, state) => claim(random, state),
    recordNotificationFailure: (random, state) => [
      ...claim(random, state),
      random.pick(["blocked", "🎲".repeat(300)]),
      random.pick([null, state.now + 60_000]),
    ],
    failClaim: (random, state) => [
      ...claim(random, state),
      random.pick(["refused", "x".repeat(600)]),
      state.now,
    ],
    markFaucetEmpty: (random, state) => (random.chance(0.3) ? [faucet(random, state)] : null),
    migrateChatId: (random) => [random.pick(CHATS), random.pick([-100, -200])],
    cancelFaucet: (random, state) => {
      const [saved] = lastCall(state, "createFaucet") as [Record<string, Json>?];
      return saved && random.chance(0.6)
        ? [state.ids, saved["creatorId"]!]
        : [random.chance(0.1) ? 999 : faucet(random, state), random.pick(CLAIMANTS)];
    },
  },
};

// Chat settings

const chatStore: Store = {
  file: "chat-settings.sqlite",
  often: [],
  open: () => new (ChatDatabase as unknown as new () => object)(),
  calls: {
    setChatDefaultToken: (random) => [
      random.pick(CHATS),
      random.pick(["MintA", "MintB"]),
      "AAA",
      random.pick(USERS),
    ],
    getChatDefaultToken: (random) => [random.pick(CHATS)],
    removeChatDefaultToken: (random) => [random.pick(CHATS)],
    upsertChatGameSettings: (random) => {
      const patch: Record<string, Json> = {};
      const set = (name: string, options: Json[]) => {
        if (random.chance(0.3)) patch[name] = random.pick([null, ...options]);
      };
      set("coinflip_max_players", [2, 10]);
      set("giveaway_max_players", [3, 100]);
      set("timeout_seconds", [60, 600]);
      set("coinflip_default_privacy", ["public", "private"]);
      set("giveaway_default_privacy", ["public", "private"]);
      set("coinflip_video_id", ["file1"]);
      set("giveaway_video_id", ["file2"]);
      set("coinflip_media_type", ["photo", "video", "animation"]);
      set("giveaway_media_type", ["photo", "video", "animation"]);
      set("join_notifications_external", [true, false]);
      set("join_notifications_per_minute", [0, 5]);
      set("global_public_game_feed", [true, false]);
      set("set_by_telegram_id", USERS);
      return [random.pick(CHATS), patch];
    },
    getChatGameSettings: (random) => [random.pick(CHATS)],
    getGlobalPublicGameFeedChatIds: () => [],
    upsertChatBuyAlerts: (random) => {
      const patch: Record<string, Json> = {};
      const set = (name: string, options: Json[]) => {
        if (random.chance(0.4)) patch[name] = random.pick(options);
      };
      set("enabled", [true, false]);
      set("token_mint", [null, "MintA"]);
      set("token_ticker", [null, "AAA"]);
      set("min_sol_lamports", [null, 0, 100_000_000]);
      set("media_file_id", [null, "file3"]);
      set("media_type", [null, "photo", "video", "animation"]);
      set("set_by_telegram_id", [null, ...USERS]);
      return [random.pick(CHATS), patch];
    },
    getChatBuyAlerts: (random) => [random.pick(CHATS)],
    getEnabledChatBuyAlerts: () => [],
    migrateChatId: (random) => [random.pick(CHATS), random.pick([-100, -200])],
  },
};

// Tokens

const TICKERS = ["AAA", "aaa", "BBB", "Ñandú", "ñandú"];

const tokenStore: Store = {
  file: "tokens.sqlite",
  often: ["addKnownToken"],
  open: () => new (TokenDatabase as unknown as new () => object)(),
  calls: {
    addKnownToken: (random) => [
      random.pick(["MintA", "MintB", "MintC"]),
      random.pick(TICKERS),
      random.pick([0, 6, 9]),
    ],
    setTokenProgramId: (random) => [
      random.pick(["MintA", "MintB", "MintD"]),
      random.pick([null, "Program"]),
    ],
    getKnownTokenByTicker: (random) => [random.pick(TICKERS)],
    getKnownTokenByMint: (random) => [random.pick(["MintA", "MintB", "MintD"])],
    getAllKnownTokens: () => [],
    removeKnownToken: (random) => [random.pick(["MintA", "MintB", "MintD"])],
    getTokenCount: () => [],
  },
};

// Hold marks

const mark = (random: Random): Json[] => [
  wallet(random.pick(USERS)),
  random.pick(["MintA", "MintB"]),
];

const holdMarkStore: Store = {
  file: "hold-marks.sqlite",
  often: ["setPrice"],
  open: () => new (HoldMarksDatabase as unknown as new () => object)(),
  calls: {
    getPrice: mark,
    setPrice: (random) => [...mark(random), random.pick([-1, 0, 3, 0.1, 1.234e-9, 1.5e300])],
    listMints: (random) => [wallet(random.pick(USERS))],
    deleteMark: mark,
  },
};

// Swaps and income

const RAW = ["0", "5000", "18446744073709551615"];
const SOURCES = ["games", "swaps", "fees"];
const period = (random: Random, { now }: State): Json[] => [
  random.pick([0, now - 1_000_000]),
  random.pick([now, now + 1]),
];

const historyStore: Store = {
  file: "transaction-history.sqlite",
  often: ["recordSwap", "ensureFinanceBackfillSource"],
  open: () => new (TransactionHistory as unknown as new () => object)(),
  answer: (method, result) =>
    method === "getReferralFees"
      ? (result as Array<{ sponsorCostEstimated: number | null }>).map((row) => ({
          ...row,
          sponsorCostEstimated: row.sponsorCostEstimated === 1,
        }))
      : result,
  calls: {
    recordSwap: (random, { now }) => [
      {
        signature: `sig${random.int(30)}`,
        wallet: wallet(random.pick(USERS)),
        input_mint: random.pick(["MintA", "MintB", "MintC"]),
        output_mint: random.pick(["MintA", "MintB", "MintD"]),
        input_ticker: "AAA",
        output_ticker: "BBB",
        amount_in: random.pick(RAW),
        referral_applied: random.chance(0.6),
        timestamp: now,
        network: random.pick(["mainnet", "devnet"]),
        ...random.pick([{}, { amount_out: random.pick(RAW) }]),
        ...random.pick([{}, { fee_mint: "MintA", fee_amount: random.pick(RAW), fee_bps: 50 }]),
        ...random.pick([
          {},
          { sponsor_cost_estimated: false },
          {
            sponsor_cost_lamports: random.pick(RAW),
            sponsor_reimbursement_lamports: random.pick(RAW),
            sponsor_cost_estimated: random.chance(0.5),
          },
        ]),
      },
    ],
    getSwapsByWallet: (random) => [wallet(random.pick(USERS))],
    getReferralFees: period,
    recordFinanceEvent: (random, { now }) => [
      {
        eventId: `event${random.int(30)}`,
        source: random.pick(["program", "jupiter", "sweeper"]),
        category: random.pick(["game_fee", "swap_fee"]),
        kind: random.pick(["earned", "claimed"]),
        signature: "sig",
        mint: "MintA",
        amountRaw: random.pick(RAW),
        timestamp: now,
        ...random.pick([{}, { account: "acc", networkFeeLamports: "5000", slot: 12 }]),
      },
    ],
    getFinanceEvents: period,
    ensureFinanceBackfillSource: (random, { now }) => [
      {
        sourceKey: random.pick(SOURCES),
        sourceType: random.pick(["discovery", "program", "jupiter"]),
        address: "acc",
        startTimeMs: now - 1000,
      },
    ],
    getNextFinanceBackfillSource: () => [],
    advanceFinanceBackfillSource: (random) => [
      random.pick(SOURCES),
      random.pick([null, "sig"]),
      random.chance(0.3),
      random.int(3),
    ],
    recordFinanceBackfillError: (random) => [
      random.pick(SOURCES),
      random.pick(["down", "🎲".repeat(300)]),
    ],
    getFinanceBackfillProgress: () => [],
    getSwapTokenStats: () => [],
  },
};

// Lightning

const deposit = (random: Random, state: State) => `deposit${random.int(state.ids + 1)}`;
const order = (random: Random): { [key: string]: Json | undefined } => ({
  id: "ABC123",
  ...random.pick([{}, { token: "token" }]),
  type: random.pick(["fixed", "float"]),
  status: random.pick(["NEW", "PENDING", "DONE", "EXPIRED", "EMERGENCY"]),
  time: { expiration: 1_760_000_600 },
  from: { code: "BTCLN", amount: "0.0001", address: "lnbc1", usd: "10.5" },
  to: {
    code: "SOL",
    amount: "0.05",
    address: "wallet ñ",
    ...random.pick([
      {},
      { tx: { id: null, amount: null } },
      { usd: "10", tx: { id: "sig", amount: "0.05" } },
    ]),
  },
});

const lightningStore: Store = {
  file: "lightning.sqlite",
  often: ["quote", "admit", "update"],
  open: () => {
    const store = new DepositStore("test-secret", "lightning.sqlite", true);
    // The ID is random. A name takes its place, so another run gives the same trace.
    const quote = (name: string, ...args: Parameters<DepositStore["quote"]>) => {
      const created = store.quote(...args);
      const db = new Database(join(process.env["BOT_DB_DIR"]!, "lightning.sqlite"));
      db.run("UPDATE lightning_deposits SET id = ? WHERE id = ?", [name, created.id]);
      db.close();
      return { ...created, id: name };
    };
    return Object.assign(Object.create(store) as object, { quote });
  },
  calls: {
    quote: (random, state) => [
      `deposit${++state.ids}`,
      random.pick(USERS),
      wallet("7"),
      random.pick(["1000", "2100000000000000"]),
      "0.05",
      ...random.pick([[], ["10.5", "10"]]),
    ],
    get: (random, state) => [deposit(random, state)],
    active: (random) => [random.pick(USERS)],
    admit: (random, state) => [`deposit${state.ids}`, random.pick(USERS)],
    cancelQuote: (random, state) => [`deposit${state.ids}`, random.pick(USERS)],
    update: (random, state) => [
      deposit(random, state),
      random.pick([
        ...["creating", "unknown", "active", "active", "settling", "completed"],
        ...["expired", "expired", "emergency", "failed"],
      ]),
      random.chance(0.6) ? order(random) : null,
      state.now + random.pick([0, 30_000, 300_000]),
      random.int(4),
    ],
    due: (random, { now }) => [now + random.pick([0, 7 * 86_400_000])],
    notifications: () => [],
    markNotified: (random, state) => [deposit(random, state)],
    detachMessage: (random) => [random.pick(USERS), random.int(3) + 1],
    rememberMessage: (random, state) => [deposit(random, state), random.int(3) + 1],
    unresolved: () => [],
    abandonUnknown: (random, state) => [
      deposit(random, state),
      random.pick(["no order at the provider", " \n"]),
    ],
  },
};

// EVM

const GAMES = ["0x01", "0x02"];
const NETWORKS = ["solana", "evm"];
const evmChat = (random: Random) => String(random.pick(CHATS));
const action = (random: Random, state: State): { [key: string]: Json } => ({
  id: `update${random.int(state.ids + 1)}`,
  user: random.pick(USERS),
  chat: random.pick(CHATS),
  message: random.int(90) + 1,
  kind: random.pick(["create", "create", "join", "refund", "close", "withdraw"]),
  body: JSON.stringify({ game: random.pick(GAMES), amount: "5" }),
  phase: random.pick(["proposal", "new", "approval", "transaction", "done", "done", "failed"]),
  ...random.pick([
    { raw: null, hash: null },
    { raw: "0xaa", hash: "0xbb" },
  ]),
});
const evmMessage = (random: Random): { [key: string]: Json } => ({
  game: random.pick(GAMES),
  chat: random.pick(CHATS),
  message: random.int(3) + 1,
  body: random.pick(["", "Game"]),
  creator: random.pick(USERS),
});

const evmStore: Store = {
  file: "evm.sqlite",
  often: ["add", "finish"],
  open: () => {
    const store = new EvmBotStore(join(process.env["BOT_DB_DIR"]!, "evm.sqlite"), "31337:proxy");
    // `registerEvmSetup` and `registerEvmBot` create these tables.
    store.db.run("CREATE TABLE IF NOT EXISTS setups (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
    store.db.run(
      "CREATE TABLE IF NOT EXISTS token_choices (id TEXT PRIMARY KEY, body TEXT NOT NULL, selected TEXT)",
    );
    return store;
  },
  calls: {
    commandNetwork: (random, state) => [
      random.pick([`update${random.int(state.ids + 1)}`, `command${random.int(9)}`]),
      evmChat(random),
      ...random.pick([[], [], [random.pick(NETWORKS)]]),
    ],
    token: (random) => [evmChat(random)],
    setToken: (random) => [evmChat(random), random.pick(["0xaaa", "0xbbb"])],
    network: (random) => [evmChat(random)],
    setNetwork: (random) => [evmChat(random), random.pick(NETWORKS)],
    action: (random, state) => [`update${random.int(state.ids + 1)}`],
    pending: () => [],
    add: (random, state) => {
      const id = random.chance(0.1) ? state.ids : ++state.ids;
      return [{ ...action(random, state), id: `update${id}` }];
    },
    update: (random, state) => [action(random, state)],
    finish: (random, state) => [action(random, state)],
    invite: (random) => [random.pick(GAMES), random.pick(USERS), random.pick(["{}", "[1]"])],
    invitation: (random) => [random.pick(GAMES), random.pick(USERS)],
    unnotified: () => [],
    notified: (random, state) => [`update${random.int(state.ids + 1)}`],
    messages: () => [],
    deferMessage: (random) => [evmMessage(random), random.pick([0, 30_000, 900_000])],
    message: (random) => [evmMessage(random)],
  },
};

const stores: Record<string, Store> = {
  games: gameStore,
  creations: creationStore,
  stats: statsStore,
  faucets: faucetStore,
  chats: chatStore,
  tokens: tokenStore,
  history: historyStore,
  "hold-marks": holdMarkStore,
  lightning: lightningStore,
  evm: evmStore,
};

// Recording

/** Tables that only the Rust stores have. */
const NEW_TABLES = [
  "creating_messages",
  "faucet_commands",
  "faucet_transactions",
  "late_game_messages",
];

/** Tables, columns, indexes and rows. `quote` shows the storage type of each value. */
const dump = (path: string): Json => {
  const db = new Database(path);
  const all = (sql: string, ...values: string[]) =>
    db.query<Record<string, string | number | null>, string[]>(sql).all(...values);
  const result: { [key: string]: Json | undefined } = {};
  const tables = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'";
  for (const { name } of all(`${tables} ORDER BY name`)) {
    const table = String(name);
    if (NEW_TABLES.includes(table)) continue;
    const columns = all("SELECT * FROM pragma_table_info(?) ORDER BY cid", table);
    const indexes = all(
      "SELECT * FROM pragma_index_list(?) WHERE origin = 'c' ORDER BY name",
      table,
    );
    const cell = (column: string, type: string) => {
      // Rows get their creation time from the SQLite clock here.
      if (type === "DATETIME") return "'time'";
      // Encrypted with a random nonce.
      return column === "payload" ? "payload IS NULL" : `quote("${column}")`;
    };
    const list = columns.map((c) => cell(String(c["name"]), String(c["type"]))).join(", ");
    const rows = db.query<unknown, []>(`SELECT ${list} FROM "${table}"`).values() as string[][];
    result[table] = {
      columns: columns.map(
        (c) => `${c["name"]} ${c["type"]} ${c["notnull"]} ${c["dflt_value"]} ${c["pk"]}`,
      ),
      indexes: indexes.map((index) => {
        const keys = all(
          "SELECT name, desc FROM pragma_index_xinfo(?) WHERE key ORDER BY seqno",
          String(index["name"]),
        );
        const list = keys.map((key) => `${key["name"]}${key["desc"] ? " DESC" : ""}`).join(",");
        return `${index["name"]} ${index["unique"]} ${index["partial"]} ${list}`;
      }),
      rows: rows.map((row) => row.join("|")).sort(),
    };
  }
  db.close();
  return result;
};

const call = (store: Store, database: object, method: string, args: Json[]): Json => {
  const run = (database as Record<string, (...args: Json[]) => unknown>)[method]!;
  try {
    const result = run.apply(database, structuredClone(args));
    return plain(store.answer ? store.answer(method, result) : result);
  } catch (error) {
    return { error: (error as Error).message };
  }
};

const inDirectory = <T>(work: (directory: string) => T): T => {
  const directory = mkdtempSync(join(tmpdir(), "stores-"));
  process.env["BOT_DB_DIR"] = directory;
  try {
    return work(directory);
  } finally {
    rmSync(directory, { recursive: true });
  }
};

const record = (store: Store, seed: number, length: number) =>
  inDirectory((directory) => {
    clock = START;
    const random = randomFrom(seed);
    let database = store.open();
    const state: State = { now: clock, names: [], ids: 0, claims: [], steps: [] };
    const methods = [...Object.keys(store.calls), ...store.often, ...store.often];
    while (state.steps.length < length) {
      clock += random.pick([0, 0, 1000, 1000, 1000, 30_000, 30_000, 400_000, 1_000_000]);
      state.now = clock;
      const method = random.pick(methods);
      const args = store.calls[method]!(random, state);
      if (!args) continue;
      const kept = plain(args) as Json[];
      if (state.steps.length > 0 && state.steps.length % TURN === 0) database = store.open();
      state.steps.push([clock, method, kept, call(store, database, method, kept)]);
    }
    return { steps: state.steps, dump: dump(join(directory, store.file)) };
  });

/** Whether every method that answers gave more than one answer. */
const isVaried = (traces: ReadonlyArray<ReturnType<typeof record>>) => {
  const answers = new Map<string, Set<string>>();
  for (const [, method, , answer] of traces.flatMap((trace) => trace.steps))
    answers.set(method, (answers.get(method) ?? new Set()).add(JSON.stringify(answer)));
  return [...answers.values()].every((given) => given.size > 1 || given.has("null"));
};

type OldSchemas = {
  statements: string[];
  files: Record<string, Array<{ commit: string; statements: number[] }>>;
};

/** Files of every older version, with rows, and what the TypeScript bot makes of them. */
const upgrades = async (store: Store) => {
  const old = (await Bun.file(join(here, "old-schemas.json")).json()) as OldSchemas;
  return (old.files[store.file] ?? []).map(({ commit, statements }) =>
    inDirectory((directory) => {
      clock = START;
      const sql = statements.map((index) => old.statements[index]!);
      const path = join(directory, store.file);
      const db = new Database(path);
      for (const statement of sql) db.run(statement);
      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      for (const { name } of tables) {
        const columns = db
          .query<
            { name: string; type: string; notnull: number; dflt_value: string | null },
            [string]
          >("SELECT * FROM pragma_table_info(?)")
          .all(name);
        for (const row of name === "identity" ? [1] : [1, 2]) {
          const values = columns.map((column, index) => {
            if (row === 2 && !column.notnull && index > 0) return "NULL";
            if (column.dflt_value) return column.dflt_value;
            if (column.name === "chat_id") return String(-100 - row);
            if (column.name === "chain") return "'evm'";
            if (name === "identity") return column.name === "id" ? "1" : "'31337:proxy'";
            return column.type === "TEXT" ? `'${column.name}${row}'` : String(1000 * index + row);
          });
          const insert = `INSERT INTO "${name}" VALUES (${values.join(", ")})`;
          db.run(insert);
          sql.push(insert);
        }
      }
      db.close();
      store.open();
      return { commit, sql, dump: dump(path) };
    }),
  );
};

/** One line for each step, so a change shows a readable diff. */
const text = (value: { traces: Array<{ steps: Step[]; dump: Json }>; upgrades: unknown[] }) => {
  const lines = (items: unknown[]) => items.map((item) => JSON.stringify(item)).join(",\n");
  const traces = value.traces.map(
    (trace) => `{"steps": [\n${lines(trace.steps)}\n],\n"dump": ${JSON.stringify(trace.dump)}}`,
  );
  return `{"traces": [\n${traces.join(",\n")}\n],\n"upgrades": [\n${lines(value.upgrades)}\n]}\n`;
};

const [mode, ...rest] = process.argv.slice(2);
if (mode === "play") {
  const [file, root, turn] = rest as [string, string, string];
  const name = file.split("/").pop()!.replace(".json", "");
  const store = stores[name]!;
  const { traces } = (await Bun.file(file).json()) as {
    traces: Array<{ steps: Step[]; dump: Json }>;
  };
  for (const [index, trace] of traces.entries()) {
    const directory = join(root, `${name}-${index}`);
    process.env["BOT_DB_DIR"] = directory;
    mkdirSync(directory, { recursive: true });
    const from = Number(turn) * TURN;
    const steps = trace.steps.slice(from, from + TURN);
    const database = steps.length > 0 ? store.open() : null;
    for (const [now, method, args, answer] of steps) {
      clock = now;
      const found = call(store, database!, method, args);
      if (!Bun.deepEquals(found, answer))
        throw new Error(`${name} ${index} ${method}: ${JSON.stringify([args, answer, found])}`);
    }
    const isLast = from + TURN >= trace.steps.length;
    if (isLast && !Bun.deepEquals(dump(join(directory, store.file)), trace.dump))
      throw new Error(`${name} ${index}: other rows`);
  }
} else {
  const count = Number(rest[0] ?? 6);
  for (const [name, store] of Object.entries(stores)) {
    const length = 60 + 3 * Object.keys(store.calls).length;
    let seed = mode ? 1000 : 1;
    const next = () => Array.from({ length: count }, () => record(store, seed++, length));
    let traces = next();
    while (!isVaried(traces)) traces = next();
    const recorded = { traces, upgrades: mode || store.onlyTraces ? [] : await upgrades(store) };
    await Bun.write(join(mode ?? here, `${name}.json`), text(recorded));
  }
}
