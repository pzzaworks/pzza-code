// Bots: named agents that work when asked and on a schedule. A bot is a
// catalog agent with a mode, an account, a folder and a system prompt,
// and it works in a tmux session of its own, so the user can open it as a tile
// and take over at any time. This module keeps the bots, their jobs and their
// runs, starts what is due and follows each run until the agent stops.
//
// It lives in the device agent rather than the window because a hidden window's
// timers are throttled. While PzzaCode is closed, the background service runs
// it instead (bots-service.js); the app's native side makes sure only one of
// the two works at a time, since both keep the same file. A job that came due
// while neither could run (the machine slept) runs once on return, or is noted
// as missed when the job says so. A bot does one thing at a time: whatever else
// comes in waits its turn.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./config.js";
import { SSH_TOKEN } from "./shell.js";
import { createDeviceSession } from "./session-create.js";
import { paneOutputActivity, sessionActivity, terminateSession } from "./tmux.js";
import { redactTerminalOutput } from "./terminal-redaction.js";
import { agentLastWords, agentReply, lastMessageStart } from "./agent-last-words.js";
import { createBotHistory, historyEntry } from "./bot-history.js";
import { agentForProgram, agentTakesPrompt, agentTakesSystem, sessionAgent, sessionPromptError, validAgentAccount, validAgentSessionId } from "./session-agents.js";
import { freeLook, isBotMascot, isMascotColor } from "./bot-mascots.js";
import { isTimeZone, nextBotRun, readBotSchedule } from "./bot-schedule.js";
import { interruptSession, pasteText, pasteToSession, pressKeys, readChoices, readSessionScreen, screenAsks } from "./bot-terminal.js";

export const BOT_LIMITS = {
  bots: 60, jobs: 40, name: 40, brief: 8000, prompt: 6000, runs: 30, queued: 20,
  tailLines: 60, tailChars: 4000, replyLines: 240, replyChars: 12000, historyPage: 200, fileBytes: 64 * 1024 * 1024,
};
const TICK_MS = 4000;
/** No output for this long means an agent that does not report its turns has stopped. */
export const BOT_QUIET_MS = 12000;
/** A freshly started agent draws its input within this much silence. */
const READY_QUIET_MS = 4000;
/** An agent never seen running by now did not start. */
const START_LIMIT_MS = 90000;
/** Readings in a row without the session before it counts as closed. */
const GONE_READINGS = 4;
/** A device out of reach for this long ends the run. */
const LOST_MS = 15 * 60000;
/** How often a run waiting for the user's answer is worth another look while PzzaCode is closed. */
const ANSWER_CHECK_MS = 5 * 60000;
/** Later than this, a scheduled run counts as missed rather than a little late. */
const LATE_MS = 10 * 60000;

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "nu", "login"]);
export const ACTIVE_RUNS = new Set(["starting", "working", "waiting"]);
const RUN_STATES = new Set(["queued", ...ACTIVE_RUNS, "done", "failed", "stopped", "missed"]);

export class BotError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isTime = (value) => Number.isSafeInteger(value) && value > 0;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function onlyKeys(value, keys) {
  if (!isObject(value) || Object.keys(value).some(key => !keys.includes(key))) throw new BotError("Invalid bot request.");
}

/** A session name from a bot's name: letters of any alphabet with an ASCII base keep it. */
export function botSessionName(name) {
  const ascii = name.replace(/\u0131/g, "i").normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const clean = ascii.replace(/[^A-Za-z0-9_ -]+/g, " ").replace(/\s+/g, " ").trim().replace(/^-+/, "").trim();
  return clean && !clean.startsWith("pzza-") ? clean : `Bot ${clean}`.trim();
}

function readAgent(value) {
  if (!isObject(value) || Object.keys(value).some(key => !["id", "mode", "account"].includes(key))) throw new BotError("Choose a supported agent.");
  const agent = sessionAgent(value.id);
  if (!agent || !agent.modes.some(mode => mode.id === value.mode)) throw new BotError("Choose a supported agent and mode.");
  if (value.account !== undefined && !validAgentAccount(agent, value.account)) throw new BotError(`Choose a valid ${agent.label} account folder.`);
  return { id: agent.id, mode: value.mode, ...(value.account !== undefined ? { account: value.account } : {}) };
}

function readSystem(value) {
  if (typeof value !== "string" || value.length > BOT_LIMITS.brief) throw new BotError(`A system prompt can have at most ${BOT_LIMITS.brief} characters.`);
  return pasteText(value);
}

function readFields(value) {
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > BOT_LIMITS.name || CONTROL.test(name)) throw new BotError(`Give the bot a name of at most ${BOT_LIMITS.name} characters.`);
  const host = value.host ?? "";
  if (typeof host !== "string" || (host && !SSH_TOKEN.test(host))) throw new BotError("Choose a valid device.");
  const { cwd } = value;
  if (typeof cwd !== "string" || cwd.length > 4096 || CONTROL.test(cwd) || !(cwd.startsWith("/") || cwd === "~" || cwd.startsWith("~/"))) throw new BotError("Choose the folder the bot works in.");
  const brief = value.brief ?? "";
  if (value.memory !== "keep" && value.memory !== "fresh") throw new BotError("Choose whether the bot keeps its conversation.");
  if (value.mascot !== undefined && !isBotMascot(value.mascot)) throw new BotError("Choose one of the mascots.");
  if (value.color !== undefined && !isMascotColor(value.color)) throw new BotError("Choose one of the colors.");
  return { name, agent: readAgent(value.agent), host, cwd, brief: readSystem(brief), memory: value.memory, ...(value.mascot !== undefined ? { mascot: value.mascot } : {}), ...(value.color !== undefined ? { color: value.color } : {}) };
}

function readPrompt(value) {
  const prompt = typeof value === "string" ? pasteText(value) : "";
  if (!prompt) throw new BotError("Say what the bot should do.");
  if (prompt.length > BOT_LIMITS.prompt) throw new BotError(`A job can have at most ${BOT_LIMITS.prompt} characters.`);
  return prompt;
}

/**
 * What the agent is told. One that cannot be started with a system prompt
 * reads it at the start of a new conversation instead, once. A slash command
 * goes alone, or the agent would read it as text.
 */
export function botMessage(bot, prompt, opening) {
  if (!opening || !bot.brief || agentTakesSystem(sessionAgent(bot.agent.id)) || /^[/$!]/.test(prompt)) return prompt;
  return `Your standing instructions: ${bot.brief}\n\nYour task now: ${prompt}`;
}

/** The agent in a session's foreground, from its activity row. */
const rowAgent = (row) => (row ? sessionAgent(row.command)?.id ?? agentForProgram(row.command) ?? sessionAgent(row.effectiveProvider)?.id : undefined);
const atShell = (row) => SHELLS.has(String(row?.command ?? "").toLowerCase().replace(/^-/, "").split("/").pop());

/** The last thing the agent said in a run, in one line. */
const saidIn = (run, bot) => (run.endedAt !== null && run.tail.length && bot ? agentLastWords(run.tail, bot.agent.id) : null);

/** The end of the screen a run leaves behind: more of it when its last reply is longer than that. */
function keptScreen(lines) {
  const reply = lastMessageStart(lines);
  const short = lines.length - BOT_LIMITS.tailLines;
  const said = reply < 0 ? 0 : lines.slice(reply).join("\n").length;
  return lines.slice(Math.max(0, reply < 0 ? short : Math.min(short, reply))).join("\n")
    .slice(-Math.min(BOT_LIMITS.replyChars, Math.max(BOT_LIMITS.tailChars, said))).split("\n");
}

// ------------------------------------------------------------------ saved state

function savedBot(value) {
  try {
    if (!isObject(value) || typeof value.id !== "string" || !isTime(value.createdAt)) return null;
    // Looks that no longer exist are no reason to lose the bot; load() gives it another mascot.
    const fields = readFields({ ...value, mascot: isBotMascot(value.mascot) ? value.mascot : undefined, color: isMascotColor(value.color) ? value.color : null });
    return {
      id: value.id, ...fields, paused: value.paused === true, createdAt: value.createdAt,
      session: typeof value.session === "string" && value.session ? value.session : null,
      conversation: validAgentSessionId(sessionAgent(fields.agent.id), value.conversation) ? value.conversation : null,
      renew: value.renew === true, untold: value.untold === true,
    };
  } catch { return null; }
}

function savedJob(value) {
  const when = isObject(value) ? readBotSchedule(value.when) : null;
  if (!when || typeof value.id !== "string" || typeof value.botId !== "string" || typeof value.prompt !== "string" || !value.prompt || !isTime(value.createdAt)) return null;
  return {
    id: value.id, botId: value.botId, prompt: value.prompt, when, enabled: value.enabled === true, catchUp: value.catchUp !== false,
    createdAt: value.createdAt, nextAt: isTime(value.nextAt) ? value.nextAt : null, lastAt: isTime(value.lastAt) ? value.lastAt : null,
  };
}

function savedRun(value) {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.botId !== "string" || typeof value.prompt !== "string" || !RUN_STATES.has(value.state) || !isTime(value.at)) return null;
  const time = (key) => (isTime(value[key]) ? value[key] : null);
  const run = {
    id: value.id, botId: value.botId, jobId: typeof value.jobId === "string" ? value.jobId : null, prompt: value.prompt,
    state: value.state, at: value.at, startedAt: time("startedAt"), endedAt: time("endedAt"),
    note: typeof value.note === "string" ? value.note : null, said: typeof value.said === "string" ? value.said : null, tail: Array.isArray(value.tail) ? value.tail.filter(line => typeof line === "string") : [],
    unsent: value.unsent === true, sentAt: time("sentAt"), sawAgent: value.sawAgent === true, sawBusy: value.sawBusy === true, reopened: value.reopened === true,
  };
  // Closed between creating the session and hearing back: whether the agent got
  // the message is unknown, and sending it twice is worse than saying so.
  if (run.state === "starting" && !run.sentAt && !run.unsent) return { ...run, state: "failed", endedAt: Date.now(), note: "PzzaCode closed while this was starting." };
  return run;
}

export function createBotStore(file = path.join(STATE_DIR, "bots.json")) {
  return {
    history: createBotHistory(path.join(path.dirname(file), "bot-history")),
    load() {
      let value;
      try {
        if (fs.statSync(file).size > BOT_LIMITS.fileBytes) throw new Error("too large");
        value = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        // An unreadable file is kept aside, never overwritten by an empty list.
        if (error.code !== "ENOENT") { try { fs.renameSync(file, `${file}.unreadable-${Date.now()}`); } catch { /* left in place */ } }
        return { bots: [], jobs: [], runs: [] };
      }
      const list = (key, read) => (isObject(value) && Array.isArray(value[key]) ? value[key].map(read).filter(Boolean) : []);
      const bots = list("bots", savedBot);
      for (const bot of bots) bot.mascot ??= freeLook(bots, () => 0).mascot;
      const known = new Set(bots.map(bot => bot.id));
      // 0.3.31 had one more system prompt for all bots; each keeps it as part of its own.
      const common = isObject(value) && typeof value.system === "string" ? pasteText(value.system) : "";
      if (common) for (const bot of bots) {
        const brief = [common, bot.brief].filter(Boolean).join("\n\n");
        if (brief.length <= BOT_LIMITS.brief) bot.brief = brief;
        else console.error(`PzzaCode agent: ${bot.name} has no room for the system prompt all bots had`);
      }
      return { bots, jobs: list("jobs", savedJob).filter(job => known.has(job.botId)), runs: list("runs", savedRun).filter(run => known.has(run.botId)) };
    },
    save(state) {
      const next = `${file}.${process.pid}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(next, JSON.stringify({ version: 1, ...state }), { mode: 0o600 });
      fs.renameSync(next, file);
    },
  };
}

// ------------------------------------------------------------------ the bots

const DEVICE = {
  create: createDeviceSession, close: (session, host) => terminateSession(session, undefined, host),
  activity: sessionActivity, output: paneOutputActivity, paste: pasteToSession, screen: readSessionScreen, interrupt: interruptSession, press: pressKeys,
};

/** `onNews` hears of a run that ended or stopped to ask, for whoever has no window to show it; `onGone` of a deleted bot. */
export function createBots({ store = createBotStore(), device = DEVICE, now = Date.now, log = console.error, onNews = () => {}, onGone = () => {}, settleScreen = () => new Promise(resolve => setTimeout(resolve, 400)), history = store.history ?? createBotHistory(null, { now }), random = Math.random } = {}) {
  const state = store.load();
  // Answers carry this, so an unchanged list is not sent (or drawn) again.
  const boot = crypto.randomUUID();
  let revision = 1;
  let ticking = null;
  let timer = null;
  let stopped = false;
  // Per active run, what only matters while watching: the last output epoch
  // (device clock), when it moved (this clock) and readings without the session.
  const watches = new Map();

  const remember = (run) => {
    const entry = historyEntry(run);
    try { if (entry) history.add(entry); } catch (error) { log(`PzzaCode agent: could not add to the bots' history (${error.code ?? error.message})`); }
  };
  for (const run of state.runs) run.said ??= saidIn(run, state.bots.find(bot => bot.id === run.botId));
  // Runs from before there was a history start it.
  if (history.empty()) for (const run of state.runs) remember(run);

  const botOf = (id) => state.bots.find(bot => bot.id === id);
  const runsOf = (id) => state.runs.filter(run => run.botId === id);
  const activeRun = (id) => state.runs.find(run => run.botId === id && ACTIVE_RUNS.has(run.state));
  const requireBot = (id) => { const bot = botOf(id); if (!bot) throw new BotError("That bot no longer exists.", 404); return bot; };
  const requireJob = (id) => { const job = state.jobs.find(item => item.id === id); if (!job) throw new BotError("That job no longer exists.", 404); return job; };

  function changed() {
    revision++;
    // Each bot keeps its newest finished runs; anything still open always stays.
    for (const bot of state.bots) {
      const settled = runsOf(bot.id).filter(run => run.endedAt !== null).sort((a, b) => b.endedAt - a.endedAt).slice(BOT_LIMITS.runs);
      if (settled.length) state.runs = state.runs.filter(run => !settled.includes(run));
    }
    try { store.save(state); } catch (error) { log(`PzzaCode agent: could not save bots (${error.code ?? error.message})`); }
  }

  function enqueue(bot, prompt, job = null) {
    if (runsOf(bot.id).filter(run => run.state === "queued").length >= BOT_LIMITS.queued) throw new BotError(`${bot.name} already has ${BOT_LIMITS.queued} things waiting. Let it finish some first.`, 409);
    const run = {
      id: crypto.randomUUID(), botId: bot.id, jobId: job?.id ?? null, prompt, state: "queued", at: now(), startedAt: null, endedAt: null,
      note: null, said: null, tail: [], unsent: false, sentAt: null, sawAgent: false, sawBusy: false, reopened: false,
    };
    state.runs.push(run);
    return run;
  }

  function settle(run, outcome, note = null, lines = null) {
    watches.delete(run.id);
    if (lines) {
      run.tail = keptScreen(redactTerminalOutput(lines.slice(-BOT_LIMITS.replyLines).join("\n"), { keepIdentifiers: true }).text.split("\n"));
    }
    Object.assign(run, { state: outcome, note, endedAt: now(), unsent: false });
    run.said = saidIn(run, botOf(run.botId));
    remember(run);
    changed();
    tell(run);
  }

  function mark(run, next, note = null) {
    if (run.state === next && run.note === note) return;
    const news = run.state !== next;
    Object.assign(run, { state: next, note });
    changed();
    if (news) tell(run);
  }

  function tell(run) {
    const bot = botOf(run.botId);
    if (bot && ["done", "failed", "waiting"].includes(run.state)) onNews({ bot: bot.name, botId: bot.id, runId: run.id, agent: bot.agent.id, state: run.state, note: run.note, prompt: run.prompt, tail: run.tail });
  }

  // ---------------------------------------------------------------- due jobs

  function collectDue() {
    const time = now();
    let any = false;
    for (const job of state.jobs) {
      if (!job.enabled || job.nextAt === null || job.nextAt > time) continue;
      const bot = botOf(job.botId);
      const due = job.nextAt;
      job.nextAt = nextBotRun(job.when, time, due);
      if (job.nextAt === null) job.enabled = false;
      any = true;
      const open = state.runs.some(run => run.jobId === job.id && run.endedAt === null);
      // The same job still waiting or working already covers this turn.
      if (bot.paused || open) continue;
      if (time - due > LATE_MS && !job.catchUp) {
        const missed = {
          id: crypto.randomUUID(), botId: bot.id, jobId: job.id, prompt: job.prompt, state: "missed", at: due, startedAt: null, endedAt: time,
          note: "PzzaCode was closed or this machine was asleep.", said: null, tail: [], unsent: false, sentAt: null, sawAgent: false, sawBusy: false, reopened: false,
        };
        state.runs.push(missed);
        remember(missed);
        continue;
      }
      job.lastAt = time;
      try { enqueue(bot, job.prompt, job); } catch { /* a full queue already has plenty to do */ }
    }
    if (any) changed();
  }

  // ---------------------------------------------------------------- one device's readings

  async function readDevice(host) {
    const [rows, output] = await Promise.all([device.activity(host).catch(() => []), device.output(host).catch(() => null)]);
    return { rows, output };
  }
  const reading = ({ rows, output }, session) => ({
    row: rows.find(row => row.session === session && row.active) ?? rows.find(row => row.session === session),
    epoch: (output ?? []).filter(row => row.session === session).reduce((latest, row) => Math.max(latest, row.activity), -1),
    exists: (output ?? []).some(row => row.session === session),
  });

  // ---------------------------------------------------------------- starting

  /** Types an order into the bot's session. After a slash command its system prompt still waits to be read. */
  async function say(bot, prompt, opening) {
    const message = botMessage(bot, prompt, opening);
    await device.paste(bot.host, bot.session, message);
    bot.untold = opening && message === prompt;
    changed();
  }

  /** The conversation a bot goes on with in a new session, or null when it begins another. */
  const lastConversation = (bot) => (bot.memory === "keep" && !bot.renew && bot.conversation && sessionAgent(bot.agent.id).resume.byId ? bot.conversation : null);

  /** Starts a bot's agent in a session of its own, with its first order when that goes on the command line. */
  async function begin(bot, output, reopen, order) {
    // Its own earlier session makes room; the conversation stays in the
    // agent's history (Agent sessions).
    const exists = bot.session !== null && output.some(row => row.session === bot.session);
    if (exists) await device.close(bot.session, bot.host);
    const taken = new Set(output.map(row => row.session));
    if (exists) taken.delete(bot.session);
    const base = botSessionName(bot.name);
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = `${base} ${suffix}`;
    const system = agentTakesSystem(sessionAgent(bot.agent.id)) ? bot.brief : "";
    const created = await device.create({
      name, host: bot.host, cwd: bot.cwd,
      agent: { ...bot.agent, ...(system ? { system } : {}), ...(reopen ? { session: reopen } : order !== null ? { prompt: order } : {}) },
    });
    Object.assign(bot, { session: name, renew: false, untold: false, conversation: reopen });
    return created;
  }

  /** The bot's session for the user to open: the one it has, else a new one where it waits for its first order. */
  async function openSession(id) {
    // Between two steps, so a job that begins now does not start another.
    while (ticking) await ticking;
    const work = (async () => {
      const bot = requireBot(id);
      const output = await device.output(bot.host).catch(() => null);
      if (output === null) throw new BotError("Its device does not answer right now.", 503);
      if (bot.session === null || !output.some(row => row.session === bot.session)) {
        const reopen = lastConversation(bot);
        await begin(bot, output, reopen, null);
        // An agent that takes no system prompt reads it with the first order.
        bot.untold = !reopen;
        changed();
      }
      return { session: bot.session };
    })();
    const step = work.then(() => {}, () => {}).finally(() => { if (ticking === step) ticking = null; });
    ticking = step;
    return work;
  }

  async function start(bot, run, view) {
    const { row, epoch, exists } = bot.session ? reading(view, bot.session) : { row: undefined, epoch: -1, exists: false };
    if (view.output === null) return mark(run, "queued", "Waiting for the device to answer.");
    const running = rowAgent(row);
    if (exists && row && !running && !atShell(row)) return mark(run, "queued", "Another program is running in its session.");
    if (exists && !row) return; // the next reading names what runs there
    if (running && row.launch?.status !== "idle") {
      // An agent that does not report its turns is free once two readings agree.
      const last = watches.get(run.id)?.epoch;
      watches.set(run.id, { epoch });
      if (row.launch?.status === "busy" || (last !== undefined && last !== epoch)) return mark(run, "queued", "Waiting for its session to be free.");
      if (last === undefined) return;
    }
    watches.delete(run.id);
    const definition = sessionAgent(bot.agent.id);
    if (exists && running === bot.agent.id && bot.memory === "keep" && !bot.renew) {
      // A question left open there would take the message, and its Enter, as the answer.
      const lines = await device.screen(bot.host, bot.session).catch(() => null);
      if (!lines) return mark(run, "queued", "Waiting for the device to answer.");
      if (screenAsks(lines)) {
        Object.assign(run, { startedAt: now(), unsent: true, reopened: true, sawAgent: true });
        return mark(run, "waiting", "It has a question before it can start.");
      }
      Object.assign(run, { state: "working", note: null, startedAt: now(), sentAt: now(), sawAgent: true });
      changed();
      try { await say(bot, run.prompt, bot.untold); }
      catch (error) { settle(run, "failed", error.message); }
      return;
    }
    Object.assign(run, { state: "starting", note: null, startedAt: now() });
    changed();
    try {
      const reopen = lastConversation(bot);
      const message = botMessage(bot, run.prompt, !reopen);
      const line = message.replace(/\s*\n\s*/g, " ");
      // On the command line when the agent takes it there; otherwise typed once its input is ready.
      // An order of several lines is always typed, since a command line would join them into one.
      const inline = !reopen && !/\n/.test(run.prompt) && (message === run.prompt || !/\n/.test(bot.brief)) && agentTakesPrompt(definition) && sessionPromptError(line) === null;
      const created = await begin(bot, view.output ?? [], reopen, inline ? line : null);
      if (created.agentStarted === false) return settle(run, "failed", `${definition.label} could not be started in its session.`);
      // Working only once the agent is seen: until then its command may have failed.
      Object.assign(run, inline ? { sentAt: now() } : { unsent: true, reopened: !!reopen });
      changed();
    } catch (error) {
      settle(run, "failed", error instanceof Error ? error.message : "Could not start its session.");
    }
  }

  // ---------------------------------------------------------------- following

  async function follow(bot, run, view) {
    const time = now();
    const watch = watches.get(run.id) ?? { epoch: null, movedAt: time, missing: 0, seenAt: time };
    watches.set(run.id, watch);
    if (view.output === null) {
      if (time - watch.seenAt > LOST_MS) settle(run, "failed", "Lost contact with its device.");
      return;
    }
    const { row, epoch, exists } = reading(view, bot.session);
    watch.seenAt = time;
    if (!exists) {
      if (++watch.missing >= GONE_READINGS) settle(run, "failed", "Its session was closed.");
      return;
    }
    watch.missing = 0;
    if (epoch !== watch.epoch) { watch.epoch = epoch; watch.movedAt = time; }
    const quiet = time - watch.movedAt;
    const running = rowAgent(row) === bot.agent.id;
    const launch = running ? row.launch : undefined;
    if (running && !run.sawAgent) { run.sawAgent = true; changed(); }
    const going = run.sawAgent ? "working" : "starting";
    if (launch?.status === "busy" && !run.sawBusy && !run.unsent) { run.sawBusy = true; changed(); }
    if (launch?.conversation && launch.conversation !== bot.conversation && validAgentSessionId(sessionAgent(bot.agent.id), launch.conversation)) { bot.conversation = launch.conversation; changed(); }

    if (row && !running && atShell(row) && quiet >= READY_QUIET_MS && (run.sawAgent || time - run.startedAt > START_LIMIT_MS)) {
      const lines = await device.screen(bot.host, bot.session).catch(() => null);
      return settle(run, "failed", run.sawAgent ? "The agent closed before it finished." : "The agent did not start. Check that it is installed and signed in.", lines);
    }
    if (run.unsent) {
      if (!running || quiet < READY_QUIET_MS) return;
      const lines = await device.screen(bot.host, bot.session).catch(() => null);
      if (!lines) return;
      if (screenAsks(lines)) return mark(run, "waiting", "It has a question before it can start.");
      Object.assign(run, { unsent: false, state: "working", note: null, sentAt: now() });
      watch.movedAt = now();
      changed();
      try { await say(bot, run.prompt, !run.reopened || bot.untold); }
      catch (error) { settle(run, "failed", error.message); }
      return;
    }
    // Claude Code says when its turn ends. A status older than the message only
    // counts after a while: the agent may still be reading it.
    const reported = launch?.status === "idle" && quiet >= READY_QUIET_MS && (run.sawBusy || time - run.sentAt > BOT_QUIET_MS);
    if (!reported && quiet < BOT_QUIET_MS) return mark(run, going);
    const lines = await device.screen(bot.host, bot.session).catch(() => null);
    if (!lines) return;
    if (screenAsks(lines)) return mark(run, "waiting", "It needs an answer.");
    // Mid-turn but silent (a long build, a model thinking): still working.
    if (launch?.status === "busy" || !run.sawAgent) return mark(run, going);
    settle(run, "done", null, lines);
  }

  async function advance() {
    collectDue();
    const work = [];
    for (const bot of state.bots) {
      const active = activeRun(bot.id);
      const run = active ?? runsOf(bot.id).filter(item => item.state === "queued").sort((a, b) => a.at - b.at)[0];
      // Pausing holds the schedule; what the user asked for still runs.
      if (run) work.push({ bot, run, active: !!active });
    }
    if (!work.length) return;
    // Every device at once: one that does not answer never holds the others up.
    await Promise.all([...new Set(work.map(item => item.bot.host))].map(async host => {
      const view = await readDevice(host);
      for (const { bot, run, active } of work.filter(item => item.bot.host === host)) {
        // Stopped or removed while the device was answering.
        if (!botOf(bot.id) || run.endedAt !== null) continue;
        await (active ? follow(bot, run, view) : start(bot, run, view));
      }
    }));
  }

  /** One step for every bot; steps never overlap. */
  function tick() {
    if (stopped) return ticking ?? Promise.resolve();
    ticking ??= advance().catch(error => log(`PzzaCode agent: bots (${error.message})`)).finally(() => { ticking = null; });
    return ticking;
  }

  /**
   * When there is something to do next: now while a run goes on or waits its
   * turn, else the next job's time, or null when nothing is planned. A bot
   * that waits for an answer only gets one from the user, so it can wait.
   */
  function nextWork() {
    const time = now();
    const times = state.bots.flatMap(bot => {
      const active = activeRun(bot.id);
      const open = active ? [active.state === "waiting" ? time + ANSWER_CHECK_MS : time] : runsOf(bot.id).some(run => run.state === "queued") ? [time] : [];
      return bot.paused ? open : [...open, ...state.jobs.filter(job => job.botId === bot.id && job.enabled && job.nextAt !== null).map(job => job.nextAt)];
    });
    return times.length ? Math.max(time, Math.min(...times)) : null;
  }

  /** Takes no new step and lets the one under way finish, so no session is left half started. */
  async function stop(limitMs = 4000) {
    stopped = true;
    clearInterval(timer);
    let limit;
    await Promise.race([ticking, new Promise(resolve => { limit = setTimeout(resolve, limitMs); })]);
    clearTimeout(limit);
  }

  // ---------------------------------------------------------------- answering

  /** What a bot that waits asks, for someone who cannot see its screen; `mark` names this very question. */
  async function question(id) {
    const bot = requireBot(id);
    if (activeRun(bot.id)?.state !== "waiting" || !bot.session) throw new BotError(`${bot.name} is not waiting for an answer any more.`, 409);
    const lines = await device.screen(bot.host, bot.session);
    const asked = readChoices(lines);
    if (!asked) return null;
    const clean = (text) => redactTerminalOutput(text, { keepIdentifiers: true }).text;
    const said = agentReply(clean(lines.slice(0, asked.start).join("\n")).split("\n"), bot.agent.id);
    const name = crypto.createHash("sha256").update(JSON.stringify([bot.session, asked.question, asked.options])).digest("hex").slice(0, 10);
    return { kind: asked.kind, options: asked.options.map(clean), selected: asked.selected, text: clean(asked.question.join("\n")), said, mark: name };
  }

  /** Picks an option of the question `mark` names. Every key is checked on the screen before Enter follows. */
  async function answer(id, asking, index) {
    const bot = requireBot(id);
    const read = async () => { const asked = await question(id); return asked?.mark === asking ? asked : null; };
    const asked = await read();
    if (!asked || !Number.isInteger(index) || index < 0 || index >= asked.options.length) throw new BotError(`${bot.name} is asking something else by now.`, 409);
    if (asked.kind === "letter") {
      const letter = index === 0 ? "y" : "n";
      const before = (await device.screen(bot.host, bot.session)).filter(line => line.trim()).at(-1) ?? "";
      await device.press(bot.host, bot.session, [letter]);
      await settleScreen();
      const after = (await device.screen(bot.host, bot.session)).filter(line => line.trim()).at(-1) ?? "";
      // An agent that takes the letter alone has moved on; Enter would answer its next question.
      if (after.startsWith(before) && after.slice(before.length).trim() === letter) await device.press(bot.host, bot.session, ["Enter"]);
    } else {
      const steps = index - asked.selected;
      await device.press(bot.host, bot.session, Array(Math.abs(steps)).fill(steps < 0 ? "Up" : "Down"));
      if (steps) await settleScreen();
      if ((await read())?.selected !== index) throw new BotError(`${bot.name} did not take the answer. Open its session to answer it there.`, 409);
      await device.press(bot.host, bot.session, ["Enter"]);
    }
    const run = activeRun(bot.id);
    if (run) { const watch = watches.get(run.id); if (watch) watch.movedAt = now(); mark(run, run.unsent ? "starting" : "working"); }
    return asked.options[index];
  }

  // ---------------------------------------------------------------- requests

  const publicBot = ({ renew: _renew, untold: _untold, ...bot }) => bot;
  // The list is sent again on every change, so a run's screen is asked for on its own (/bots/output).
  const publicRun = ({ unsent: _unsent, sentAt: _sentAt, sawAgent: _sawAgent, sawBusy: _sawBusy, reopened: _reopened, tail, ...run }) => ({ ...run, output: tail.length > 0 });
  const outputOf = (id) => state.runs.find(run => run.id === id)?.tail ?? [];
  function snapshot(since) {
    const rev = `${boot}:${revision}`;
    return since === rev ? { rev } : { rev, bots: state.bots.map(publicBot), jobs: state.jobs, runs: state.runs.map(publicRun) };
  }

  const handlers = {
    "/bots/save": (body) => {
      onlyKeys(body, ["id", "name", "agent", "host", "cwd", "brief", "memory", "mascot", "color"]);
      const fields = readFields(body);
      const twin = state.bots.find(bot => bot.id !== body.id && bot.name.toLowerCase() === fields.name.toLowerCase());
      if (twin) throw new BotError(`There is already a bot called ${twin.name}.`, 409);
      if (body.id === undefined) {
        if (state.bots.length >= BOT_LIMITS.bots) throw new BotError(`You can have at most ${BOT_LIMITS.bots} bots.`, 409);
        const bot = { id: crypto.randomUUID(), ...freeLook(state.bots, random), ...fields, paused: false, createdAt: now(), session: null, conversation: null, renew: false, untold: false };
        state.bots.push(bot);
        changed();
        return { id: bot.id };
      }
      const bot = requireBot(body.id);
      const moved = fields.host !== bot.host;
      if (moved && activeRun(bot.id)) throw new BotError(`${bot.name} is working. Stop it before moving it to another device.`, 409);
      const elsewhere = moved || fields.cwd !== bot.cwd || fields.agent.id !== bot.agent.id || fields.agent.account !== bot.agent.account;
      // A running agent keeps how it was started, so the next run starts it again;
      // a conversation belongs to its agent, account and folder.
      if (elsewhere || fields.agent.mode !== bot.agent.mode || fields.brief !== bot.brief) bot.renew = bot.session !== null;
      Object.assign(bot, fields, elsewhere ? { conversation: null } : {}, moved ? { session: null, renew: false } : {});
      changed();
      return { id: bot.id };
    },
    "/bots/open": (body) => { onlyKeys(body, ["id"]); return openSession(body.id); },
    "/bots/remove": async (body) => {
      onlyKeys(body, ["id", "closeSession"]);
      const bot = requireBot(body.id);
      if (body.closeSession === true && bot.session) {
        const output = await device.output(bot.host).catch(() => null);
        if (output === null) throw new BotError("Its device does not answer, so its session was not closed.", 503);
        if (output.some(row => row.session === bot.session)) await device.close(bot.session, bot.host);
      }
      for (const run of runsOf(bot.id)) { run.endedAt ??= now(); watches.delete(run.id); }
      state.bots = state.bots.filter(item => item !== bot);
      state.jobs = state.jobs.filter(job => job.botId !== bot.id);
      state.runs = state.runs.filter(run => run.botId !== bot.id);
      onGone(bot.id);
      try { history.forget(bot.id); } catch (error) { log(`PzzaCode agent: could not clear the bot's history (${error.code ?? error.message})`); }
      changed();
      return { ok: true };
    },
    "/bots/pause": (body) => {
      onlyKeys(body, ["id", "paused"]);
      const bot = requireBot(body.id);
      if (typeof body.paused !== "boolean") throw new BotError("Invalid bot request.");
      bot.paused = body.paused;
      // Coming back never replays what passed meanwhile.
      if (!bot.paused) for (const job of state.jobs) if (job.botId === bot.id && job.enabled && job.nextAt !== null && job.nextAt <= now()) {
        job.nextAt = nextBotRun(job.when, now(), job.nextAt);
        if (job.nextAt === null) job.enabled = false;
      }
      changed();
      return { ok: true };
    },
    "/bots/ask": (body) => {
      onlyKeys(body, ["id", "prompt", "when", "catchUp"]);
      const bot = requireBot(body.id);
      const prompt = readPrompt(body.prompt);
      if (body.when === undefined) {
        const run = enqueue(bot, prompt);
        changed();
        void tick();
        return { runId: run.id };
      }
      const job = schedule({ id: crypto.randomUUID(), botId: bot.id, createdAt: now(), lastAt: null }, prompt, body);
      if (state.jobs.filter(item => item.botId === bot.id).length >= BOT_LIMITS.jobs) throw new BotError(`${bot.name} already has ${BOT_LIMITS.jobs} jobs.`, 409);
      state.jobs.push(job);
      changed();
      return { jobId: job.id };
    },
    "/bots/job": (body) => {
      onlyKeys(body, ["id", "action", "prompt", "when", "catchUp", "enabled"]);
      const job = requireJob(body.id);
      if (body.action === "remove") {
        state.jobs = state.jobs.filter(item => item !== job);
      } else if (body.action === "run") {
        enqueue(requireBot(job.botId), job.prompt, job);
        void tick();
      } else if (body.action === "update") {
        Object.assign(job, schedule(job, readPrompt(body.prompt), body));
      } else if (body.action === "enable" && typeof body.enabled === "boolean") {
        const nextAt = nextBotRun(job.when, now());
        if (body.enabled && nextAt === null) throw new BotError("That time has passed. Pick a new one.");
        Object.assign(job, { enabled: body.enabled, nextAt: body.enabled ? nextAt : null });
      } else throw new BotError("Invalid bot request.");
      changed();
      return { ok: true };
    },
    "/bots/stop": async (body) => {
      onlyKeys(body, ["id"]);
      const run = state.runs.find(item => item.id === body.id);
      const bot = run && botOf(run.botId);
      if (!bot) throw new BotError("That run no longer exists.", 404);
      if (run.endedAt !== null) return { ok: true };
      if (run.state === "queued") { settle(run, "stopped", "Taken off the list."); return { ok: true }; }
      if (bot.session) await device.interrupt(bot.host, bot.session, bot.agent.id);
      if (run.endedAt === null) settle(run, "stopped", null, bot.session ? await device.screen(bot.host, bot.session).catch(() => null) : null);
      return { ok: true };
    },
    "/bots/screen": async (body) => {
      onlyKeys(body, ["id"]);
      const bot = requireBot(body.id);
      if (!bot.session) return { lines: [] };
      return { lines: (await device.screen(bot.host, bot.session)).slice(-BOT_LIMITS.tailLines) };
    },
    "/bots/output": (body) => {
      onlyKeys(body, ["id"]);
      return { lines: outputOf(body.id) };
    },
    /** How much each bot did on each day of a year. */
    "/bots/calendar": (body) => {
      onlyKeys(body, ["year", "zone"]);
      if (!Number.isInteger(body.year) || body.year < 2000 || body.year > 9999 || (body.zone !== undefined && !isTimeZone(body.zone))) throw new BotError("Choose a year.");
      return { days: history.days(body.year, body.zone) };
    },
    /** What they did, newest first: of one bot or all, in a stretch of time or ever. */
    "/bots/history": (body) => {
      onlyKeys(body, ["bot", "from", "to", "skip", "limit"]);
      const { bot, from, to, skip = 0, limit = 50 } = body;
      if ((bot !== undefined && typeof bot !== "string") || [from, to].some(at => at !== undefined && !isTime(at)) || !Number.isInteger(skip) || skip < 0 || !Number.isInteger(limit) || limit < 1 || limit > BOT_LIMITS.historyPage) throw new BotError("Invalid bot request.");
      return history.list({ bot, from, to, skip, limit });
    },
    "/bots/question": async (body) => {
      onlyKeys(body, ["id"]);
      return { question: await question(body.id) };
    },
    "/bots/answer": async (body) => {
      onlyKeys(body, ["id", "mark", "option"]);
      return { answered: await answer(body.id, body.mark, body.option) };
    },
  };

  function schedule(job, prompt, body) {
    const when = readBotSchedule(body.when);
    if (!when) throw new BotError("Choose when the bot should do this.");
    if (body.catchUp !== undefined && typeof body.catchUp !== "boolean") throw new BotError("Invalid bot request.");
    const nextAt = nextBotRun(when, now());
    if (nextAt === null) throw new BotError("That time has passed. Pick a new one.");
    return { ...job, prompt, when, enabled: true, catchUp: body.catchUp ?? true, nextAt };
  }

  /** Follows a session the user renamed, so its bot does not lose it. */
  function sessionRenamed(host, from, to) {
    const bot = state.bots.find(item => item.host === (host ?? "") && item.session === from);
    if (!bot) return;
    bot.session = to;
    changed();
  }

  async function router(req, res, url, json) {
    if (url.pathname === "/bots") {
      if (req.method !== "GET") json(res, 405, { error: "Use GET." });
      else json(res, 200, snapshot(url.searchParams.get("since")));
      return true;
    }
    if (!Object.hasOwn(handlers, url.pathname)) return false;
    if (req.method !== "POST") { json(res, 405, { error: "Use POST." }); return true; }
    const { readBody } = await import("./http.js");
    try { json(res, 200, await handlers[url.pathname](await readBody(req))); }
    catch (error) { json(res, error.status ?? 503, { error: error instanceof Error ? error.message : "This bot action is unavailable." }); }
    return true;
  }

  return {
    router, tick, snapshot, outputOf, sessionRenamed, nextWork, stop, question, answer,
    handle: (route, body) => handlers[route](body),
    start: () => { timer = setInterval(() => void tick(), TICK_MS); },
  };
}
