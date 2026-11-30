// Real-chain variant of harness/fake.ts. Keeps the fake Telegram, oracle,
// Jupiter and price servers, and replaces the fake Solana RPC with a proxy to
// a real solana-test-validator. The proxy forwards every call. For one armed
// sendTransaction it can hold the reply after forwarding ("hold") or never
// forward the transaction and answer with its signature ("drop"; "drop-all"
// does that for every sendTransaction of the step, rebroadcasts included). The bot sets
// no timeout of its own on sendTransaction; Bun 1.4.5's fetch gives up after
// about 360 s. The default HOLD_MS (400 s) outlasts that. A shorter HOLD_MS
// ends the hold the way a gateway does: HTTP 504 while the bot still waits.
// Runs inside the same --network none container as the bot. Writes logs to $OUT.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { makeSteps, type RunState, type Step, type World } from "./steps.ts";
import bs58 from "/app/node_modules/bs58/src/esm/index.js";

const OUT = process.env.OUT ?? "/out";
const TOKEN = "123456:TEST";
const VALIDATOR = process.env.VALIDATOR_RPC ?? "http://127.0.0.1:18899";
const HOLD_MS = Number(process.env.HOLD_MS ?? 400_000);
const tgLog = `${OUT}/telegram.jsonl`;
const rpcLog = `${OUT}/rpc.jsonl`;
const httpLog = `${OUT}/http.jsonl`;
const stepLog = `${OUT}/steps.jsonl`;
for (const f of [tgLog, rpcLog, httpLog, stepLog]) writeFileSync(f, "");

const state: RunState = JSON.parse(readFileSync(`${OUT}/state.json`, "utf8"));
const steps = makeSteps(state);

let currentStep = -1;
let seq = 0;
const log = (file: string, entry: Record<string, unknown>) =>
  appendFileSync(file, JSON.stringify({ seq: seq++, step: currentStep, ...entry }) + "\n");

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
  if (ct.includes("application/json")) return (await req.json()) as Record<string, any>;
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
      return Response.json({ ...env(), success: true, randomHash: "11".repeat(32), gameAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", oracleOperator: "Gq7ksxa7xYEUGzhyFSyWNt9tXJ2yR9vAAPwGrNJ2XLZf" });
    default:
      return Response.json({ ...env(), success: false, error: "fake oracle: not available" }, { status: 503 });
  }
}


// ---------------------------------------------------------------- Jupiter & other HTTPS
const WSOL = "So11111111111111111111111111111111111111112";
const MINTS: Record<string, { ticker: string; decimals: number; usd: number }> = {
  [WSOL]: { ticker: "WSOL", decimals: 9, usd: 150 },
  ...state.mints,
};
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
        const m = MINTS[id];
        if (m) out[id] = { usdPrice: m.usd, decimals: m.decimals, blockId: 1, priceChange24h: 1.5 };
      }
      return Response.json(out);
    }
    if (url.pathname.startsWith("/tokens/v2/tag")) {
      return Response.json(Object.entries(MINTS).map(([id, m]) => ({ id, symbol: m.ticker, name: m.ticker, decimals: m.decimals, tags: ["verified"] })));
    }
    if (url.pathname.startsWith("/tokens/v2/search")) {
      const q = (url.searchParams.get("query") ?? "").toUpperCase();
      return Response.json(Object.entries(MINTS).filter(([id, m]) => m.ticker === q || id.toUpperCase() === q).map(([id, m]) => ({ id, symbol: m.ticker === "WSOL" ? "SOL" : m.ticker, name: m.ticker, decimals: m.decimals, usdPrice: m.usd, isVerified: true })));
    }
    return Response.json({ error: "fake jupiter: unsupported", errorCode: 1 }, { status: 400 });
  }
  if (host.includes("dexscreener")) return Response.json({ schemaVersion: "1.0.0", pairs: [] });
  return Response.json({ data: [] });
}

// ---------------------------------------------------------------- RPC proxy
type Armed = "hold" | "drop" | "drop-all" | "pair" | null;
let armed: Armed = null;
let heldInFlight = 0;
type SendRecord = { step: number; signature: string; mode: "forward" | "hold" | "drop" | "drop-all" | "pair"; heldMs?: number; clientGaveUp?: boolean; upstream?: string };
const sends: SendRecord[] = [];
/** Releases a "pair" send that waits for its partner. */
let releasePair: (() => void) | null = null;

/** The first signature of a wire transaction (compact-u16 count, then 64-byte signatures). */
function signatureOf(wire: string, encoding: string | undefined): string {
  const bytes = encoding === "base64" ? Buffer.from(wire, "base64") : Buffer.from(bs58.decode(wire));
  return bs58.encode(bytes.subarray(1, 65));
}

async function forward(body: string) {
  const upstream = await fetch(VALIDATOR, { method: "POST", headers: { "content-type": "application/json" }, body });
  return { status: upstream.status, text: await upstream.text() };
}

async function rpcProxy(req: Request): Promise<Response> {
  const body = await req.text();
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  const calls: any[] = Array.isArray(parsed) ? parsed : [parsed];
  for (const c of calls) log(rpcLog, { method: c?.method });
  const send = calls.find((c) => c?.method === "sendTransaction");
  const json = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "application/json" } });
  if (!send) {
    const r = await forward(body);
    return json(r.text, r.status);
  }
  const signature = signatureOf(String(send.params?.[0] ?? ""), send.params?.[1]?.encoding);
  const mode: Armed = calls.length === 1 ? armed : null;
  // "drop-all" stays armed for the whole step: rebroadcasts are dropped too.
  if (mode && mode !== "drop-all") armed = null;
  if (mode === "drop" || mode === "drop-all") {
    // Never forward. Answer as an RPC that accepted the transaction and then lost it.
    sends.push({ step: currentStep, signature, mode });
    log(rpcLog, { proxy: mode, signature });
    return Response.json({ jsonrpc: "2.0", id: send.id, result: signature });
  }
  if (mode === "pair") {
    // Hold this send until the next send arrives (at most 15 s). Both then reach the
    // validator together, so both pass preflight before either lands, as two taps
    // in the same slot do on mainnet.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 15_000);
      releasePair = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    releasePair = null;
  } else if (releasePair) {
    releasePair();
  }
  const r = await forward(body);
  if (mode !== "hold") {
    sends.push({ step: currentStep, signature, mode: mode === "pair" ? "pair" : "forward", upstream: r.text.slice(0, 300) });
    return json(r.text, r.status);
  }
  // Forwarded; now hold the reply until the client gives up, or answer 504 after HOLD_MS.
  heldInFlight += 1;
  const start = Date.now();
  let clientGaveUp = false;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HOLD_MS);
    req.signal.addEventListener("abort", () => {
      clientGaveUp = true;
      clearTimeout(timer);
      resolve();
    });
  });
  heldInFlight -= 1;
  const heldMs = Date.now() - start;
  sends.push({ step: currentStep, signature, mode: "hold", heldMs, clientGaveUp, upstream: r.text.slice(0, 300) });
  log(rpcLog, { proxy: "hold-released", signature, heldMs, clientGaveUp });
  return new Response("504 Gateway Timeout", { status: 504 });
}

// ---------------------------------------------------------------- Chain reads (direct to the validator, not counted)
async function rpcCall(method: string, params: unknown[]): Promise<any> {
  const r = await fetch(VALIDATOR, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j: any = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const names: Record<string, string> = { [WSOL]: "WSOL" };
for (const [n, a] of Object.entries(state.wallets)) names[a] = n;
for (const [a, m] of Object.entries(state.mints)) names[a] = m.ticker;
const extraWallets = new Set<string>();

async function snapshot() {
  const out: Record<string, { lamports: string; tokens: Record<string, string>; tokenAccountLamports: Record<string, string> }> = {};
  for (const owner of [...Object.values(state.wallets), ...extraWallets]) {
    const lamports = await rpcCall("getBalance", [owner, { commitment: "confirmed" }]);
    const tokens: Record<string, string> = {};
    const rent: Record<string, string> = {};
    for (const programId of TOKEN_PROGRAMS) {
      const res = await rpcCall("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }]);
      for (const acc of res.value) {
        const info = acc.account.data.parsed.info;
        const key = names[info.mint] ?? info.mint;
        tokens[key] = info.tokenAmount.amount;
        rent[key] = String(acc.account.lamports);
      }
    }
    out[names[owner] ?? owner] = { lamports: String(lamports.value), tokens, tokenAccountLamports: rent };
  }
  return out;
}

async function landed(stepSends: SendRecord[]) {
  if (!stepSends.length) return [];
  // A rebroadcast repeats a signature. Count each landed signature once.
  const sigs = [...new Set(stepSends.map((s) => s.signature))];
  const res = await rpcCall("getSignatureStatuses", [sigs, { searchTransactionHistory: true }]);
  const out: Array<{ signature: string; status: string; err: unknown }> = [];
  const statuses: Array<{ confirmationStatus?: string; err?: unknown } | null> = res.value;
  for (const [i, v] of statuses.entries()) {
    const signature = sigs[i];
    if (signature === undefined) continue;
    out.push({ signature, status: v?.confirmationStatus ?? "not found", err: v?.err ?? null });
    if (!v || v.err) continue;
    // Track every system-owned writable account the landed transaction touched.
    const tx = await rpcCall("getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    for (const k of tx?.transaction?.message?.accountKeys ?? []) {
      if (!k.writable || names[k.pubkey]) continue;
      const info = await rpcCall("getAccountInfo", [k.pubkey, { encoding: "base64" }]);
      if (info?.value?.owner === "11111111111111111111111111111111") extraWallets.add(k.pubkey);
    }
  }
  return out;
}

Bun.serve({ port: 8081, hostname: "127.0.0.1", fetch: telegram, idleTimeout: 60 });
// idleTimeout 0: a held reply must not be cut by the server's own idle timer.
Bun.serve({ port: 8899, hostname: "127.0.0.1", fetch: rpcProxy, idleTimeout: 0 });
Bun.serve({ port: 3001, hostname: "127.0.0.1", fetch: oracle });
Bun.serve({ port: 8082, hostname: "127.0.0.1", fetch: https });
Bun.serve({
  port: 443,
  hostname: "127.0.0.1",
  tls: { cert: readFileSync("/h/harness/certs/leaf.crt", "utf8"), key: readFileSync("/h/harness/certs/leaf.key", "utf8") },
  fetch: https,
});
console.log("[fake] servers up");

// ---------------------------------------------------------------- Script runner
const QUIET_MS = Number(process.env.QUIET_MS ?? 2500);
function push(update: any) {
  update.update_id = world.updateId++;
  queue.push(update);
  for (const w of waiters.splice(0)) w();
}
async function waitQuiet(min = QUIET_MS, maxMs = 40_000) {
  const start = Date.now();
  await Bun.sleep(300);
  while ((heldInFlight > 0 || Date.now() - lastActivity < min) && Date.now() - start < maxMs) await Bun.sleep(200);
}

/** Bot texts (messages, edits, toasts) logged during a step. */
function stepReplies(i: number): string[] {
  const out: string[] = [];
  for (const line of readFileSync(tgLog, "utf8").split("\n")) {
    if (!line) continue;
    const e = JSON.parse(line);
    if (e.step !== i || e.dir !== "call") continue;
    const p = e.payload ?? {};
    if (e.method === "answerCallbackQuery") {
      if (p.text) out.push(`toast: ${p.text}`);
    } else {
      // A media edit (the wallet page buttons) carries its caption inside media.
      const shown = p.text ?? p.caption ?? p.media?.caption;
      if (shown !== undefined) out.push(`${e.method}: ${shown}`);
    }
  }
  return out;
}

async function waitDone(i: number, step: Step) {
  const start = Date.now();
  const maxMs = step.maxMs ?? 40_000;
  const doneWhen = step.doneWhen;
  if (doneWhen) {
    const finals = step.finals ?? 1;
    while (Date.now() - start < maxMs) {
      if (stepReplies(i).filter((t) => doneWhen.test(t)).length >= finals) break;
      await Bun.sleep(500);
    }
  }
  await waitQuiet(step.quietMs, Math.max(5_000, maxMs - (Date.now() - start)));
}

async function waitForBotReady() {
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    const text = readFileSync(tgLog, "utf8");
    if ((text.match(/"method":"setMyCommands"/g) ?? []).length >= 3) break;
    await Bun.sleep(250);
  }
  await waitQuiet(4000);
}

await waitForBotReady();
log(stepLog, { name: "(after setup, before any update)", balances: await snapshot() });
for (const [i, step] of steps.entries()) {
  currentStep = i;
  log(tgLog, { dir: "step", name: step.name });
  const started = Date.now();
  let produced: any;
  try {
    produced = step.make(world);
  } catch (e) {
    log(tgLog, { dir: "step-error", error: String(e) });
  }
  if (!produced) {
    log(tgLog, { dir: "step-skip", reason: "no target" });
    log(stepLog, { name: step.name, skipped: true });
    continue;
  }
  armed = step.arm ?? null;
  const updates = Array.isArray(produced) ? produced : [produced];
  for (const u of updates) {
    if (u.message) world.messages.push(u.message);
    push(u);
  }
  lastActivity = Date.now();
  await waitDone(i, step);
  const armUnused = armed !== null && armed !== "drop-all";
  armed = null;
  const stepSends = sends.filter((s) => s.step === i);
  log(stepLog, {
    name: step.name,
    record: step.record ?? false,
    ms: Date.now() - started,
    replies: stepReplies(i),
    sendTransaction: stepSends.length,
    sends: stepSends,
    armUnused,
    landed: await landed(stepSends),
    balances: await snapshot(),
  });
}
currentStep = steps.length;
log(tgLog, { dir: "done" });
await waitQuiet();
writeFileSync(`${OUT}/DONE`, "done\n");
console.log("[fake] script done");
