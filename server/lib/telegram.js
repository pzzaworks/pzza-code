// The bots on the user's phone: a Telegram bot of their own takes orders and
// brings back news. It is asked for messages from here (long polling), so
// nothing on this machine is reachable from outside. Whoever runs the bots
// runs this too: the device agent, or the background service while PzzaCode is
// closed; the bots' lock keeps it to one of them, as Telegram demands.
//
// Two ways to the bot's token: the user makes a bot and pastes its token, or
// PzzaCode's manager bot (telegram-relay/) makes one for them. Either way the
// owner is whoever opens the new bot with a one-time code shown on this
// machine; the relay has no say in it. Everyone else is ignored.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./config.js";
import { agentReply } from "./agent-last-words.js";
import { pictureOf } from "./bot-mascots.js";
import { sessionAgent } from "./session-agents.js";
import { BOT_TOKEN, createTokenStore, telegramCall, TelegramError } from "./telegram-api.js";
import { cut, foldHtml, html, questionHtml, replyHtml } from "./telegram-text.js";

export const RELAY = "https://code-tg.pzza.works";
const POLL_S = 50;
const PAIR_MS = 15 * 60000;
/** An order to stop or pause that waited longer than this no longer means what runs now. */
const STALE_MS = 10 * 60000;
const REPLY_MAX = 3200, QUESTION_MAX = 1800, BEFORE_MAX = 1200, OUTPUT_MAX = 3500, LABEL_MAX = 60;
const REMEMBERED = 60, OUTBOX = 50;
const UPDATES = ["message", "callback_query"];
/** A JPEG of the size the window draws, with room to spare. */
const PHOTO_MAX = 1024 * 1024, NAME_MAX = 64;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const COMMANDS = [
  ["bots", "Who is doing what"], ["stop", "Stop what a bot is doing"], ["screen", "What a bot's session shows"],
  ["pause", "Hold a bot's schedule"], ["resume", "Let its schedule go on"], ["help", "How to give orders"],
].map(([command, description]) => ({ command, description }));

class LinkError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const cutStart = (text, max) => (text.length > max ? `…${text.slice(1 - max)}` : text);
const fold = (text) => text.toLocaleLowerCase("en").replace(/i\u0307/g, "i");
const button = (text, data) => ({ text: cut(text, LABEL_MAX), callback_data: data });
const keyboard = (rows) => ({ inline_keyboard: rows });
const sha = (text) => crypto.createHash("sha256").update(text).digest();
/** Shown here and by the manager bot, so the user sees both mean the same connection. */
export const checkWord = (code) => sha(`check:${code}`).toString("hex").slice(0, 4).toUpperCase();

export function createLinkStore(file = path.join(STATE_DIR, "telegram.json")) {
  return {
    load() {
      try {
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!isObject(value) || !USERNAME.test(value.username) || !Number.isSafeInteger(value.owner?.id)) return null;
        return {
          username: value.username, owner: { id: value.owner.id, name: String(value.owner.name ?? "").slice(0, 100) },
          offset: Number.isSafeInteger(value.offset) ? value.offset : 0, talk: typeof value.talk === "string" ? value.talk : null,
          face: value.face === null || typeof value.face === "string" ? value.face : undefined,
          worn: { name: typeof value.worn?.name === "string" ? value.worn.name : null, picture: typeof value.worn?.picture === "string" ? value.worn.picture : null },
          about: Array.isArray(value.about) ? value.about.filter(item => Array.isArray(item) && item.length === 2).slice(-REMEMBERED) : [],
        };
      } catch { return null; }
    },
    save(link) {
      if (!link) return fs.rmSync(file, { force: true });
      const next = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(next, JSON.stringify(link), { mode: 0o600 });
      fs.renameSync(next, file);
    },
  };
}

export function createTelegram({ bots, store = createLinkStore(), tokens = createTokenStore(), call = telegramCall, relay = RELAY, request = fetch, now = Date.now, log = console.error, wait } = {}) {
  let link = null;
  let token = null;
  let problem = null;
  /** A connection being made: { way, step, url, check, username, until, abort }. */
  let pairing = null;
  let stopped = false;
  let listening = null;
  let abort = new AbortController();
  const outbox = [];
  let sending = null;

  const sleep = wait ?? ((ms, signal) => new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done);
  }));
  const keep = () => { try { store.save(link); } catch (error) { log(`PzzaCode agent: could not save the Telegram link (${error.code ?? error.message})`); } };

  // ---------------------------------------------------------------- sending

  /** `about` is the bot a message is on, so a reply to it reaches that bot. */
  async function send(text, { buttons, about, replyTo } = {}) {
    const sent = await call(token, "sendMessage", {
      chat_id: link.owner.id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
      ...(buttons ? { reply_markup: keyboard(buttons) } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
    if (about && link && Number.isSafeInteger(sent?.message_id)) { link.about = [...link.about, [sent.message_id, about]].slice(-REMEMBERED); keep(); }
    return sent;
  }

  /** News waits here while Telegram is out of reach. */
  function flush() {
    sending ??= (async () => {
      for (let tries = 0; outbox.length && link && !stopped;) {
        try { await outbox[0](); outbox.shift(); tries = 0; }
        catch (error) {
          // Refused for good, not a matter of time: trying again cannot help.
          if (!(error instanceof TelegramError) || (error.code >= 400 && error.code < 500 && error.code !== 429)) { outbox.shift(); log(`PzzaCode agent: a Telegram message was not sent (${error.message})`); continue; }
          await sleep(error.retryAfter ? error.retryAfter * 1000 : Math.min(60000, 2000 * 2 ** tries++), abort.signal);
        }
      }
    })().finally(() => { sending = null; });
    return sending;
  }

  /** What bots.js reports: a run that ended, or one that stopped to ask. */
  function news(item) {
    if (!link || !token || stopped) return;
    outbox.push(() => tell(item));
    if (outbox.length > OUTBOX) outbox.shift();
    void flush();
  }

  async function tell({ bot, botId, runId, agent, state, note, prompt, tail }) {
    const name = `<b>${html(bot)}</b>`;
    if (state === "waiting") return askOwner(name, botId, note);
    const reply = replyHtml(agentReply(tail ?? [], agent), REPLY_MAX);
    const order = `<i>${html(cut(prompt.replace(/\s+/g, " "), 160))}</i>`;
    const body = state === "done" ? reply || "It finished without a closing word." : note ? html(note) : reply || "It stopped before the job was done.";
    await send(`${name} ${state === "done" ? "is done" : "could not finish"}\n${order}\n\n${body}`, {
      about: botId, buttons: tail?.length ? [[button("Full output", `o:${runId}`)]] : undefined,
    });
  }

  async function askOwner(name, botId, note) {
    const asked = await bots.question(botId).catch(() => undefined);
    // Answered at the machine before this got out.
    if (asked === undefined) return;
    if (!asked) {
      return send(`${name} needs you\n${html(note ?? "It stopped to ask something.")}\n\nThis one cannot be answered with a tap. Open its session in PzzaCode.`, { about: botId, buttons: [[button("Show its screen", `c:${botId}`)]] });
    }
    // What the bot said before it asks is there to unfold, apart from the question.
    const before = asked.said.filter(block => !block.fixed).map(block => block.text).join("\n\n");
    await send(`${name} needs you\n\n${questionHtml(asked.text, QUESTION_MAX) || html(note ?? "It stopped to ask something.")}${before ? `\n\n${foldHtml(html(cut(before, BEFORE_MAX)))}` : ""}`, {
      about: botId, buttons: asked.options.map((option, index) => [button(option, `q:${botId}:${asked.mark}:${index}`)]),
    });
  }

  // ---------------------------------------------------------------- orders

  const list = () => bots.snapshot().bots;
  const runs = () => bots.snapshot().runs;
  const working = () => runs().filter(run => ["starting", "working", "waiting"].includes(run.state));
  const named = (id) => list().find(bot => bot.id === id);
  const clock = (at) => new Date(at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  /** The bot a text starts with the name of, and what follows it. */
  function addressed(text) {
    const said = text.replace(/^@/, "");
    for (const bot of [...list()].sort((a, b) => b.name.length - a.name.length)) {
      if (!fold(said).startsWith(fold(bot.name))) continue;
      const rest = said.slice(bot.name.length);
      if (!rest || /^[\s,:;.!-]/.test(rest)) return { bot, order: rest.replace(/^[\s,:;.!-]+/, "").trim() };
    }
    return null;
  }

  async function overview() {
    const { bots: all, runs: allRuns, jobs } = bots.snapshot();
    if (!all.length) return send("You have no bots yet. Make one in PzzaCode, under Bots.");
    const lines = all.map(bot => {
      const run = allRuns.find(item => item.botId === bot.id && ["starting", "working", "waiting"].includes(item.state));
      const queued = allRuns.filter(item => item.botId === bot.id && item.state === "queued").length;
      const next = jobs.filter(job => job.botId === bot.id && job.nextAt !== null).sort((a, b) => a.nextAt - b.nextAt)[0];
      const doing = run ? `${run.state === "waiting" ? "needs you" : "working"}: ${cut(run.prompt.replace(/\s+/g, " "), 90)}` : bot.paused ? "schedule on hold" : next ? `free, next job ${clock(next.nextAt)}` : "free";
      return `<b>${html(bot.name)}</b> (${html(sessionAgent(bot.agent.id)?.label ?? bot.agent.id)})\n${html(doing)}${queued ? `, ${queued} more waiting` : ""}`;
    });
    const picks = all.slice(0, 24).map(bot => button(bot.name, `t:${bot.id}`));
    const rows = [];
    for (let at = 0; at < picks.length; at += 2) rows.push(picks.slice(at, at + 2));
    await send(`${cut(lines.join("\n\n"), OUTPUT_MAX)}\n\nTap one to give it orders.`, { buttons: rows });
  }

  const help = () => {
    const example = list()[0]?.name ?? "Nightwatch";
    return send(`Start with a bot's name to give it an order:\n<code>${html(example)}, run the tests and fix what fails</code>\n\nReply to a bot's message to answer that bot. You hear back when it is done, when it fails and when it needs you.\n\n${COMMANDS.filter(item => item.command !== "help").map(item => `/${item.command}: ${item.description.toLowerCase()}`).join("\n")}`);
  };

  async function order(bot, prompt, replyTo, sentAt) {
    link.talk = bot.id;
    keep();
    if (!prompt) return send(`What should <b>${html(bot.name)}</b> do?`, { about: bot.id });
    const busy = working().find(run => run.botId === bot.id);
    const { runId } = await bots.handle("/bots/ask", { id: bot.id, prompt });
    const late = now() - sentAt > STALE_MS ? " This machine was out of reach until now." : "";
    const state = busy?.state === "waiting" ? "waits for an answer first, then does this." : busy ? "does this next." : "is on it.";
    await send(`<b>${html(bot.name)}</b> ${state}${late}`, { about: bot.id, replyTo, buttons: [[button(busy ? "Take it back" : "Stop", `s:${runId}`)]] });
  }

  async function screen(bot) {
    const { lines } = await bots.handle("/bots/screen", { id: bot.id });
    const text = lines.join("\n").trim();
    await send(text ? `<b>${html(bot.name)}</b>\n<pre>${html(cutStart(text, OUTPUT_MAX))}</pre>` : `<b>${html(bot.name)}</b> has no session yet.`, { about: bot.id });
  }

  async function stopRun(run) {
    await bots.handle("/bots/stop", { id: run.id });
    await send(`Stopped <b>${html(named(run.botId)?.name ?? "it")}</b>.`, { about: run.botId });
  }

  const BOT_COMMANDS = {
    stop: { choices: () => working().map(run => named(run.botId)).filter(Boolean), none: "Nobody is working right now.", ask: "Stop which one?", data: (bot) => `s:${working().find(run => run.botId === bot.id)?.id}`,
      act: async (bot) => { const run = working().find(item => item.botId === bot.id); if (run) await stopRun(run); else await send(`<b>${html(bot.name)}</b> is not doing anything.`); } },
    screen: { choices: () => list().filter(bot => bot.session), none: "No bot has a session yet.", ask: "Whose screen?", data: (bot) => `c:${bot.id}`, act: screen },
    pause: { choices: () => list().filter(bot => !bot.paused), none: "Every schedule is already on hold.", ask: "Hold whose schedule?", data: (bot) => `p:${bot.id}`, act: (bot) => pause(bot, true) },
    resume: { choices: () => list().filter(bot => bot.paused), none: "No schedule is on hold.", ask: "Whose schedule goes on?", data: (bot) => `r:${bot.id}`, act: (bot) => pause(bot, false) },
  };
  async function pause(bot, paused) {
    bots.handle("/bots/pause", { id: bot.id, paused });
    await send(paused ? `<b>${html(bot.name)}</b> takes no scheduled jobs until you resume it. What you ask for still runs.` : `<b>${html(bot.name)}</b> is back on its schedule.`, { about: bot.id });
  }

  async function command(name, rest, sentAt) {
    if (name === "bots") return overview();
    const entry = Object.hasOwn(BOT_COMMANDS, name) ? BOT_COMMANDS[name] : null;
    if (!entry) return help();
    if (name !== "screen" && now() - sentAt > STALE_MS) return send(`That /${name} is from ${html(clock(sentAt))}, when this machine was out of reach, so nothing was done. Send it again if you still want it.`);
    if (rest) {
      const found = addressed(rest);
      return found ? entry.act(found.bot) : send(`There is no bot called ${html(cut(rest, 40))}.`);
    }
    const choices = entry.choices();
    if (!choices.length) return send(entry.none);
    if (choices.length === 1) return entry.act(choices[0]);
    return send(entry.ask, { buttons: choices.slice(0, 40).map(bot => [button(bot.name, entry.data(bot))]) });
  }

  async function onMessage(message) {
    const sentAt = message.date * 1000;
    const text = typeof message.text === "string" ? message.text.trim() : "";
    if (!text) return send("I can only pass on text.");
    // Telegram's own commands; "Nightwatch, /compact" is how an agent gets one.
    const slash = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]+))?$/i.exec(text);
    if (slash) return command(slash[1].toLowerCase(), slash[2]?.trim() ?? "", sentAt);
    const all = list();
    if (!all.length) return overview();
    const direct = addressed(text);
    if (direct) return order(direct.bot, direct.order, message.message_id, sentAt);
    const replied = link.about.find(([id]) => id === message.reply_to_message?.message_id)?.[1];
    const bot = named(replied) ?? (all.length === 1 ? all[0] : named(link.talk));
    if (bot) return order(bot, text, message.message_id, sentAt);
    // The order stays in the message this one answers, so nothing is kept meanwhile.
    return send("Who should do this?", { replyTo: message.message_id, buttons: all.slice(0, 40).map(item => [button(item.name, `k:${item.id}`)]) });
  }

  /** The question itself says how it was answered, in place of its buttons. */
  async function noteAnswer(message, bot, answer) {
    const note = `You answered: ${answer}`;
    const edited = typeof message?.text === "string" && await call(token, "editMessageText", {
      chat_id: link.owner.id, message_id: message.message_id, text: `${message.text}\n\n${note}`, link_preview_options: { is_disabled: true },
      entities: [...(Array.isArray(message.entities) ? message.entities : []), { type: "bold", offset: message.text.length + 2, length: note.length }],
    }).then(() => true, () => false);
    if (!edited) await send(`<b>${html(bot.name)}</b> has your answer: ${html(answer)}`, { about: bot.id });
  }

  async function onButton(query) {
    let said;
    const [kind, id, mark, index] = String(query.data ?? "").split(":");
    const clear = () => call(token, "editMessageReplyMarkup", { chat_id: link.owner.id, message_id: query.message?.message_id }).catch(() => {});
    try {
      const bot = named(id);
      const run = runs().find(item => item.id === id);
      if (kind === "s" && run) { if (run.endedAt === null) await stopRun(run); else said = "It has already ended."; await clear(); }
      else if (kind === "o" && run) await send(`<pre>${html(cutStart(bots.outputOf(run.id).join("\n").trim(), OUTPUT_MAX))}</pre>`, { about: run.botId });
      else if (!bot) said = "That is no longer there.";
      else if (kind === "q") {
        let answer;
        try { answer = cut(await bots.answer(id, mark, Number(index)), 180); }
        catch (error) { await clear(); throw error; }
        said = `Answered: ${answer}`;
        await noteAnswer(query.message, bot, answer);
      } else if (kind === "t") await order(bot, "", undefined, now());
      else if (kind === "c") await screen(bot);
      else if (kind === "p" || kind === "r") { await pause(bot, kind === "p"); await clear(); }
      else if (kind === "k") {
        const asked = query.message?.reply_to_message;
        if (typeof asked?.text === "string") { await clear(); await order(bot, asked.text.trim(), asked.message_id, now()); } else said = "Send it again, starting with the bot's name.";
      }
    } catch (error) { said = cut(error.message, 190); }
    await call(token, "answerCallbackQuery", { callback_query_id: query.id, ...(said ? { text: said } : {}) }).catch(() => {});
  }

  /** Only the owner, only in their private chat with the bot. */
  async function onUpdate(update) {
    const query = isObject(update.callback_query) ? update.callback_query : null;
    const message = query ? query.message : update.message;
    const from = (query ?? message)?.from;
    if (!isObject(message) || message.chat?.type !== "private" || message.chat.id !== link.owner.id || from?.id !== link.owner.id) return;
    try { await (query ? onButton(query) : onMessage(message)); }
    catch (error) { if (link && !(error instanceof TelegramError)) await send(html(cut(error.message, 500))).catch(() => {}); }
  }

  // ---------------------------------------------------------------- listening

  async function listen() {
    for (let tries = 0; !stopped && link && token;) {
      const { signal } = abort;
      try {
        const updates = await call(token, "getUpdates", { offset: link.offset, timeout: POLL_S, allowed_updates: UPDATES }, { signal, timeoutMs: (POLL_S + 15) * 1000 });
        problem = null;
        tries = 0;
        for (const update of updates) {
          if (stopped || !link) return;
          // Kept first: an order cut short is not given twice.
          link.offset = update.update_id + 1;
          keep();
          await onUpdate(update);
        }
      } catch (error) {
        if (signal.aborted) continue;
        if (error.code === 401 || error.code === 404) { problem = "Telegram no longer accepts this bot's token. Disconnect it and connect again."; return; }
        problem = error.code === 409 ? "Something else is reading this bot's messages. Use a bot that only PzzaCode uses." : "Telegram is out of reach. Trying again.";
        await sleep(error.retryAfter ? error.retryAfter * 1000 : Math.min(60000, 2000 * 2 ** tries++), signal);
      }
    }
  }
  function begin() { listening ??= listen().finally(() => { listening = null; }); }

  // ---------------------------------------------------------------- connecting

  function endPairing(reason = null) {
    pairing?.abort.abort();
    pairing = null;
    if (reason) problem = reason;
  }
  function openPairing(fields) {
    if (link) throw new LinkError("Disconnect the current bot first.", 409);
    endPairing();
    problem = null;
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
    if (hook?.url) throw new LinkError("Another service already uses this bot. Make a new one for PzzaCode.", 409);
    return me.username;
  }

  /** The new bot's owner is whoever opens it with the code from this screen. */
  async function awaitOwner(current, candidate, username) {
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
        await tokens.write(candidate);
        if (pairing !== current) return void tokens.remove();
        const owner = { id: message.from.id, name: [message.from.first_name, message.from.last_name].filter(part => typeof part === "string").join(" ").slice(0, 100) };
        pairing = null;
        token = candidate;
        // A bot the user made has a name and picture of their choosing already.
        link = { username, owner, offset, talk: null, about: [], face: current.way === "own" ? null : undefined, worn: { name: null, picture: null } };
        keep();
        await call(token, "setMyCommands", { commands: COMMANDS }).catch(() => {});
        await help().catch(() => {});
        begin();
        return;
      }
    }
  }

  async function connectOwn(candidate) {
    if (typeof candidate !== "string" || !BOT_TOKEN.test(candidate.trim())) throw new LinkError("That is not a bot token. It looks like 123456789:AAE… and BotFather shows it once the bot is made.");
    if (link) throw new LinkError("Disconnect the current bot first.", 409);
    const username = await checkedBot(candidate.trim());
    const current = openPairing({ way: "own", step: "start" });
    follow(current, () => awaitOwner(current, candidate.trim(), username));
  }

  const ask = (route, options = {}) => request(`${relay}${route}`, { redirect: "error", ...options });
  async function manager() {
    try {
      const response = await ask("/manager", { signal: AbortSignal.timeout(6000) });
      const value = response.ok ? await response.json() : null;
      return USERNAME.test(value?.username ?? "") ? value.username : null;
    } catch { return null; }
  }

  async function connectManaged() {
    if (link) throw new LinkError("Disconnect the current bot first.", 409);
    const username = await manager();
    if (!username) throw new LinkError("One-click connecting is out of reach right now. You can connect a bot of your own instead.", 503);
    // Telegram and the manager only see the code; the token goes to whoever holds the secret behind it.
    const secret = crypto.randomBytes(32).toString("base64url");
    const code = sha(secret).toString("base64url");
    const current = openPairing({ way: "managed", step: "create", url: `https://t.me/${username}?start=${code}`, check: checkWord(code) });
    const headers = { Authorization: `Bearer ${secret}` };
    follow(current, async () => {
      while (pairing === current) {
        if (now() > current.until) throw new LinkError("The bot was not made in time. Try again.");
        const { signal } = current.abort;
        const response = await ask("/claim", { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]) }).catch(() => null);
        if (pairing !== current) return;
        if (response?.status !== 200) { await sleep(response?.status === 204 ? 200 : 4000, signal); continue; }
        const given = (await response.json().catch(() => null))?.token;
        if (typeof given !== "string" || !BOT_TOKEN.test(given)) throw new LinkError("The new bot could not be read. Try again.");
        const name = await checkedBot(given);
        void ask("/claim", { method: "DELETE", headers, signal: AbortSignal.timeout(10000) }).catch(() => {});
        return awaitOwner(current, given, name);
      }
    });
  }

  async function disconnect() {
    endPairing();
    const old = token, chat = link?.owner.id;
    link = null;
    token = null;
    problem = null;
    outbox.length = 0;
    abort.abort();
    abort = new AbortController();
    keep();
    await tokens.remove();
    if (old && chat) await call(old, "sendMessage", { chat_id: chat, text: "Disconnected from PzzaCode. Connect again under Bots whenever you like." }, { timeoutMs: 5000 }).catch(() => {});
  }

  // ---------------------------------------------------------------- its looks

  /** The bot whose name and picture the Telegram bot has: the one picked, else the first. Null when it keeps its own. */
  const wearing = () => (link.face === null ? null : named(link.face) ?? list()[0] ?? null);
  function face() {
    const bot = wearing();
    return { bot: bot?.id ?? null, done: !bot || (link.worn?.name === cut(bot.name, NAME_MAX) && link.worn.picture === pictureOf(bot)) };
  }
  function pickFace({ bot }) {
    if (!link) throw new LinkError("Connect Telegram first.", 409);
    if (bot !== null && !named(bot)) throw new LinkError("That bot is no longer there.", 404);
    link.face = bot;
    keep();
  }
  /** The window draws the picture, since the mascots are drawn there; what is already right is not sent again. */
  async function wearFace({ bot: id, picture, photo }) {
    const mine = link;
    if (!mine || !token) throw new LinkError("Connect Telegram first.", 409);
    const bot = wearing();
    // Something else was picked meanwhile; the window asks again.
    if (!bot || bot.id !== id || pictureOf(bot) !== picture) return;
    const bytes = typeof photo === "string" && photo.length < PHOTO_MAX * 1.4 ? Buffer.from(photo, "base64") : Buffer.alloc(0);
    if (bytes.length > PHOTO_MAX || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) throw new LinkError("That is not a JPEG picture.");
    const name = cut(bot.name, NAME_MAX);
    const steps = [
      ["name", name, () => call(token, "setMyName", { name })],
      ["picture", picture, () => call(token, "setMyProfilePhoto", { photo: { type: "static", photo: "attach://face" } }, { files: { face: bytes }, timeoutMs: 25000 })],
    ];
    let failed = null;
    for (const [what, value, change] of steps) {
      if (mine.worn?.[what] === value) continue;
      try { await change(); } catch (error) { failed ??= error; continue; }
      if (link !== mine) return;
      mine.worn = { name: null, picture: null, ...mine.worn, [what]: value };
      keep();
    }
    if (failed) throw new LinkError(failed.code === 429 ? "Telegram lets a bot change its name and picture only so often. Try again later." : `Telegram did not take the new name or picture: ${failed.message}`, 503);
  }

  // ---------------------------------------------------------------- requests

  function status() {
    if (pairing) { const { way, step, url, check, username, until } = pairing; return { state: "pairing", way, step, url, check, username, until, problem: null }; }
    if (link) return { state: "on", username: link.username, owner: link.owner.name, problem, face: face() };
    return { state: "off", problem };
  }
  const handlers = {
    "/telegram/connect": (body) => (body.token === undefined ? connectManaged() : connectOwn(body.token)),
    "/telegram/cancel": async () => { endPairing(); problem = null; },
    "/telegram/disconnect": disconnect,
    "/telegram/face": pickFace,
    "/telegram/wear": wearFace,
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
    router, news, status, disconnect, pickFace, wearFace, connect: (body) => handlers["/telegram/connect"](body),
    /** Whether there is a phone to listen to, so the background service stays. */
    listening: () => !!link && !!token && listening !== null,
    async start() {
      link = store.load();
      if (!link) return;
      token = await tokens.read();
      if (stopped) return;
      if (!token) { problem = "The bot's token is no longer in the Keychain. Disconnect it and connect again."; return; }
      begin();
    },
    /** Lets the order under way and news already waiting go out, within reason. */
    async stop(limitMs = 3000) {
      endPairing();
      let limit;
      const late = new Promise(resolve => { limit = setTimeout(resolve, limitMs); });
      await Promise.race([sending, late]);
      stopped = true;
      abort.abort();
      await Promise.race([Promise.all([listening, sending]), late]);
      clearTimeout(limit);
    },
  };
}
