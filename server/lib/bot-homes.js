// Where a bot lives. Most live here: this device keeps them, starts their jobs
// and listens to their Telegram, also when they work on another device over
// SSH. A bot can also live on the device it works on. That device's own agent
// then runs it, with the very same engine, so it works while this one sleeps or
// is off; here it is shown and told what to do as before.
//
// This stands between the requests and the engine: it adds the bots that live
// elsewhere to the list, passes what concerns one on to its device, and moves
// bots between the two. A bot must never work in two places, so it moves in
// steps that can be cut short anywhere:
//
//   1. its old home stops and marks it as away (`release`),
//   2. the new one takes it in (`adopt`),
//   3. the old one forgets it (`drop`), or goes on when it was refused (`keep`).
//
// Whenever the answer to step 2 got lost, the new home is asked whether the bot
// is there before anything goes on. The other device cannot reach this one, so
// all of it is steered from here.
import fs from "node:fs";
import path from "node:path";
import { bringBack, carriedFiles, portablePaths, readBotFiles, readBotReads, takeAlong } from "./bot-files.js";
import { BOT_LIMITS, BotError } from "./bots.js";
import { STATE_DIR } from "./config.js";
import { deviceAgentRequest } from "./device-agent.js";
import { SSH_TOKEN } from "./shell.js";

/** A list from another device is asked for again once it is this old. */
const FRESH_MS = 1500;
const ROUND_MS = 5000;
/** After a move failed. */
const RETRY_MS = 60000;
/** A request without an answer is over by then (device-agent.js gives up earlier). */
const UNSURE_MS = 30000;
const STOP_MS = 5000;

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value, key) => (Array.isArray(value?.[key]) ? value[key].filter(item => isObject(item) && typeof item.id === "string") : []);
const listOf = (value) => ({ bots: rows(value, "bots"), jobs: rows(value, "jobs"), runs: rows(value, "runs") });
const EMPTY = { bots: [], jobs: [], runs: [] };

/** The devices bots live on, with what each said last, for when one does not answer. */
export function createHomeStore(file = path.join(STATE_DIR, "bot-homes.json")) {
  return {
    load() {
      try {
        const { homes } = JSON.parse(fs.readFileSync(file, "utf8"));
        return Object.fromEntries(Object.entries(isObject(homes) ? homes : {}).filter(([host]) => SSH_TOKEN.test(host)).map(([host, list]) => [host, listOf(list)]));
      } catch { return {}; }
    },
    save(homes) {
      if (!Object.keys(homes).length) return fs.rmSync(file, { force: true });
      const next = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(next, JSON.stringify({ version: 1, homes }), { mode: 0o600 });
      fs.renameSync(next, file);
    },
  };
}

export function createBotHomes({ bots, telegram, store = createHomeStore(), request = deviceAgentRequest, files = { takeAlong, bringBack }, now = Date.now, log = console.error } = {}) {
  /** Per device: { list, rev, at, reading, problem }. */
  const homes = new Map();
  const startedAt = now();
  /** Bots on their way right now. */
  const moving = new Set();
  /** Per bot, when the answer to its move got lost; and why its last move failed, and when. */
  const unsure = new Map(), failed = new Map();
  let version = 1, timer = null, round = null, stopped = false;

  const changed = () => { version++; };
  const keepHomes = () => { try { store.save(Object.fromEntries([...homes].map(([host, home]) => [host, home.list]))); } catch (error) { log(`PzzaCode agent: could not save where bots live (${error.code ?? error.message})`); } };
  function homeOn(host) {
    if (!homes.has(host)) { homes.set(host, { list: EMPTY, rev: null, at: -Infinity, reading: null, problem: null }); keepHomes(); }
    return homes.get(host);
  }
  for (const [host, list] of Object.entries(store.load())) homes.set(host, { list, rev: null, at: -Infinity, reading: null, problem: null });

  // ---------------------------------------------------------------- the other device

  /** Asks a device's agent; what it refuses comes with its reason and status, no answer has neither. */
  async function ask(host, endpoint, body) {
    try { return await request(host, endpoint, body === undefined ? undefined : { method: "POST", body }); }
    catch (error) {
      if (!error.status) throw Object.assign(new BotError(`${host} does not answer right now.`, 503), { lost: true });
      // An agent from before bots could live there knows none of these.
      if (error.status === 404 && (!error.detail || error.detail === "not found")) throw new BotError(`PzzaCode on ${host} is too old for this. Update it in Settings, Devices.`, 409);
      throw new BotError(error.detail ?? error.message, error.status);
    }
  }

  function read(host) {
    const home = homeOn(host);
    return home.reading ??= (async () => {
      let problem = null;
      try {
        const value = await ask(host, `/bots?own${home.rev ? `&since=${encodeURIComponent(home.rev)}` : ""}`);
        if (Array.isArray(value?.bots)) {
          const { bots: all, jobs, runs } = listOf(value);
          // Those it only runs on yet another device are not at home there.
          const own = all.filter(bot => !bot.host), ids = new Set(own.map(bot => bot.id));
          home.list = { bots: own, jobs: jobs.filter(job => ids.has(job.botId)), runs: runs.filter(run => ids.has(run.botId)) };
          home.rev = typeof value.rev === "string" ? value.rev : null;
          changed();
          keepHomes();
        }
      } catch (error) { problem = error.message; }
      if (problem !== home.problem) { home.problem = problem; changed(); }
      home.at = now();
    })().finally(() => { home.reading = null; });
  }
  /** As it is after an action: a reading already on its way may be older. */
  async function readAgain(host) {
    await homes.get(host)?.reading;
    await read(host);
  }

  // ---------------------------------------------------------------- all bots as one list

  const hereById = () => new Map(bots.snapshot().bots.map(bot => [bot.id, bot]));
  /** The bots shown from other devices. One that is also here is moving, and shown where it works. */
  function elsewhere(here = hereById()) {
    return [...homes].flatMap(([host, home]) => home.list.bots.filter(bot => !here.has(bot.id) || (here.get(bot.id).away && !bot.away)).map(bot => ({ host, home, bot })));
  }
  function list() {
    const own = bots.snapshot(), away = elsewhere(new Map(own.bots.map(bot => [bot.id, bot])));
    const there = new Set(away.map(({ bot }) => bot.id));
    const left = (items, key) => items.filter(item => !there.has(item[key]));
    const shown = ({ away: _away, ...bot }) => bot;
    return {
      bots: [
        ...left(own.bots, "id").map(bot => shown({ ...bot, waits: bot.away ? "It is moving now." : bot.home ? bot.waits ?? failed.get(bot.id)?.note ?? "It is about to move." : null })),
        ...away.map(({ host, home, bot }) => shown({ ...bot, host, home: host, waits: null, setup: home.problem ? { state: "offline", note: home.problem } : bot.setup ?? null })),
      ].sort((a, b) => a.createdAt - b.createdAt),
      jobs: [...left(own.jobs, "botId"), ...away.flatMap(({ home, bot }) => home.list.jobs.filter(job => job.botId === bot.id))],
      runs: [...left(own.runs, "botId"), ...away.flatMap(({ home, bot }) => home.list.runs.filter(run => run.botId === bot.id))],
    };
  }
  /** Answered from what is known; what is older is read again behind it, so a slow device holds nothing up. */
  function snapshot(since) {
    for (const [host, home] of homes) if (now() - home.at > FRESH_MS) void read(host);
    const rev = `${bots.snapshot("").rev}|${version}`;
    return since === rev ? { rev } : { rev, ...list() };
  }

  /** The device a bot lives on, "" for this one; by its id or that of a job or run of it. */
  function homeOf(id, key = "bots") {
    const found = elsewhere().find(({ home, bot }) => (key === "bots" ? bot.id === id : home.list[key].some(item => item.id === id && item.botId === bot.id)));
    return found?.host ?? "";
  }
  async function pass(host, route, body) {
    const value = await ask(host, route, body);
    if (!READS.has(route)) await readAgain(host);
    return value;
  }
  const READS = new Set(["/bots/screen", "/bots/output", "/bots/question"]);

  // ---------------------------------------------------------------- moving

  const portable = (text) => (typeof text === "string" ? portablePaths(text) : text);

  /** All there is of a bot of this device, which does nothing here from then on. */
  async function release(id) {
    const given = bots.release(id);
    try { return { ...given, telegram: await telegram.release(id) }; }
    catch (error) { await keep(id); throw error; }
  }
  async function keep(id) { bots.keep(id); await telegram.keepOn(id); }
  async function drop(id) { bots.drop(id); await telegram.drop(id); }
  async function adopt(given, host = "") {
    const id = given.bot?.id, mine = hereById().get(id);
    bots.adopt(given, host);
    if (!given.telegram || telegram.status().bots.some(chat => chat.bot === id)) return;
    // Refused now (a locked Keychain), it goes on at its old home, so it may not stay here too.
    try { await telegram.adopt(id, given.telegram); }
    catch (error) { if (!mine || mine.away) bots.giveBack(id); throw error; }
  }

  /** Lets a bot that works on `host` live there. */
  async function moveOut(bot, host) {
    const { id, name } = bot, taken = carriedFiles(bot);
    moving.add(id);
    changed();
    try {
      homeOn(host);
      // The newest of its files; from now on they are worked on there.
      if (taken.length) await files.takeAlong(host, id, taken);
      const given = await release(id);
      try { await ask(host, "/bots/adopt", given); }
      catch (error) {
        if (error.lost) unsure.set(id, now());
        else await keep(id);
        throw error;
      }
      await drop(id);
      failed.delete(id);
      await readAgain(host);
    } catch (error) {
      failed.set(id, { at: now(), note: error.message });
      log(`PzzaCode agent: ${name} could not move to ${host} (${error.message})`);
    } finally { moving.delete(id); changed(); }
  }

  /** Brings a bot back to live here; it goes on working on `host`. */
  async function moveIn(id, host) {
    if (moving.has(id)) throw new BotError("It is already moving. Try again in a moment.", 409);
    moving.add(id);
    changed();
    try {
      let given;
      try { given = await ask(host, "/bots/release", { id }); }
      catch (error) { if (error.lost) unsure.set(id, now()); throw error; }
      try { await adopt(given, host); }
      catch (error) { await ask(host, "/bots/keep", { id }).catch(() => unsure.set(id, now())); throw error; }
      // Without an answer it is told again on a later round.
      await ask(host, "/bots/drop", { id }).catch(() => unsure.set(id, now()));
      await readAgain(host);
    } finally { moving.delete(id); changed(); }
  }

  const settled = (id) => !moving.has(id) && now() - (unsure.get(id) ?? startedAt) > UNSURE_MS;
  /** Finishes what was cut short, and starts the moves that can begin. */
  async function lookAfterMoves() {
    for (const bot of bots.snapshot().bots) {
      if (stopped) return;
      if (moving.has(bot.id) || !bot.home) continue;
      if (bot.away) {
        if (!settled(bot.id)) continue;
        const there = await ask(bot.home, "/bots?own").catch(() => null);
        if (!there) continue;
        unsure.delete(bot.id);
        if (rows(there, "bots").some(item => item.id === bot.id && !item.host && !item.away)) await drop(bot.id);
        else await keep(bot.id);
        changed();
      } else if (!bot.waits && (!bot.setup || bot.setup.state === "remark") && now() - (failed.get(bot.id)?.at ?? -Infinity) > RETRY_MS) await moveOut(bot, bot.home);
    }
    const here = hereById();
    for (const [host, home] of [...homes]) {
      for (const bot of home.list.bots) if (bot.away && !bot.home && settled(bot.id)) {
        const known = here.get(bot.id);
        if (await ask(host, known && !known.away ? "/bots/drop" : "/bots/keep", { id: bot.id }).catch(() => null)) { unsure.delete(bot.id); await readAgain(host); }
      }
      // Nobody lives there any more.
      if (home.rev && !home.problem && !home.list.bots.length && ![...here.values()].some(bot => bot.home === host)) { homes.delete(host); keepHomes(); changed(); }
    }
  }
  function look() {
    if (stopped) return round ?? Promise.resolve();
    round ??= lookAfterMoves().catch(error => log(`PzzaCode agent: bots on other devices (${error.message})`)).finally(() => { round = null; });
    return round;
  }

  // ---------------------------------------------------------------- requests

  async function save(body) {
    const lives = body.id === undefined ? "" : homeOf(body.id);
    if (typeof body.name === "string") {
      const name = body.name.trim().toLowerCase();
      const twin = list().bots.find(bot => bot.id !== body.id && bot.name.toLowerCase() === name);
      if (twin) throw new BotError(`There is already a bot called ${twin.name}.`, 409);
    }
    if (!lives) { failed.delete(body.id); return bots.handle("/bots/save", body); }
    if (body.host !== lives || (body.home ?? lives) !== lives) {
      await moveIn(body.id, lives);
      return bots.handle("/bots/save", { ...body, home: body.home ?? "" });
    }
    const before = homes.get(lives).list.bots.find(bot => bot.id === body.id);
    const { home: _home, reads: _reads, declined: _declined, ...fields } = body;
    // Under "~" before they are sent: that device's home folder has another name.
    if (body.files !== undefined) fields.files = readBotFiles(body.files);
    // Left out when there never were any, which a device not updated yet takes too.
    if (body.declined?.length || before?.declined?.length) fields.declined = readBotFiles(body.declined ?? before.declined);
    if (body.reads?.length || before?.reads?.length) fields.reads = readBotReads(body.reads ?? before.reads);
    const saved = await pass(lives, "/bots/save", { ...fields, host: "", cwd: portable(body.cwd), brief: portable(body.brief) });
    const there = before ? carriedFiles(before) : [];
    const taken = carriedFiles(fields).filter(file => !there.includes(file));
    if (taken.length) await files.takeAlong(lives, body.id, taken);
    return saved;
  }

  /** Runs of all bots, newest first; every device is read as far as the page reaches. */
  async function history(body) {
    if (body.bot !== undefined) { const host = homeOf(body.bot); return host ? pass(host, "/bots/history", body) : bots.handle("/bots/history", body); }
    const { skip = 0, limit = 50, ...stretch } = body;
    const own = bots.handle("/bots/history", body);
    if (!homes.size) return own;
    const first = async (from) => {
      const found = [];
      for (;;) {
        const page = await from({ ...stretch, skip: found.length, limit: Math.min(BOT_LIMITS.historyPage, skip + limit - found.length) });
        found.push(...rows(page, "runs"));
        if (!page.more || found.length >= skip + limit || !page.runs.length) return { runs: found, more: page.more === true };
      }
    };
    const all = await Promise.all([first(async (page) => bots.handle("/bots/history", page)), ...[...homes.keys()].map(host => first(page => ask(host, "/bots/history", page)).catch(() => ({ runs: [], more: false })))]);
    const seen = new Set();
    const runs = all.flatMap(item => item.runs).filter(run => !seen.has(run.id) && seen.add(run.id)).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    return { runs: runs.slice(skip, skip + limit), more: runs.length > skip + limit || all.some(item => item.more) };
  }
  async function calendar(body) {
    const days = structuredClone(bots.handle("/bots/calendar", body).days);
    for (const other of await Promise.all([...homes.keys()].map(host => ask(host, "/bots/calendar", body).catch(() => null)))) {
      for (const [day, counts] of Object.entries(isObject(other?.days) ? other.days : {})) for (const [bot, count] of Object.entries(isObject(counts) ? counts : {})) (days[day] ??= {})[bot] ??= count;
    }
    return { days };
  }

  const byBot = (route) => async (body) => { const host = homeOf(body.id); return host ? pass(host, route, body) : bots.handle(route, body); };
  const byRun = (route) => async (body) => { const host = homeOf(body.id, "runs"); return host ? pass(host, route, body) : bots.handle(route, body); };
  const requests = {
    ...Object.fromEntries(bots.routes.map(route => [route, byBot(route)])),
    "/bots/save": save,
    "/bots/setup": async (body) => {
      const host = homeOf(body.id);
      if (!host) { failed.delete(body.id); return bots.handle("/bots/setup", body); }
      // Out of reach a moment ago: whether it answers now is all there is to try.
      if (homes.get(host).problem) { await readAgain(host); return { ok: true }; }
      return pass(host, "/bots/setup", body);
    },
    "/bots/ask": async (body) => { const host = homeOf(body.id); return host ? pass(host, "/bots/ask", { ...body, prompt: portable(body.prompt) }) : bots.handle("/bots/ask", body); },
    "/bots/job": async (body) => { const host = homeOf(body.id, "jobs"); return host ? pass(host, "/bots/job", { ...body, ...(body.prompt === undefined ? {} : { prompt: portable(body.prompt) }) }) : bots.handle("/bots/job", body); },
    "/bots/stop": byRun("/bots/stop"),
    "/bots/output": byRun("/bots/output"),
    // The files that go along are those of this device, wherever the bot lives.
    "/bots/files": (body) => bots.handle("/bots/files", homeOf(body.id) ? { files: body.files, text: body.text } : body),
    "/bots/history": history,
    "/bots/calendar": calendar,
    "/bots/renamed": (body) => bots.handle("/bots/renamed", body),
    // What the device that steers a move asks of this one.
    "/bots/release": ({ id }) => release(id),
    "/bots/adopt": async (body) => { if (!isObject(body.bot)) throw new BotError("This bot could not be read."); await adopt(body); return { ok: true }; },
    "/bots/keep": async ({ id }) => { await keep(id); return { ok: true }; },
    "/bots/drop": async ({ id }) => { await drop(id); return { ok: true }; },
  };

  /** The chats of all bots. A device that does not answer has none to show. */
  async function chats(ways) {
    const own = telegram.status();
    const others = await Promise.all([...homes.keys()].map(host => ask(host, "/telegram").catch(() => null)));
    const all = [own, ...others.filter(isObject)];
    const known = new Set();
    return {
      bots: all.flatMap(item => (Array.isArray(item.bots) ? item.bots : [])).filter(chat => !known.has(chat.bot) && known.add(chat.bot)),
      pairing: all.map(item => item.pairing).find(Boolean) ?? null, failure: all.map(item => item.failure).find(Boolean) ?? null,
      ...(ways ? { managed: await telegram.managed() } : {}),
    };
  }
  async function tell(route, body) {
    const host = route === "/telegram/cancel" ? "" : homeOf(body.bot);
    if (host) await ask(host, route, body);
    else await telegram.handle(route, body);
    if (route === "/telegram/cancel" || route === "/telegram/connect") {
      // One connection at a time, wherever it was begun.
      await Promise.all([...homes.keys()].filter(other => other !== host).map(other => ask(other, "/telegram/cancel", {}).catch(() => {})));
      if (host) await telegram.handle("/telegram/cancel", {});
    }
    return chats(false);
  }

  /** The answer to a request about bots, or undefined for one that is not. */
  async function answer(method, url, readBody) {
    const route = url.pathname;
    if (route === "/bots" || route === "/telegram") {
      if (method !== "GET") throw new BotError("Use GET.", 405);
      if (route === "/telegram") return chats(url.searchParams.has("ways"));
      const since = url.searchParams.get("since");
      return url.searchParams.has("own") ? bots.snapshot(since) : snapshot(since);
    }
    const work = Object.hasOwn(requests, route) ? requests[route] : telegram.routes.includes(route) ? (body) => tell(route, body) : null;
    if (!work) return undefined;
    if (method !== "POST") throw new BotError("Use POST.", 405);
    const body = await readBody();
    if (!isObject(body)) throw new BotError("Invalid bot request.");
    return work(body);
  }
  async function router(req, res, url, json) {
    if (!/^\/(?:bots|telegram)(?:\/|$)/.test(url.pathname)) return false;
    const { readBody } = await import("./http.js");
    try {
      const value = await answer(req.method, url, () => readBody(req));
      if (value === undefined) return false;
      json(res, 200, value);
    } catch (error) { json(res, error.status ?? 503, { error: error instanceof Error ? error.message : "This bot action is unavailable." }); }
    return true;
  }

  return {
    router, answer, look, snapshot,
    sessionRenamed(host, from, to) {
      if (host && elsewhere().some(item => item.host === host && item.bot.session === from)) void pass(host, "/bots/renamed", { from, to }).catch(error => log(`PzzaCode agent: a bot's session has another name now (${error.message})`));
      bots.sessionRenamed(host, from, to);
    },
    start() { timer = setInterval(() => void look(), ROUND_MS); },
    /** Lets a move under way get to its end, within reason; what is left is finished by the next start. */
    async stop(limitMs = STOP_MS) {
      stopped = true;
      clearInterval(timer);
      let limit;
      await Promise.race([round, new Promise(resolve => { limit = setTimeout(resolve, round ? limitMs : 0); })]);
      clearTimeout(limit);
    },
  };
}
