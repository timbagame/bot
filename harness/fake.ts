// Fake Telegram Bot API, Solana JSON-RPC (+WS), oracle and Jupiter, plus the update script runner.
// Runs inside the same --network none container as the bot. Writes logs to $OUT.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import * as chain from "./chain.ts";
import { steps, type Step, type World } from "./script.ts";

const OUT = process.env.OUT ?? "/out";
const TOKEN = "123456:TEST";
const tgLog = `${OUT}/telegram.jsonl`;
const rpcLog = `${OUT}/rpc.jsonl`;
const httpLog = `${OUT}/http.jsonl`;
for (const f of [tgLog, rpcLog, httpLog]) writeFileSync(f, "");

let currentStep = -1;
let seq = 0;
const log = (file: string, entry: Record<string, unknown>) =>
  appendFileSync(file, JSON.stringify({ seq: seq++, step: currentStep, ...entry }) + "\n");

await chain.initChain();

// ---------------------------------------------------------------- Telegram
const BOT_USER = { id: 999000, is_bot: true, first_name: "TimbaTest", username: "timba_test_bot" };
type Msg = Record<string, any>;
const world: World = { messages: [], nextMessageId: 1000, updateId: 5000, botUser: BOT_USER, callbackSeq: 0 };
const queue: any[] = [];
let lastActivity = Date.now();
let waiters: Array<() => void> = [];

function chatFor(id: number) {
  if (id < 0) return { id, type: "supergroup", title: id === -1001234567890 ? "Test Group" : "Other Group" };
  return { id, type: "private", first_name: `User${id}` };
}

function storeBotMessage(payload: Record<string, any>, kind: string): Msg {
  const chatId = Number(payload.chat_id);
  const msg: Msg = {
    message_id: world.nextMessageId++,
    date: Math.floor(Date.now() / 1000),
    chat: chatFor(chatId),
    from: BOT_USER,
  };
  if (payload.text !== undefined) msg.text = String(payload.text);
  if (payload.caption !== undefined) msg.caption = String(payload.caption);
  if (kind !== "sendMessage") msg[kind.replace(/^send/, "").toLowerCase()] = kind === "sendPhoto" ? [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }] : { file_id: "f", file_unique_id: "u" };
  if (payload.reply_markup) msg.reply_markup = typeof payload.reply_markup === "string" ? JSON.parse(payload.reply_markup) : payload.reply_markup;
  const replyTo = payload.reply_parameters?.message_id ?? payload.reply_to_message_id;
  if (replyTo) msg.reply_to_message = world.messages.find((m) => m.message_id === Number(replyTo));
  world.messages.push(msg);
  return msg;
}

async function readPayload(req: Request): Promise<Record<string, any>> {
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) return (await req.json()) as any;
  if (ct.includes("multipart/form-data")) {
    const fd = await req.formData();
    const out: Record<string, any> = {};
    for (const [k, v] of fd.entries()) {
      if (typeof v === "string") {
        try {
          out[k] = /^[\[{]/.test(v) ? JSON.parse(v) : v;
        } catch {
          out[k] = v;
        }
      } else {
        const buf = Buffer.from(await v.arrayBuffer());
        out[k] = { file: true, size: buf.length, sha256: new Bun.CryptoHasher("sha256").update(buf).digest("hex").slice(0, 16) };
      }
    }
    return out;
  }
  const url = new URL(req.url);
  const out: Record<string, any> = Object.fromEntries(url.searchParams);
  const text = await req.text();
  if (text) Object.assign(out, Object.fromEntries(new URLSearchParams(text)));
  return out;
}

const ok = (result: unknown) => Response.json({ ok: true, result });

async function telegram(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const m = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
  if (!m) return new Response("not found", { status: 404 });
  const [, token, method] = m;
  if (token !== TOKEN) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
  const payload = await readPayload(req);
  if (method === "getUpdates") {
    const offset = Number(payload.offset ?? 0);
    while (queue.length && queue[0].update_id < offset) queue.shift();
    if (!queue.length) {
      const timeout = Math.min(Number(payload.timeout ?? 0), 2) * 1000;
      await new Promise<void>((r) => {
        const t = setTimeout(r, timeout);
        waiters.push(() => (clearTimeout(t), r()));
      });
    }
    while (queue.length && queue[0].update_id < offset) queue.shift();
    const out = queue.splice(0, queue.length);
    if (out.length) log(tgLog, { dir: "deliver", updates: out });
    return ok(out);
  }
  lastActivity = Date.now();
  log(tgLog, { dir: "call", method, payload });
  switch (method) {
    case "getMe":
      return ok({ ...BOT_USER, can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false });
    case "sendMessage":
    case "sendPhoto":
    case "sendAnimation":
    case "sendVideo":
    case "sendDocument":
      return ok(storeBotMessage(payload, method));
    case "editMessageText":
    case "editMessageCaption":
    case "editMessageReplyMarkup":
    case "editMessageMedia": {
      if (payload.inline_message_id) return ok(true);
      const msg = world.messages.find((x) => x.message_id === Number(payload.message_id) && x.chat.id === Number(payload.chat_id));
      if (!msg) return Response.json({ ok: false, error_code: 400, description: "Bad Request: message to edit not found" }, { status: 400 });
      // Telegram replaces the content: a media edit drops the text, a text edit drops the caption.
      if (payload.text !== undefined) { msg.text = String(payload.text); delete msg.caption; }
      if (payload.caption !== undefined) msg.caption = String(payload.caption);
      if (method === "editMessageMedia") { delete msg.text; msg.caption = payload.media?.caption !== undefined ? String(payload.media.caption) : undefined; }
      if (method !== "editMessageReplyMarkup" || payload.reply_markup) msg.reply_markup = payload.reply_markup;
      return ok(msg);
    }
    case "deleteMessage":
    case "deleteMessages": {
      const ids = new Set([payload.message_id, ...(payload.message_ids ?? [])].map(Number));
      world.messages = world.messages.filter((x) => !(ids.has(x.message_id) && x.chat.id === Number(payload.chat_id)));
      return ok(true);
    }
    case "getChat":
      return ok({ ...chatFor(Number(payload.chat_id)) });
    case "getChatMember": {
      const uid = Number(payload.user_id);
      const status = uid === 1001 ? "creator" : uid === BOT_USER.id ? "administrator" : "member";
      return ok({ status, user: { id: uid, is_bot: uid === BOT_USER.id, first_name: `User${uid}` } });
    }
    case "getChatAdministrators":
      return ok([{ status: "creator", user: { id: 1001, is_bot: false, first_name: "Alice" } }]);
    case "getChatMemberCount":
      return ok(3);
    case "getFile":
      return ok({ file_id: payload.file_id, file_unique_id: "u", file_size: 10, file_path: "x/y" });
    default:
      return ok(true);
  }
}

// ---------------------------------------------------------------- Solana RPC
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const ctx = () => ({ context: { slot: 300_000_000, apiVersion: "2.2.0" } });
function encodeAccount(acc: chain.FakeAccount | null, encoding: string) {
  if (!acc) return null;
  const base = { lamports: acc.lamports, owner: acc.owner, executable: acc.executable ?? false, rentEpoch: 18446744073709551615, space: acc.data.length };
  if (encoding === "jsonParsed" && acc.owner === chain.TOKEN_PROGRAM && acc.data.length === 165) {
    return { ...base, data: parsedTokenAccount(acc.data) };
  }
  if (encoding === "jsonParsed" && acc.owner === chain.TOKEN_PROGRAM && acc.data.length === 82) {
    const decimals = acc.data[44];
    return { ...base, data: { program: "spl-token", space: 82, parsed: { type: "mint", info: { decimals, isInitialized: true, mintAuthority: chain.OPERATOR, supply: acc.data.readBigUInt64LE(36).toString(), freezeAuthority: null } } } };
  }
  return { ...base, data: [acc.data.toString("base64"), "base64"] };
}
import bs58 from "/app/node_modules/bs58/src/esm/index.js";
function parsedTokenAccount(d: Buffer) {
  const mint = bs58.encode(d.subarray(0, 32));
  const owner = bs58.encode(d.subarray(32, 64));
  const amount = d.readBigUInt64LE(64);
  const decimals = chain.MINTS[mint]?.decimals ?? 0;
  const ui = Number(amount) / 10 ** decimals;
  return {
    program: "spl-token",
    space: 165,
    parsed: { type: "account", info: { isNative: false, mint, owner, state: "initialized", tokenAmount: { amount: amount.toString(), decimals, uiAmount: ui, uiAmountString: String(ui) } } },
  };
}

async function rpcResult(method: string, params: any[]): Promise<{ result?: unknown; error?: unknown }> {
  if (["getBalance", "getTokenAccountsByOwner", "getParsedTokenAccountsByOwner", "getSignaturesForAddress"].includes(method) && typeof params[0] === "string") await chain.noteOwner(params[0]);
  const cfg = ([...(params ?? [])].reverse().find((p: any) => p && typeof p === "object" && !Array.isArray(p) && ("commitment" in p || "encoding" in p || "withContext" in p || "filters" in p)) ?? {}) as any;
  const enc = cfg.encoding ?? "base64";
  const now = Math.floor(Date.now() / 1000);
  switch (method) {
    case "getHealth":
      return { result: "ok" };
    case "getVersion":
      return { result: { "solana-core": "2.2.0", "feature-set": 1 } };
    case "getGenesisHash":
      return { result: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" };
    case "getSlot":
      return { result: 300_000_000 };
    case "getBlockHeight":
      return { result: 280_000_000 };
    case "getBlockTime":
      return { result: now };
    case "getEpochInfo":
      return { result: { absoluteSlot: 300_000_000, blockHeight: 280_000_000, epoch: 700, slotIndex: 1, slotsInEpoch: 432000, transactionCount: 1 } };
    case "getLatestBlockhash":
      return { result: { ...ctx(), value: { blockhash: BLOCKHASH, lastValidBlockHeight: 280_000_150 } } };
    case "isBlockhashValid":
      return { result: { ...ctx(), value: true } };
    case "getBalance":
      return { result: { ...ctx(), value: chain.accountFor(params[0]) ? 1_000_000 : chain.SOL_LAMPORTS } };
    case "getMinimumBalanceForRentExemption":
      return { result: 890_880 + Number(params?.[0] ?? 0) * 6960 };
    case "getFeeForMessage":
      return { result: { ...ctx(), value: 5000 } };
    case "getRecentPrioritizationFees":
      return { result: [{ slot: 300_000_000, prioritizationFee: 1000 }] };
    case "getAccountInfo":
      return { result: { ...ctx(), value: encodeAccount(chain.accountFor(params[0]), enc) } };
    case "getMultipleAccounts":
      return { result: { ...ctx(), value: (params[0] as string[]).map((a) => encodeAccount(chain.accountFor(a), enc)) } };
    case "getTokenAccountsByOwner":
    case "getParsedTokenAccountsByOwner": {
      const owner = params[0];
      const filter = params[1] ?? {};
      if (filter.programId === chain.TOKEN_2022_PROGRAM) return { result: { ...ctx(), value: [] } };
      const list = (await chain.holdingsFor(owner))
        .filter((h) => !filter.mint || filter.mint === h.mint)
        .map((h) => ({ pubkey: h.address, account: encodeAccount(chain.accountFor(h.address), method.startsWith("getParsed") ? "jsonParsed" : enc) }));
      return { result: { ...ctx(), value: list } };
    }
    case "getTokenAccountBalance": {
      const acc = chain.accountFor(params[0]);
      if (!acc || acc.data.length !== 165) return { error: { code: -32602, message: "Invalid param: could not find account" } };
      return { result: { ...ctx(), value: (parsedTokenAccount(acc.data).parsed.info as any).tokenAmount } };
    }
    case "getTokenSupply": {
      const m = chain.MINTS[params[0]];
      if (!m) return { error: { code: -32602, message: "Invalid param: not a Token mint" } };
      return { result: { ...ctx(), value: { amount: m.supply.toString(), decimals: m.decimals, uiAmount: Number(m.supply) / 10 ** m.decimals, uiAmountString: "1" } } };
    }
    case "getTokenLargestAccounts":
      return { result: { ...ctx(), value: [] } };
    case "getProgramAccounts":
      return { result: cfg.withContext ? { ...ctx(), value: [] } : [] };
    case "getSignaturesForAddress":
      return { result: [] };
    case "getSignatureStatuses":
      return { result: { ...ctx(), value: (params[0] as string[]).map(() => null) } };
    case "getTransaction":
    case "getBlock":
      return { result: null };
    case "getBlocks":
      return { result: [] };
    case "getEpochSchedule":
      return { result: { firstNormalEpoch: 0, firstNormalSlot: 0, leaderScheduleSlotOffset: 432000, slotsPerEpoch: 432000, warmup: false } };
    case "simulateTransaction":
      return { result: { ...ctx(), value: { err: "AccountNotFound", logs: [], accounts: null, unitsConsumed: 0 } } };
    case "sendTransaction":
    case "requestAirdrop":
      return { error: { code: -32002, message: "fake RPC: transaction sending is disabled" } };
    default:
      return { error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

async function rpc(req: Request): Promise<Response> {
  const body = (await req.json()) as any;
  const calls = Array.isArray(body) ? body : [body];
  const out = [];
  for (const c of calls) {
    const r = await rpcResult(c.method, c.params ?? []);
    log(rpcLog, { method: c.method, params: c.params ?? [], error: r.error ?? undefined, tx: c.method === "sendTransaction" || undefined });
    out.push({ jsonrpc: "2.0", id: c.id, ...r });
  }
  return Response.json(Array.isArray(body) ? out : out[0]);
}

// ---------------------------------------------------------------- Oracle
const service = { name: "oracle", version: "0.0.0-fake", environment: "test", uptime: 1 };
const env = () => ({ timestamp: new Date().toISOString(), service });
async function oracle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.text() : "";
  log(httpLog, { host: "oracle", method: req.method, path: url.pathname + url.search, body: body.slice(0, 400) });
  switch (url.pathname) {
    case "/health":
      return Response.json({ ...env(), success: true, status: "healthy" });
    case "/token-policies": {
      const policy = (mint: string, min: string) => ({ mint, enabled: true, minimumAmountRaw: min, acceptedMinimumAmountRaw: min, revision: 1, effectiveAt: "2026-01-01T00:00:00.000Z" });
      return Response.json({
        ...env(),
        success: true,
        policies: [
          policy("F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump", "1000000000"),
          policy("So11111111111111111111111111111111111111112", "10000000"),
          policy("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "1000000"),
          { ...policy("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "1000000"), enabled: false },
        ],
      });
    }
    case "/stats":
      return Response.json({ ...env(), success: true, stats: { totalSecrets: 0, usedSecrets: 0, pendingGames: 0, completedGames: 0, cancelledGames: 0, eventListening: true, activeListeners: 1 } });
    case "/generate-hash":
      return Response.json({ ...env(), success: true, randomHash: "11".repeat(32), gameAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", oracleOperator: chain.OPERATOR });
    default:
      return Response.json({ ...env(), success: false, error: "fake oracle: not available" }, { status: 503 });
  }
}

// ---------------------------------------------------------------- Jupiter & other HTTPS
async function https(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const host = req.headers.get("host") ?? url.host;
  const body = req.method === "POST" ? await req.text() : "";
  log(httpLog, { host, method: req.method, path: url.pathname + url.search, body: body.slice(0, 400) });
  if (/jup\.ag$/.test(host) || url.pathname.startsWith("/price")) {
    if (url.pathname.startsWith("/price/v3")) {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      const out: Record<string, unknown> = {};
      for (const id of ids) {
        const m = chain.MINTS[id];
        if (m) out[id] = { usdPrice: m.usd, decimals: m.decimals, blockId: 1, priceChange24h: 1.5 };
      }
      return Response.json(out);
    }
    if (url.pathname.startsWith("/tokens/v2/tag")) {
      return Response.json(Object.entries(chain.MINTS).filter(([, m]) => m.ticker !== "TIMBA").map(([id, m]) => ({ id, symbol: m.ticker, name: m.ticker, decimals: m.decimals, tags: ["verified"] })));
    }
    if (url.pathname.startsWith("/tokens/v2/search")) {
      const q = (url.searchParams.get("query") ?? "").toUpperCase();
      return Response.json(Object.entries(chain.MINTS).filter(([id, m]) => m.ticker === q || id.toUpperCase() === q).map(([id, m]) => ({ id, symbol: m.ticker === "WSOL" ? "SOL" : m.ticker, name: m.ticker, decimals: m.decimals, usdPrice: m.usd, isVerified: true })));
    }
    if (url.pathname.startsWith("/swap/v2/order")) {
      const inputMint = url.searchParams.get("inputMint") ?? "";
      const outputMint = url.searchParams.get("outputMint") ?? "";
      const amount = BigInt(url.searchParams.get("amount") ?? "0");
      const mi = chain.MINTS[inputMint];
      const mo = chain.MINTS[outputMint];
      if (!mi || !mo) return Response.json({ error: "fake jupiter: unknown mint", errorCode: 1 }, { status: 400 });
      const usd = (Number(amount) / 10 ** mi.decimals) * mi.usd;
      const out = BigInt(Math.floor((usd / mo.usd) * 10 ** mo.decimals));
      return Response.json({
        mode: "order",
        inputMint,
        outputMint,
        inAmount: amount.toString(),
        outAmount: out.toString(),
        otherAmountThreshold: ((out * 99n) / 100n).toString(),
        swapMode: "ExactIn",
        slippageBps: 100,
        priceImpactPct: "0.001",
        routePlan: [{ swapInfo: { ammKey: "FakeAmm1111111111111111111111111111111111111", label: "Fake", inputMint, outputMint, inAmount: amount.toString(), outAmount: out.toString() }, percent: 100 }],
        inUsdValue: usd,
        outUsdValue: usd,
        transaction: null,
        requestId: "fake-request",
        signatureFeeLamports: 5000,
        prioritizationFeeLamports: 1000,
        rentFeeLamports: 0,
      });
    }
    return Response.json({ error: "fake jupiter: unsupported", errorCode: 1 }, { status: 400 });
  }
  if (host === "ff.io" || host.startsWith("ff.io:")) {
    const params = body ? JSON.parse(body) : {};
    const method = url.pathname.replace("/api/v2/", "");
    if (method === "ccies")
      return Response.json({ code: 0, data: [
        { code: "BTCLN", coin: "BTC", network: "LN", recv: 1, send: 1 },
        { code: "SOL", coin: "SOL", network: "SOL", recv: 1, send: 1 },
      ] });
    if (method === "price") {
      const btc = Number(params.amount);
      const usd = btc * 90000;
      return Response.json({ code: 0, data: {
        from: { code: "BTCLN", amount: String(params.amount), min: "0.0001", max: "0.01", usd: usd.toFixed(2) },
        to: { code: "SOL", amount: (usd / 150).toFixed(9), usd: usd.toFixed(2) },
        errors: [],
      } });
    }
    // Order creation and status: refuse, so no order exists.
    return Response.json({ code: 1, msg: "fake ff.io: refused" });
  }
  if (host.includes("dexscreener")) return Response.json({ schemaVersion: "1.0.0", pairs: [] });
  return Response.json({ data: [] });
}

Bun.serve({ port: 8081, hostname: "127.0.0.1", fetch: telegram, idleTimeout: 60 });
Bun.serve({ port: 8899, hostname: "127.0.0.1", fetch: rpc });
let subId = 1;
Bun.serve({
  port: 8900,
  hostname: "127.0.0.1",
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response("ws only", { status: 400 });
  },
  websocket: {
    message(ws, raw) {
      const msg = JSON.parse(String(raw));
      log(rpcLog, { ws: true, method: msg.method, params: msg.params });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: msg.method.endsWith("Unsubscribe") ? true : subId++ }));
    },
  },
});
Bun.serve({ port: 3001, hostname: "127.0.0.1", fetch: oracle });
Bun.serve({ port: 8082, hostname: "127.0.0.1", fetch: https });
Bun.serve({
  port: 443,
  hostname: "127.0.0.1",
  tls: { cert: readFileSync("/harness/certs/leaf.crt", "utf8"), key: readFileSync("/harness/certs/leaf.key", "utf8") },
  fetch: https,
});
console.log("[fake] servers up");

// ---------------------------------------------------------------- Script runner
const QUIET_MS = Number(process.env.QUIET_MS ?? 2500);
const STEP_MAX_MS = 40_000;
function push(update: any) {
  update.update_id = world.updateId++;
  queue.push(update);
  for (const w of waiters.splice(0)) w();
}
async function waitQuiet(min = QUIET_MS) {
  const start = Date.now();
  await Bun.sleep(300);
  while (Date.now() - lastActivity < min && Date.now() - start < STEP_MAX_MS) await Bun.sleep(200);
}

async function waitForBotReady() {
  // The bot calls setMyCommands three times after setup; wait for that, then for quiet.
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    const text = readFileSync(tgLog, "utf8");
    if ((text.match(/"method":"setMyCommands"/g) ?? []).length >= 3) break;
    await Bun.sleep(250);
  }
  await waitQuiet(4000);
}

await waitForBotReady();
for (const [i, step] of steps.entries()) {
  currentStep = i;
  log(tgLog, { dir: "step", name: step.name });
  let produced: any;
  try {
    produced = step.make(world);
  } catch (e) {
    log(tgLog, { dir: "step-error", error: String(e) });
    continue;
  }
  if (!produced) {
    log(tgLog, { dir: "step-skip", reason: "no target" });
    continue;
  }
  const updates = Array.isArray(produced) ? produced : [produced];
  for (const u of updates) {
    // Store user messages in the world so later replies can point at them.
    if (u.message) world.messages.push(u.message);
    push(u);
  }
  lastActivity = Date.now();
  await waitQuiet(step.quietMs);
}
currentStep = steps.length;
log(tgLog, { dir: "done" });
await waitQuiet();
writeFileSync(`${OUT}/DONE`, "done\n");
console.log("[fake] script done");
