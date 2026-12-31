// The bots on the user's phone: each has a Telegram bot, and so a chat, of its
// own (telegram-chat.js). Telegram is asked for messages from here (long
// polling), so nothing on this machine is reachable from outside. Whoever runs
// the bots runs this too: the device agent, or the background service while
// PzzaCode is closed; the bots' lock keeps it to one of them, as Telegram demands.
//
// Two ways to a Telegram bot's token: the user makes one and pastes its token,
// or PzzaCode's manager bot (telegram-relay/) makes one for them. Either way the
// owner is whoever opens the new bot with a one-time code shown on this
// machine; the relay has no say in it. Everyone else is ignored.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./config.js";
import { BOT_TOKEN, createTokenStore, LinkError, telegramCall, TelegramError } from "./telegram-api.js";
import { createChat, UPDATES } from "./telegram-chat.js";

export const RELAY = "https://code-tg.pzza.works";
const PAIR_MS = 15 * 60000;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const sha = (text) => crypto.createHash("sha256").update(text).digest();
/** Shown here and by the manager bot, so the user sees both mean the same connection. */
export const checkWord = (code) => sha(`check:${code}`).toString("hex").slice(0, 4).toUpperCase();

function savedLink(value) {
  if (!isObject(value) || !USERNAME.test(value.username) || !Number.isSafeInteger(value.owner?.id)) return null;
  return {
    username: value.username, owner: { id: value.owner.id, name: String(value.owner.name ?? "").slice(0, 100) },
    offset: Number.isSafeInteger(value.offset) ? value.offset : 0, face: value.face !== false && value.face !== null,
    worn: { name: typeof value.worn?.name === "string" ? value.worn.name : null, picture: typeof value.worn?.picture === "string" ? value.worn.picture : null },
  };
}

export function createLinkStore(file = path.join(STATE_DIR, "telegram.json")) {
  return {
    /** `links` by bot. `crew` is the one link all bots shared before 0.3.31, and the bot it looked like. */
    load() {
      let value;
      try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { links: {}, crew: null }; }
      const crew = savedLink(value);
      if (crew) return { links: {}, crew: { bot: typeof value.face === "string" ? value.face : null, link: crew } };
      return { links: Object.fromEntries(Object.entries(isObject(value?.bots) ? value.bots : {}).map(([bot, item]) => [bot, savedLink(item)]).filter(([, link]) => link)), crew: null };
    },
    save(links) {
      if (!Object.keys(links).length) return fs.rmSync(file, { force: true });
      const next = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(next, JSON.stringify({ version: 2, bots: links }), { mode: 0o600 });
      fs.renameSync(next, file);
    },
  };
}

export function createTelegram({ bots, store = createLinkStore(), tokens = createTokenStore(), call = telegramCall, relay = RELAY, request = fetch, now = Date.now, log = console.error, wait } = {}) {
  /** The bots that are on Telegram, by their id. */
  const chats = new Map();
  /** A connection being made: { bot, way, step, url, check, username, until, abort }. */
  let pairing = null;
  /** Why the last one was not made: { bot, text }. */
  let failure = null;
  let stopped = false;

  const sleep = wait ?? ((ms, signal) => new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done);
  }));
  const keep = () => { try { store.save(Object.fromEntries([...chats].map(([bot, chat]) => [bot, chat.link]))); } catch (error) { log(`PzzaCode agent: could not save the Telegram links (${error.code ?? error.message})`); } };
  const named = (id) => bots.snapshot().bots.find(bot => bot.id === id);
  function open(bot, link, token) {
    const chat = createChat({ botId: bot, link, token, bots, call, sleep, now, log, keep, problem: token ? null : "Its token is no longer in the Keychain. Disconnect it and connect again." });
    chats.set(bot, chat);
    return chat;
  }

  // ---------------------------------------------------------------- connecting

  function endPairing(reason = null) {
    if (reason && pairing) failure = { bot: pairing.bot, text: reason };
    pairing?.abort.abort();
    pairing = null;
  }
  /** One at a time: the manager bot gives a new bot to whatever its user opened last. */
  function openPairing(fields) {
    if (chats.has(fields.bot)) throw new LinkError("This bot is on Telegram already.", 409);
    endPairing();
    failure = null;
    pairing = { until: now() + PAIR_MS, abort: new AbortController(), url: null, check: null, username: null, ...fields };
    return pairing;
  }
  /** Runs a connection to its end; what goes wrong shows in the window. */
  const follow = (current, work) => void work().catch(error => {
    if (pairing === current) endPairing(error instanceof LinkError || error instanceof TelegramError ? error.message : "The connection could not be made. Try again.");
  });

  async function checkedBot(candidate) {
    let me, hook;
    try { [me, hook] = await Promise.all([call(candidate, "getMe"), call(candidate, "getWebhookInfo")]); }
    catch (error) { throw new LinkError(error.code === 401 || error.code === 404 ? "Telegram does not know this token. Copy it again from BotFather." : error.message, error.code ? 400 : 503); }
    if (!USERNAME.test(me?.username ?? "")) throw new LinkError("This bot has no username.");
    const other = [...chats].find(([, chat]) => chat.link.username === me.username)?.[0];
    if (other) throw new LinkError(`@${me.username} already belongs to ${named(other)?.name ?? "another bot"}. Every bot needs one of its own.`, 409);
    if (hook?.url) throw new LinkError("Another service already uses this bot. Make a new one for PzzaCode.", 409);
    return { username: me.username, name: typeof me.first_name === "string" ? me.first_name : null };
  }

  /** The new bot's owner is whoever opens it with the code from this screen. */
  async function awaitOwner(current, candidate, { username, name }) {
    const code = crypto.randomBytes(24).toString("base64url");
    Object.assign(current, { step: "start", username, url: `https://t.me/${username}?start=${code}` });
    const { signal } = current.abort;
    let offset = 0;
    while (pairing === current) {
      if (now() > current.until) throw new LinkError("Nobody pressed Start in time. Try again.");
      let updates;
      try { updates = await call(candidate, "getUpdates", { offset, timeout: 25, allowed_updates: UPDATES }, { signal, timeoutMs: 40000 }); }
      catch (error) {
        if (signal.aborted) return;
        if (error.code === 401 || error.code === 409) throw error;
        await sleep(3000, signal);
        continue;
      }
      for (const { update_id: id, message } of updates) {
        offset = id + 1;
        if (pairing !== current) return;
        const given = /^\/start ([\w-]+)$/.exec(message?.text ?? "")?.[1] ?? "";
        if (message?.chat?.type !== "private" || message.from?.id !== message.chat.id || message.from.is_bot || !crypto.timingSafeEqual(sha(given), sha(code))) continue;
        await tokens.write(current.bot, candidate);
        if (pairing !== current) return void tokens.remove(current.bot);
        const owner = { id: message.from.id, name: [message.from.first_name, message.from.last_name].filter(part => typeof part === "string").join(" ").slice(0, 100) };
        pairing = null;
        // A bot the user made has a name and picture of their choosing already.
        const chat = open(current.bot, { username, owner, offset, face: current.way !== "own", worn: { name, picture: null } }, candidate);
        keep();
        await chat.greet().catch(() => {});
        chat.begin();
        return;
      }
    }
  }

  async function connectOwn(bot, candidate) {
    if (typeof candidate !== "string" || !BOT_TOKEN.test(candidate.trim())) throw new LinkError("That is not a bot token. It looks like 123456789:AAE… and BotFather shows it once the bot is made.");
    const made = await checkedBot(candidate.trim());
    const current = openPairing({ bot, way: "own", step: "start" });
    follow(current, () => awaitOwner(current, candidate.trim(), made));
  }

  const ask = (route, options = {}) => request(`${relay}${route}`, { redirect: "error", ...options });
  async function manager() {
    try {
      const response = await ask("/manager", { signal: AbortSignal.timeout(6000) });
      const value = response.ok ? await response.json() : null;
      return USERNAME.test(value?.username ?? "") ? value.username : null;
    } catch { return null; }
  }

  async function connectManaged(bot) {
    // Telegram and the manager only see the code; the token goes to whoever holds the secret behind it.
    const secret = crypto.randomBytes(32).toString("base64url");
    const code = sha(secret).toString("base64url");
    const headers = { Authorization: `Bearer ${secret}` };
    // The name the manager offers for the new bot. Without it the name is changed once the bot is there.
    const offer = ask("/claim", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: named(bot).name }), signal: AbortSignal.timeout(6000) }).catch(() => {});
    const [username] = await Promise.all([manager(), offer]);
    if (!username) throw new LinkError("One-click connecting is out of reach right now. You can connect a bot of your own instead.", 503);
    const current = openPairing({ bot, way: "managed", step: "create", url: `https://t.me/${username}?start=${code}`, check: checkWord(code) });
    follow(current, async () => {
      while (pairing === current) {
        if (now() > current.until) throw new LinkError("The bot was not made in time. Try again.");
        const { signal } = current.abort;
        const response = await ask("/claim", { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]) }).catch(() => null);
        if (pairing !== current) return;
        if (response?.status !== 200) { await sleep(response?.status === 204 ? 200 : 4000, signal); continue; }
        const given = (await response.json().catch(() => null))?.token;
        if (typeof given !== "string" || !BOT_TOKEN.test(given)) throw new LinkError("The new bot could not be read. Try again.");
        const made = await checkedBot(given);
        void ask("/claim", { method: "DELETE", headers, signal: AbortSignal.timeout(10000) }).catch(() => {});
        return awaitOwner(current, given, made);
      }
    });
  }

  async function connect({ bot, token }) {
    if (!named(bot)) throw new LinkError("That bot is no longer there.", 404);
    if (chats.has(bot)) throw new LinkError("This bot is on Telegram already.", 409);
    await (token === undefined ? connectManaged(bot) : connectOwn(bot, token));
  }

  async function disconnect({ bot }) {
    if (pairing?.bot === bot) endPairing();
    if (failure?.bot === bot) failure = null;
    const chat = chats.get(bot);
    if (!chat) return;
    chats.delete(bot);
    keep();
    await tokens.remove(bot);
    await chat.disconnect("Disconnected from PzzaCode. Connect again under Bots whenever you like.");
  }

  const chatOf = (bot) => { const chat = chats.get(bot); if (!chat) throw new LinkError("Connect this bot to Telegram first.", 409); return chat; };

  // ---------------------------------------------------------------- requests

  /** The bots on Telegram, the one being connected, and why the last one was not. */
  function status() {
    const { bot, way, step, url, check, username } = pairing ?? {};
    return { bots: [...chats.values()].map(chat => chat.status()), pairing: pairing && { bot, way, step, url, check, username }, failure };
  }
  const handlers = {
    "/telegram/connect": connect,
    "/telegram/cancel": async () => { endPairing(); failure = null; },
    "/telegram/disconnect": disconnect,
    "/telegram/face": ({ bot, on }) => { if (typeof on !== "boolean") throw new LinkError("Invalid request."); chatOf(bot).pickFace(on); },
    "/telegram/wear": ({ bot, picture, photo }) => chatOf(bot).wearFace({ picture, photo }),
  };
  async function router(req, res, url, json) {
    if (url.pathname === "/telegram") {
      if (req.method !== "GET") json(res, 405, { error: "Use GET." });
      else json(res, 200, { ...status(), ...(url.searchParams.has("ways") ? { managed: await manager() !== null } : {}) });
      return true;
    }
    if (!Object.hasOwn(handlers, url.pathname)) return false;
    if (req.method !== "POST") { json(res, 405, { error: "Use POST." }); return true; }
    const { readBody } = await import("./http.js");
    try {
      const body = await readBody(req);
      if (!isObject(body)) throw new LinkError("Invalid request.");
      await handlers[url.pathname](body);
      json(res, 200, status());
    } catch (error) { json(res, error.status ?? 503, { error: error instanceof Error ? error.message : "Telegram is unavailable right now." }); }
    return true;
  }


  return {
    router, status, connect, disconnect, handle: (route, body) => handlers[route](body),
    news: (item) => chats.get(item.botId)?.news(item),
    /** Whether there is a phone to listen to, so the background service stays. */
    listening: () => [...chats.values()].some(chat => chat.listening()),
    async start() {
      const { links, crew } = store.load();
      for (const [bot, link] of Object.entries(links)) open(bot, link, await tokens.read(bot));
      // The chat all bots shared goes on as that of the bot it looked like.
      const heir = crew && (named(crew.bot) ?? bots.snapshot().bots[0]);
      if (heir) {
        // Without its token (a locked Keychain) all stays as it was, for the next start.
        try {
          const token = await tokens.read(null);
          if (!token) throw new Error("its token could not be read");
          await tokens.write(heir.id, token);
          open(heir.id, crew.link, token);
          keep();
          await tokens.remove(null);
        } catch (error) { log(`PzzaCode agent: the Telegram chat was not handed to ${heir.name} (${error.message})`); }
      }
      if (stopped) return;
      for (const [bot, chat] of chats) if (named(bot)) chat.begin();
    },
    /** Lets the orders under way and news already waiting go out, within reason. */
    async stop(limitMs = 3000) {
      endPairing();
      let limit;
      const late = new Promise(resolve => { limit = setTimeout(resolve, limitMs); });
      await Promise.all([...chats.values()].map(chat => chat.stop(late)));
      stopped = true;
      clearTimeout(limit);
    },
  };
}
