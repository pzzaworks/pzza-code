// PzzaCode's manager bot. A user who connects Telegram opens it with a code,
// it offers them a bot of their own (Telegram's managed bots), and the token of
// that bot goes to the one PzzaCode that holds the secret behind the code.
//
//   PzzaCode  -> secret (random), code = sha256(secret)
//   PzzaCode  -> POST /claim with the secret and the name to offer for the bot
//   user      -> t.me/<manager>?start=<code>, makes the bot
//   PzzaCode  -> GET /claim with the secret, answered with the token
//   PzzaCode  -> DELETE /claim, and the token is gone here
//
// Nothing is written down: claims live in memory for minutes, and neither a
// token nor a code is ever logged. No message of the user's bots passes here.
import crypto from "node:crypto";
import http from "node:http";

const API = "https://api.telegram.org";
const CLAIM_MS = 15 * 60000;
const HOLD_MS = 25000;
const CLAIMS_MAX = 5000, WAITERS_MAX = 500;
const NAME_MAX = 64, USERNAME_MAX = 32, BODY_MAX = 1024;
const CODE = /^[A-Za-z0-9_-]{43}$/;

const codeOf = (secret) => crypto.createHash("sha256").update(secret).digest("base64url");
const checkWord = (code) => crypto.createHash("sha256").update(`check:${code}`).digest("hex").slice(0, 4).toUpperCase();

/** The name to offer for a new bot, or null. */
function offeredName(body) {
  let value;
  try { value = JSON.parse(body)?.name; } catch { return null; }
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, NAME_MAX).trim() || null : null;
}
/** A free username that starts with the name: Telegram wants a letter first and "bot" at the end. */
function usernameFor(name) {
  const end = `_${crypto.randomBytes(4).toString("hex")}_bot`;
  const start = name.normalize("NFKD").toLowerCase().replace(/\p{M}+/gu, "").replace(/[^a-z0-9]+/g, "_").replace(/^[_0-9]+/, "").slice(0, USERNAME_MAX - end.length).replace(/_+$/, "");
  return `${start || "pzzacode"}${end}`;
}

export function createRelay({ token, request = fetch, now = Date.now, log = console.error, holdMs = HOLD_MS }) {
  /** code -> { userId, token, until } */
  const claims = new Map();
  /** code -> { name, until }: what its PzzaCode calls the bot */
  const names = new Map();
  /** code -> the answers waiting for its token */
  const waiters = new Map();
  let waiting = 0;
  let username = null;
  let stopped = false;
  const abort = new AbortController();

  async function call(method, params = {}, timeoutMs = 15000) {
    let value;
    try {
      const response = await request(`${API}/bot${token}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params), redirect: "error",
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]),
      });
      value = await response.json();
    } catch { throw new Error(`${method}: Telegram could not be reached`); }
    if (value?.ok === true) return value.result;
    throw new Error(`${method}: ${value?.error_code ?? "no answer"}`);
  }
  const say = (chat, text, markup) => call("sendMessage", { chat_id: chat, text, ...(markup ? { reply_markup: markup } : {}) });

  function sweep() {
    for (const [code, claim] of claims) if (claim.until < now()) claims.delete(code);
    for (const [code, offer] of names) if (offer.until < now()) names.delete(code);
  }

  async function opened(message, code) {
    sweep();
    if (!CODE.test(code)) return say(message.chat.id, "I make the Telegram bot that PzzaCode uses to reach you. Open PzzaCode, go to Bots and choose Connect Telegram.");
    const known = claims.get(code);
    // A code belongs to the first who opens it.
    if (known && known.userId !== message.from.id) return;
    if (!known && claims.size >= CLAIMS_MAX) return say(message.chat.id, "Too many people are connecting right now. Try again in a few minutes.");
    // One connection at a time per person, or a new bot could go to the wrong one.
    for (const [other, claim] of claims) if (claim.userId === message.from.id && other !== code) claims.delete(other);
    if (!known) claims.set(code, { userId: message.from.id, token: null, until: now() + CLAIM_MS });
    const name = names.get(code)?.name ?? "PzzaCode";
    await say(message.chat.id, `This connects PzzaCode on your computer. Go on only if PzzaCode shows ${checkWord(code)}.\n\nTap the button below and create the bot. Its name is filled in already.`, {
      keyboard: [[{ text: `Create ${name}`, request_managed_bot: { request_id: 1, suggested_name: name, suggested_username: usernameFor(name) } }]],
      resize_keyboard: true, one_time_keyboard: true,
    });
  }

  async function created(message) {
    const bot = message.managed_bot_created?.bot;
    const claim = [...claims].find(([, item]) => item.userId === message.from.id && !item.token && item.until >= now());
    if (!Number.isSafeInteger(bot?.id)) return;
    if (!claim) return say(message.chat.id, "PzzaCode stopped waiting for this bot. Choose Connect Telegram there again.", { remove_keyboard: true });
    let given;
    try {
      // Nobody but its owner can write to the bot.
      await call("setManagedBotAccessSettings", { user_id: bot.id, is_access_restricted: true });
      given = await call("getManagedBotToken", { user_id: bot.id });
    } catch (error) {
      await say(message.chat.id, "Telegram did not hand over the new bot. Choose Connect Telegram in PzzaCode again.", { remove_keyboard: true });
      throw error;
    }
    const [code, item] = claim;
    if (claims.get(code) !== item) return;
    item.token = given;
    for (const answer of waiters.get(code) ?? []) answer();
    await say(message.chat.id, "Your bot is ready. Back to PzzaCode: it now shows how to open the new bot and press Start.", { remove_keyboard: true });
  }

  async function onUpdate({ message }) {
    if (message?.chat?.type !== "private" || !message.from || message.from.is_bot) return;
    if (message.managed_bot_created) return created(message);
    const start = /^\/start(?: (\S+))?$/.exec(message.text ?? "");
    // What waited here while the relay was down is too old to act on.
    if (start && message.date * 1000 > now() - CLAIM_MS) await opened(message, start[1] ?? "");
  }

  async function start() {
    const pause = (ms) => new Promise(resolve => { const timer = setTimeout(resolve, ms); abort.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
    let offset = 0;
    while (!stopped) {
      try {
        if (!username) {
          let me = await call("getMe");
          if (!me.can_manage_bots) {
            // The right to make bots for others is a setting the bot can turn on itself.
            await call("setMySettings", { can_manage_bots: true }).catch(error => log(error.message));
            me = await call("getMe");
          }
          if (!me.can_manage_bots) { log("Turn on Bot Management Mode for this bot in BotFather."); await pause(30000); continue; }
          username = me.username;
        }
        const updates = await call("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] }, 65000);
        for (const update of updates) {
          offset = update.update_id + 1;
          await onUpdate(update).catch(error => log(error.message));
        }
      } catch (error) {
        if (stopped) return;
        log(error.message);
        await pause(5000);
      }
    }
  }

  // ---------------------------------------------------------------- PzzaCode's side

  function answer(res, status, value) {
    res.writeHead(status, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(value ? { "Content-Type": "application/json" } : {}) });
    res.end(value ? JSON.stringify(value) : undefined);
  }

  /** Keeps the name for the moment its code is opened. */
  function offer(req, res, code) {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; if (body.length > BODY_MAX) req.destroy(); });
    req.on("error", () => {});
    req.on("end", () => {
      const name = offeredName(body);
      if (!name) return answer(res, 400, { error: "Give a name." });
      sweep();
      if (names.size >= CLAIMS_MAX) return answer(res, 503, { error: "busy" });
      names.set(code, { name, until: now() + CLAIM_MS });
      answer(res, 204);
    });
  }

  function claim(req, res) {
    const secret = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    if (!secret) return answer(res, 401, { error: "unauthorized" });
    const code = codeOf(secret);
    if (req.method === "POST") return offer(req, res, code);
    if (req.method === "DELETE") { claims.delete(code); names.delete(code); return answer(res, 204); }
    if (req.method !== "GET") return answer(res, 405, { error: "Use GET, POST or DELETE." });
    sweep();
    const ready = claims.get(code)?.token;
    if (ready) return answer(res, 200, { token: ready });
    if (waiting >= WAITERS_MAX) return answer(res, 503, { error: "busy" });
    waiting++;
    const list = waiters.get(code) ?? new Set();
    waiters.set(code, list);
    let open = true;
    const done = (reply) => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      waiting--;
      list.delete(wake);
      if (!list.size && waiters.get(code) === list) waiters.delete(code);
      if (reply) { const given = claims.get(code)?.token; answer(res, given ? 200 : 204, given ? { token: given } : undefined); }
    };
    const wake = () => done(true);
    const timer = setTimeout(wake, holdMs);
    list.add(wake);
    res.on("close", () => done(false));
  }

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://relay");
    if (pathname === "/claim") return claim(req, res);
    if (req.method !== "GET") return answer(res, 405, { error: "Use GET." });
    if (pathname === "/health") return answer(res, 200, { ok: true });
    if (pathname === "/manager") return username ? answer(res, 200, { username }) : answer(res, 503, { error: "not ready" });
    return answer(res, 404, { error: "not found" });
  });
  server.requestTimeout = 60000;

  return { server, start, onUpdate, stop: () => { stopped = true; abort.abort(); server.close(); server.closeAllConnections(); } };
}
