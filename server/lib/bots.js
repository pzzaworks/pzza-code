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
import os from "node:os";
import path from "node:path";
import { STATE_DIR } from "./config.js";
import { SSH_TOKEN } from "./shell.js";
import { createDeviceSession } from "./session-create.js";
import { paneOutputActivity, sessionActivity, terminateSession } from "./tmux.js";
import { redactTerminalOutput } from "./terminal-redaction.js";
import { agentLastWords, agentReply, lastMessageStart, replyWords, writtenReply } from "./agent-last-words.js";
import { createBotHistory, historyEntry } from "./bot-history.js";
import { findConversation, keepsRecords } from "./bot-replies.js";
import { wakeupSchedule, wakeupsToCome } from "./bot-wakeups.js";
import { agentForProgram, agentTakesPrompt, agentTakesSystem, sessionAgent, sessionPromptError, validAgentAccount, validAgentSessionId } from "./session-agents.js";
import { browserOnHere } from "./agent-browser.js";
import { EXTENSIONS_UPDATE_MS, readExtensions } from "./agent-extensions.js";
import { carryFolder, carryMemory, underHome } from "./bot-move.js";
import { carryExtensions } from "./extensions-carry.js";
import { bringBack, carriedFiles, filesNamedIn, portablePaths, readBotFiles, readBotReads, sizesOf, takeAlong } from "./bot-files.js";
import { freeLook, isBotMascot, isMascotColor } from "./bot-mascots.js";
import { isTimeZone, nextBotRun, readBotSchedule } from "./bot-schedule.js";
import { readChoices, readFolderTrust, screenAsks } from "./agent-questions.js";
import { interruptSession, pasteText, pasteToSession, pressKeys, readSessionScreen } from "./bot-terminal.js";

export const BOT_LIMITS = {
  bots: 60, jobs: 40, name: 40, brief: 8000, prompt: 6000, runs: 30, queued: 20,
  tailLines: 60, tailChars: 4000, replyLines: 240, replyChars: 12000, historyPage: 200, fileBytes: 64 * 1024 * 1024,
};
const TICK_MS = 4000;
/** While a bot works it is looked at this often, so its answer is out as soon as it is there. */
const WORKING_TICK_MS = 1000;
/** No output for this long means an agent that does not report its turns has stopped. */
export const BOT_QUIET_MS = 12000;
/** A freshly started agent draws its input within this much silence. */
const READY_QUIET_MS = 4000;
/** No answer comes sooner; until then a reading may be from before the order. */
const FIRST_ANSWER_MS = 3000;
/** An agent never seen running by now did not start. */
const START_LIMIT_MS = 90000;
/** How often the records of an agent that does not say which conversation it is in are gone through. */
const SEARCH_MS = 2000;
/** An agent whose records have the order but no answer to it is still at it, however quiet, for this long. */
const SILENT_MS = 60000;
/** Columns and rows of a bot's pane until someone opens it: agents that draw the whole pane show no more than fits. */
const PANE = [100, 100];
/** How often sessions are looked at for an agent that was opened again without its system prompt, and then for it to rest. */
const PROMPT_LOOK_MS = 20000, PROMPT_WAIT_MS = 5000;
/** How often the plugins, skills and MCP servers of the bots' agents are looked at, and how long a session rests before it is opened again for new ones. */
const EXTENSIONS_LOOK_MS = 2 * 60000, EXTENSIONS_QUIET_MS = 60000, EXTENSIONS_REST_LOOK_MS = 20000;
/** Once per this long at most, in case something keeps writing to them. */
const EXTENSIONS_AGAIN_MS = 30 * 60000;
/** A session a bot left on another device is looked at this often, and closed once it was quiet for a while. */
const LEFT_LOOK_MS = 30000, LEFT_QUIET_MS = 60000;
/** One that cannot be closed by then stays, and no longer keeps its bot from moving on. */
const LEFT_WAIT_MS = 10 * 60000;
/** A session missing for this long counts as closed. */
const GONE_MS = 12000;
/** A device out of reach for this long ends the run. */
const LOST_MS = 15 * 60000;
/** How often a run waiting for the user's answer is worth another look while PzzaCode is closed. */
const ANSWER_CHECK_MS = 5 * 60000;
/** How long a session opened on a new device is watched for a question before its first order. */
const FIRST_LOOKS = 20, LOOK_MS = 2000;
/** How often an agent that keeps asking whether to trust its folder is answered before it is left to the user. */
const TRUST_TRIES = 3;
/** A job due sooner than this is done before its bot moves to another home. */
const DUE_SOON_MS = 60000;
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
  // A bot can live on the device it works on, which then runs it by itself (bot-homes.js).
  const home = value.home ?? "";
  if (home !== "" && home !== host) throw new BotError("A bot can only live on this device or on the one it works on.");
  const { cwd } = value;
  if (typeof cwd !== "string" || cwd.length > 4096 || CONTROL.test(cwd) || !(cwd.startsWith("/") || cwd === "~" || cwd.startsWith("~/"))) throw new BotError("Choose the folder the bot works in.");
  const brief = value.brief ?? "";
  if (value.memory !== "keep" && value.memory !== "fresh") throw new BotError("Choose whether the bot keeps its conversation.");
  if (value.mascot !== undefined && !isBotMascot(value.mascot)) throw new BotError("Choose one of the mascots.");
  if (value.color !== undefined && !isMascotColor(value.color)) throw new BotError("Choose one of the colors.");
  return { name, agent: readAgent(value.agent), host, home, cwd: host ? portablePaths(cwd) : cwd, brief: readSystem(brief), memory: value.memory, files: readBotFiles(value.files), declined: readBotFiles(value.declined), reads: readBotReads(value.reads), ...(value.mascot !== undefined ? { mascot: value.mascot } : {}), ...(value.color !== undefined ? { color: value.color } : {}) };
}

function readPrompt(value) {
  const prompt = typeof value === "string" ? pasteText(value) : "";
  if (!prompt) throw new BotError("Say what the bot should do.");
  if (prompt.length > BOT_LIMITS.prompt) throw new BotError(`A job can have at most ${BOT_LIMITS.prompt} characters.`);
  return prompt;
}

/**
 * A bot's system prompt with the files that go with it. The agent reads those
 * itself, so a change in one counts from the next conversation on.
 */
export function systemOf({ brief, reads = [], host }) {
  if (!reads.length) return brief;
  const files = reads.map(file => `- ${host ? file : path.join(os.homedir(), file.slice(2))}`).join("\n");
  return `${brief ? `${brief}\n\n` : ""}These files belong to your instructions. Read them before you start, and look into a folder when a job needs it:\n${files}`;
}

/**
 * What the agent is told. One that cannot be started with a system prompt
 * reads it at the start of a new conversation instead, once. A slash command
 * goes alone, or the agent would read it as text.
 */
export function botMessage(bot, prompt, opening) {
  const system = systemOf(bot);
  if (!system || !(bot.retell || (opening && !agentTakesSystem(sessionAgent(bot.agent.id)))) || /^[/$!]/.test(prompt)) return prompt;
  return `Your standing instructions: ${system}\n\nYour task now: ${prompt}`;
}

/**
 * Agents that take a system prompt only for a new conversation. Codex holds on
 * to one it had open, also after its session was closed, and does not open it
 * with other settings; there the prompt goes with the next order.
 */
const SYSTEM_AT_START_ONLY = new Set(["codex"]);

/** The agent in a session's foreground, from its activity row. */
const rowAgent = (row) => (row ? sessionAgent(row.command)?.id ?? agentForProgram(row.command) ?? sessionAgent(row.effectiveProvider)?.id : undefined);
const atShell = (row) => SHELLS.has(String(row?.command ?? "").toLowerCase().replace(/^-/, "").split("/").pop());

/** The last thing the agent said in a run, in one line. */
const saidIn = (run, bot) => {
  if (run.endedAt === null || !bot) return null;
  return run.reply ? replyWords(run.reply) : run.tail.length ? agentLastWords(run.tail, bot.agent.id) : null;
};
/** All of it, to be read. Runs from before it was kept have only their screen. */
const replyOf = (run, bot) => run.reply ?? (bot ? agentReply(run.tail, bot.agent.id, run.prompt) : []);
const isBlock = (value) => isObject(value) && typeof value.fixed === "boolean" && typeof value.text === "string";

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
    const fields = readFields({ ...value, home: value.home === value.host ? value.home : "", files: savedFiles(value.files), declined: savedFiles(value.declined), reads: savedFiles(value.reads, readBotReads), mascot: isBotMascot(value.mascot) ? value.mascot : undefined, color: isMascotColor(value.color) ? value.color : null });
    return {
      id: value.id, ...fields, paused: value.paused === true, createdAt: value.createdAt,
      session: typeof value.session === "string" && value.session ? value.session : null,
      conversation: validAgentSessionId(sessionAgent(fields.agent.id), value.conversation) ? value.conversation : null,
      renew: value.renew === true, untold: value.untold === true, retell: value.retell === true, move: savedMove(value.move), left: savedLeft(value.left),
      away: value.away === true, browser: value.browser === true, trusted: value.trusted === true, extensions: typeof value.extensions === "string" ? value.extensions : null,
      handed: savedPath(value.handed), remark: typeof value.remark === "string" ? value.remark.slice(0, 2000) : null,
    };
  } catch { return null; }
}
/** A list that is no longer valid is no reason to lose the bot. */
function savedFiles(value, read = readBotFiles) {
  try { return read(value); } catch { return []; }
}
const savedPath = (value) => (typeof value === "string" && /^\/[^\u0000-\u001f\u007f]{1,1000}$/.test(value) ? value : null);
/** A move to another device that was not finished yet, with the device it left and what it had there. */
function savedMove(value) {
  if (!isObject(value)) return null;
  const { from } = value;
  if (!isObject(from) || typeof from.host !== "string" || (from.host !== "" && !SSH_TOKEN.test(from.host)) || typeof from.cwd !== "string") return { from: null };
  try {
    const agent = readAgent(from.agent), text = (item) => (typeof item === "string" && item ? item : null);
    return { from: { host: from.host, files: savedFiles(from.files), cwd: from.cwd, agent, conversation: text(from.conversation), session: text(from.session) } };
  } catch { return { from: null }; }
}

/** Sessions it left open on devices it worked on before. */
function savedLeft(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => isObject(item) && typeof item.session === "string" && item.session && (item.host === "" || (typeof item.host === "string" && SSH_TOKEN.test(item.host)))).map(({ host, session, since }) => ({ host, session, since: isTime(since) ? since : Date.now() }));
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
    reply: Array.isArray(value.reply) && value.reply.length ? value.reply.filter(isBlock).map(({ fixed, text }) => ({ fixed, text })) : null, ...(value.before === null || typeof value.before === "string" ? { before: value.before } : {}),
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
  create: (body, options) => createDeviceSession(body, undefined, undefined, { size: PANE, ...options }), close: (session, host) => terminateSession(session, undefined, host),
  activity: sessionActivity, output: paneOutputActivity, paste: pasteToSession, screen: readSessionScreen, interrupt: interruptSession, press: pressKeys,
  conversation: findConversation, extensions: readExtensions,
};
const FILES = { takeAlong, bringBack };
const CARRY = { folder: carryFolder, extensions: carryExtensions, memory: carryMemory };

/** `onNews` hears of a run that ended or stopped to ask, for whoever has no window to show it; `onGone` of a deleted bot. */
export function createBots({ store = createBotStore(), device = DEVICE, now = Date.now, log = console.error, onNews = () => {}, onGone = () => {}, settleScreen = () => new Promise(resolve => setTimeout(resolve, 400)), history = store.history ?? createBotHistory(null, { now }), random = Math.random, files = FILES, around = CARRY, browserHere = browserOnHere, pause = (ms) => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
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
  // Per bot, the copying of its files under way; and how its move to another
  // device goes, or what went wrong with its files, until that is settled.
  const carries = new Map();
  const setups = new Map();
  /** Runs whose files are on their device. */
  const brought = new Set();
  /** Per bot, the conversation it is in, for agents that cannot go back to one by its name. */
  const talks = new Map();
  /** Bots whose agent got its system prompt back, by being started again or with an order. */
  const retold = new Set();
  /** When sessions were looked at for their system prompts, since when each is quiet, and those on other devices that are done with. */
  let promptsAt = -Infinity;
  const calm = new Map(), prompted = new Set();
  /**
   * Plugins, skills and MCP servers: when they were looked at and the look under
   * way; per bot the new mark seen once, and the one seen twice, which its agent
   * runs without; since when its session is quiet, and when it was opened again.
   */
  let extensionsAt = -Infinity, extensionsRestAt = -Infinity, extensionsLook = null;
  const arriving = new Map(), behind = new Map(), still = new Map(), reloaded = new Map();
  /** When the sessions bots left were looked at, and since when each is quiet. */
  let leftAt = -Infinity;
  const rests = new Map();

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
  const knownBot = (id) => { const bot = botOf(id); if (!bot) throw new BotError("That bot no longer exists.", 404); return bot; };
  const requireBot = (id) => { const bot = knownBot(id); if (bot.away) throw new BotError(`${bot.name} is moving to another device. Try again in a moment.`, 409); return bot; };
  const requireJob = (id) => { const job = state.jobs.find(item => item.id === id); if (!job) throw new BotError("That job no longer exists.", 404); requireBot(job.botId); return job; };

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
      note: null, said: null, tail: [], reply: null, unsent: false, sentAt: null, sawAgent: false, sawBusy: false, reopened: false,
    };
    state.runs.push(run);
    return run;
  }

  function settle(run, outcome, note = null, lines = null, reply = null) {
    watches.delete(run.id);
    brought.delete(run.id);
    const clean = (text) => redactTerminalOutput(text, { keepIdentifiers: true }).text;
    const bot = botOf(run.botId);
    if (lines) {
      const shown = clean(lines.slice(-BOT_LIMITS.replyLines).join("\n")).split("\n");
      run.tail = keptScreen(shown);
      if (!reply && bot) run.reply = agentReply(shown, bot.agent.id, thereToo(bot, run.prompt));
    }
    if (reply) run.reply = writtenReply(clean(reply));
    if (!run.reply?.length) run.reply = null;
    Object.assign(run, { state: outcome, note, endedAt: now(), unsent: false });
    run.said = saidIn(run, bot);
    remember(run);
    changed();
    tell(run);
    if (bot && run.sentAt && takesFiles(bot) && !carries.has(bot.id)) carry(bot, signal => fetchBack(bot, signal));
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
    if (bot && ["done", "failed", "waiting"].includes(run.state)) onNews({ bot: bot.name, botId: bot.id, runId: run.id, agent: bot.agent.id, state: run.state, note: run.note, prompt: run.prompt, reply: replyOf(run, bot), output: run.tail.length > 0 });
  }

  // ---------------------------------------------------------------- its files and its device

  const takesFiles = (bot) => bot.host !== "" && carriedFiles(bot).length > 0;

  function setUp(bot, value) {
    if (value) setups.set(bot.id, value); else if (!setups.delete(bot.id)) return;
    changed();
  }

  /** Copies in the background, one thing at a time per bot, so no other bot waits for it. */
  function carry(bot, work) {
    const control = new AbortController();
    const done = work(control.signal)
      .catch(error => { if (!control.signal.aborted) log(`PzzaCode agent: files of ${bot.name} (${error.message})`); })
      .finally(() => { carries.delete(bot.id); if (!stopped) void tick(); });
    carries.set(bot.id, { done, stop: () => control.abort() });
  }

  async function fetchBack(bot, signal) {
    try {
      await files.bringBack(bot.host, bot.id, carriedFiles(bot), { signal });
      if (setups.get(bot.id)?.state === "failed") setUp(bot, null);
    } catch (error) {
      if (!signal.aborted) setUp(bot, { state: "failed", note: `${error.message} What it changed comes back before its next job.` });
    }
  }

  async function bringAlong(bot, run, signal) {
    try {
      await files.takeAlong(bot.host, bot.id, carriedFiles(bot), { signal });
      if (run.endedAt === null) brought.add(run.id);
      if (setups.get(bot.id)?.state === "failed") setUp(bot, null);
    } catch (error) {
      if (!signal.aborted && run.endedAt === null) settle(run, "failed", error.message);
    }
  }

  const listed = (names) => `${names.slice(0, 8).join(", ")}${names.length > 8 ? ` and ${names.length - 8} more` : ""}`;

  /**
   * Brings what is around a bot to its new device: its folder, which it cannot
   * work without, then its agent's plugins, skills and MCP servers and what it
   * remembers. Returns what the user should know of those last three.
   */
  async function bringAround(bot, from, signal) {
    const to = { host: bot.host, cwd: bot.cwd, agent: bot.agent }, said = [];
    const reason = (error) => String(error.message).replace(/[.\s]*$/, ".");
    setUp(bot, { state: "folder", note: null });
    const folder = await around.folder({ from, to });
    if (folder?.env) said.push(`The .env files of ${underHome(bot.cwd)} hold keys, so they stayed on its last device. Sync can copy them.`);
    if (signal.aborted) return said;
    setUp(bot, { state: "extensions", note: null });
    try {
      const { keyed, failed } = await around.extensions({ from, to });
      if (keyed.length) said.push(`These MCP servers hold a key, so add them there yourself: ${listed(keyed)}.`);
      if (failed.length) said.push(`These could not be added there: ${listed(failed)}.`);
    } catch (error) { said.push(`Its plugins, skills and MCP servers could not be brought along. ${reason(error)}`); }
    if (signal.aborted || bot.session !== null || bot.memory !== "keep" || !(from.conversation || from.session)) return said;
    setUp(bot, { state: "memory", note: null });
    try {
      const kept = await around.memory({ from, to });
      if (signal.aborted) return said;
      bot.conversation = kept?.conversation ?? null;
      bot.handed = kept?.handed ?? null;
      if (!kept && from.conversation) said.push("Its conversation was not found on its last device, so it begins a new one.");
    } catch (error) { said.push(`Its conversation could not be brought along, so it begins a new one. ${reason(error)}`); }
    return said;
  }

  /**
   * Gets a bot ready on the device it moved to: what it changed on the last
   * one comes back, its files and all it needs around it go along, and its
   * session is opened, so what its agent asks in a new place is asked now and
   * not at its first job.
   */
  async function settleIn(bot, signal) {
    const { from } = bot.move;
    const remarks = [];
    try {
      setUp(bot, { state: "copying", note: null });
      if (from?.host && from.files.length) await files.bringBack(from.host, bot.id, from.files, { signal }).catch(error => { if (signal.aborted) throw error; remarks.push("Its last device did not answer, so what it changed there since its last job stayed there."); });
      if (takesFiles(bot)) await files.takeAlong(bot.host, bot.id, carriedFiles(bot), { signal });
      if (signal.aborted) return;
      if (from && from.host !== bot.host) remarks.push(...await bringAround(bot, from, signal));
      // Back where it was before anything of it had gone.
      else if (from && bot.session === null && bot.memory === "keep" && from.agent.id === bot.agent.id) bot.conversation = from.conversation;
      if (signal.aborted) return;
      const remark = remarks.join(" ") || null;
      if (bot.host && bot.session === null) {
        setUp(bot, { state: "opening", note: null });
        await openSession(bot.id);
      }
      let agentRuns = !bot.host || !bot.session;
      for (let look = 0; bot.host && bot.session && look < FIRST_LOOKS && !signal.aborted; look++) {
        const [lines, rows] = await Promise.all([device.screen(bot.host, bot.session).catch(() => null), device.activity(bot.host).catch(() => [])]);
        if (lines && !atDoor(bot, lines) && screenAsks(lines)) { Object.assign(bot, { move: null, remark }); return setUp(bot, { state: "asks", note: null }); }
        const row = rows.find(item => item.session === bot.session);
        agentRuns = !row || !atShell(row) || rowAgent(row) === bot.agent.id;
        if (rowAgent(row) === bot.agent.id && row.launch?.status === "idle") break;
        await pause(LOOK_MS);
      }
      if (signal.aborted) return;
      if (!agentRuns) {
        // Opened again once the user has seen to it.
        await device.close(bot.session, bot.host).catch(() => {});
        bot.session = null;
        throw new BotError(`${sessionAgent(bot.agent.id).label} did not start there. Install it on that device and sign in, then try again.`, 503);
      }
      Object.assign(bot, { move: null, remark });
      setups.delete(bot.id);
      changed();
    } catch (error) {
      if (signal.aborted) return;
      setUp(bot, { state: "failed", note: error.message });
      // Nobody would do them, and trying again every few seconds helps nobody.
      for (const run of runsOf(bot.id)) if (run.state === "queued") settle(run, "failed", error.message);
    }
  }

  /** Whether a move still has something to do by itself; one that failed waits for the user or the next job. */
  const settling = (bot) => bot.move !== null && setups.get(bot.id)?.state !== "failed";

  async function lookAfterMoves() {
    for (const bot of state.bots) if (settling(bot) && !carries.has(bot.id) && !activeRun(bot.id)) carry(bot, signal => settleIn(bot, signal));
    // Answered meanwhile, there or in its session.
    await Promise.all(state.bots.filter(bot => setups.get(bot.id)?.state === "asks").map(async bot => {
      const lines = bot.session ? await device.screen(bot.host, bot.session).catch(() => null) : [];
      if (lines && !screenAsks(lines)) setUp(bot, null);
    }));
  }

  // ---------------------------------------------------------------- due jobs

  function collectDue() {
    const time = now();
    let any = false;
    for (const job of state.jobs) {
      if (!job.enabled || job.nextAt === null || job.nextAt > time) continue;
      const bot = botOf(job.botId);
      if (bot.away) continue;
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
          note: "PzzaCode was closed or this machine was asleep.", said: null, tail: [], reply: null, unsent: false, sentAt: null, sawAgent: false, sawBusy: false, reopened: false,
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

  /** On another device the home folder has another name. */
  const thereToo = (bot, text) => (bot.host ? portablePaths(text) : text);

  const answerId = (found) => (found?.reply ? `${found.id}/${found.reply.id}` : null);
  const talkOf = (bot) => bot.conversation ?? talks.get(bot.id) ?? null;
  /**
   * The bot's conversation in its agent's own records as { id, reply }, null
   * when it is not there, undefined when that cannot be known. With a `run`
   * it is the one where that is the newest order.
   */
  async function inRecords(bot, run = null) {
    const { id: agent, account } = bot.agent;
    if (!keepsRecords(agent)) return undefined;
    const about = { agent, account, cwd: bot.cwd, id: talkOf(bot), ...(run ? { order: thereToo(bot, run.prompt), since: run.startedAt ?? run.at } : {}) };
    try { return await device.conversation(bot.host, about); } catch { return undefined; }
  }

  /** An order with where to read what the bot did before it moved, once. A slash command has to come first, so it waits for the next one. */
  const withPast = (bot, message, prompt) => (bot.handed && !/^[/$!]/.test(prompt) ? `What you did and were told so far, on the device you worked on before, is in ${bot.handed}. Read it first.\n\n${message}` : message);

  /** Types an order into the bot's session. After a slash command its system prompt still waits to be read. */
  async function say(bot, run, opening) {
    const message = botMessage(bot, run.prompt, opening);
    if (bot.retell && message !== run.prompt) { bot.retell = false; retold.add(bot.id); }
    // Whatever it says next is the answer to this.
    const before = await inRecords(bot);
    if (before !== undefined) run.before = answerId(before);
    const past = withPast(bot, message, run.prompt);
    await device.paste(bot.host, bot.session, thereToo(bot, past));
    bot.untold = opening && message === run.prompt;
    if (past !== message) bot.handed = null;
    changed();
  }

  /** The conversation a bot goes on with in a new session, or null when it begins another. */
  const lastConversation = (bot) => (bot.memory === "keep" && !bot.renew && bot.conversation && sessionAgent(bot.agent.id).resume.byId ? bot.conversation : null);

  /**
   * What the agent in a session planned for itself, as { jobs, all }: jobs for
   * the bot, and whether they are all of it. Null when that cannot be read.
   */
  async function plannedIn(host, row) {
    const id = rowAgent(row) === "claude" ? row.launch?.conversation : null;
    if (!id) return { jobs: [], all: true };
    let found;
    try { found = await device.conversation(host, { agent: "claude", account: row.launch.account ?? undefined, cwd: "", id }); } catch { return null; }
    if (!found) return { jobs: [], all: true };
    if (!found.wakeups) return null;
    const coming = wakeupsToCome(found.wakeups, now());
    const jobs = coming.filter(item => item.id !== "loop" && item.prompt.trim() && item.prompt.length <= BOT_LIMITS.prompt).map(item => ({ prompt: item.prompt.trim(), when: wakeupSchedule(item) })).filter(item => item.when);
    return { jobs, all: jobs.length === coming.length };
  }

  /** Makes them the bot's own jobs, so they go off wherever it works now. */
  function takeOver(bot, planned) {
    for (const { prompt, when } of planned) {
      const own = state.jobs.filter(job => job.botId === bot.id);
      if (own.length >= BOT_LIMITS.jobs || own.some(job => job.enabled && job.prompt === prompt && JSON.stringify(job.when) === JSON.stringify(when))) continue;
      const nextAt = nextBotRun(when, now());
      if (nextAt !== null) state.jobs.push({ id: crypto.randomUUID(), botId: bot.id, createdAt: now(), lastAt: null, prompt, when, enabled: true, catchUp: true, nextAt });
    }
    if (planned.length) changed();
  }

  /** Bots whose new session is watched for the question whether to trust their folder. */
  const entering = new Set();
  /** Bots whose agent did not take the answer in the session they have; the question is the user's then. */
  const shut = new Set();
  /** Whether that question is on the screen and about to be answered. */
  const atDoor = (bot, lines) => entering.has(bot.id) && readFolderTrust(lines, bot.cwd) !== null;

  /**
   * Answers an agent that asks, as it starts, whether to trust the folder the
   * user chose for the bot in the app. Only that question about that folder,
   * and Enter only once the screen shows its plain yes highlighted.
   */
  async function letIn(bot, session) {
    const read = async () => {
      const lines = await device.screen(bot.host, session).catch(() => null);
      return { lines, asked: lines && readFolderTrust(lines, bot.cwd) };
    };
    const here = () => !stopped && bot.trusted && bot.session === session;
    entering.add(bot.id);
    try {
      let tries = 0;
      for (let look = 0; look < FIRST_LOOKS && here(); look++) {
        const { lines, asked } = await read();
        if (!asked) {
          if (tries || (lines && screenAsks(lines))) return;
          const row = (await device.activity(bot.host).catch(() => [])).find(item => item.session === session);
          if (rowAgent(row) === bot.agent.id && row.launch?.status) return;
        } else {
          if (tries++ >= TRUST_TRIES) { shut.add(bot.id); return; }
          // Agents ignore keys in the first moment, and a frame can be half drawn.
          await settleScreen();
          if ((await read()).asked?.mark !== asked.mark || !here()) continue;
          const steps = asked.trust - asked.selected;
          if (steps) {
            await device.press(bot.host, session, Array(Math.abs(steps)).fill(steps < 0 ? "Up" : "Down"));
            await settleScreen();
          }
          const now = (await read()).asked;
          if (now?.mark !== asked.mark || now.selected !== now.trust || !here()) continue;
          await device.press(bot.host, session, ["Enter"]);
        }
        await pause(LOOK_MS);
      }
    } catch { /* its device went away; what is left on the screen is told as any question */ }
    finally { entering.delete(bot.id); }
  }
  /** The same for a session that already stands at the question, also from before PzzaCode was started again. */
  const goOn = (bot) => { if (bot.trusted && bot.session && !bot.renew && !entering.has(bot.id) && !shut.has(bot.id)) void letIn(bot, bot.session); };

  /** Starts a bot's agent in a session of its own, with its first order when that goes on the command line. */
  async function begin(bot, output, reopen, order) {
    // Its own earlier session makes room; the conversation stays in the
    // agent's history (Agent sessions).
    const exists = bot.session !== null && output.some(row => row.session === bot.session);
    // The same conversation goes on in the same terminal.
    const replace = exists && !!reopen;
    if (exists && !replace) {
      const row = (await device.activity(bot.host).catch(() => [])).filter(row => row.session === bot.session).sort((a, b) => Number(b.active) - Number(a.active))[0];
      const planned = await plannedIn(bot.host, row);
      await device.close(bot.session, bot.host);
      takeOver(bot, planned?.jobs ?? []);
    }
    const taken = new Set(output.map(row => row.session));
    if (exists) taken.delete(bot.session);
    const base = botSessionName(bot.name);
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = `${base} ${suffix}`;
    if (replace) name = bot.session;
    const later = !!reopen && SYSTEM_AT_START_ONLY.has(bot.agent.id);
    const system = !later && agentTakesSystem(sessionAgent(bot.agent.id)) ? thereToo(bot, systemOf(bot)) : "";
    const browser = !!sessionAgent(bot.agent.id).browser && (bot.host !== "" ? browserHere() : bot.browser);
    // What the agent is about to load, read while it starts.
    const extensions = device.extensions(bot.host, [bot]).then(marks => marks[bot.id] ?? null, () => null);
    const created = await device.create({
      name, host: bot.host, cwd: bot.cwd,
      agent: { ...bot.agent, ...(system ? { system } : {}), ...(browser ? { browser } : {}), ...(reopen ? { session: reopen } : order !== null ? { prompt: order } : {}) },
    }, { replace });
    Object.assign(bot, { session: name, renew: false, untold: false, retell: later && systemOf(bot) !== "", conversation: reopen });
    bot.extensions = await extensions;
    for (const known of [arriving, behind, still]) known.delete(bot.id);
    talks.delete(bot.id);
    shut.delete(bot.id);
    if (bot.trusted) void letIn(bot, name);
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
      } else goOn(bot);
      return { session: bot.session };
    })();
    const step = work.then(() => {}, () => {}).finally(() => { if (ticking === step) ticking = null; });
    ticking = step;
    return work;
  }

  /**
   * Whether a bot's agent runs without its system prompt: PzzaCode opens the
   * conversations again after an update, and the user can too, and neither
   * passes it on. True when it is to be started again with it; when its
   * conversation could not be opened again that way, its next order brings it.
   * Done once, in case an agent never shows how it was started.
   */
  function lostSystem(bot, row) {
    if (row.system === true) retold.delete(bot.id);
    if (row.system !== false || !systemOf(bot) || retold.has(bot.id)) return false;
    inConversation(bot, row.launch?.conversation);
    retold.add(bot.id);
    if (lastConversation(bot) && !SYSTEM_AT_START_ONLY.has(bot.agent.id)) return true;
    bot.retell = true;
    return false;
  }

  async function start(bot, run, view) {
    const { row, epoch, exists } = bot.session ? reading(view, bot.session) : { row: undefined, epoch: -1, exists: false };
    if (view.output === null) return mark(run, "queued", "Waiting for the device to answer.");
    // A failed move is tried once more for a job.
    if (bot.move && !carries.has(bot.id)) carry(bot, signal => settleIn(bot, signal));
    if (takesFiles(bot) && !carries.has(bot.id) && !brought.has(run.id)) carry(bot, signal => bringAlong(bot, run, signal));
    if (carries.has(bot.id)) return mark(run, "queued", bot.move ? "Getting ready on its device." : "Copying its files.");
    const running = rowAgent(row);
    if (exists && row && !running && !atShell(row)) return mark(run, "queued", "Another program is running in its session.");
    if (exists && !row) return; // the next reading names what runs there
    const idle = row?.launch?.status ? row.launch.status === "idle" : !!running && exists && (await inRecords(bot))?.reply?.done === true;
    if (running && !idle) {
      // An agent that does not report its turns is free once two readings agree.
      const last = watches.get(run.id);
      if (row.launch?.status === "busy" || last?.epoch !== epoch) watches.set(run.id, { epoch, at: now() });
      if (row.launch?.status === "busy" || (last && last.epoch !== epoch)) return mark(run, "queued", "Waiting for its session to be free.");
      if (!last || now() - last.at < READY_QUIET_MS) return;
    }
    watches.delete(run.id);
    const definition = sessionAgent(bot.agent.id);
    if (exists && running === bot.agent.id && bot.memory === "keep" && !bot.renew && !lostSystem(bot, row) && !(behind.has(bot.id) && lastConversation(bot))) {
      // A question left open there would take the message, and its Enter, as the answer.
      const lines = await device.screen(bot.host, bot.session).catch(() => null);
      if (!lines) return mark(run, "queued", "Waiting for the device to answer.");
      if (readFolderTrust(lines, bot.cwd)) goOn(bot);
      if (atDoor(bot, lines)) return;
      if (screenAsks(lines)) {
        Object.assign(run, { startedAt: now(), unsent: true, reopened: true, sawAgent: true });
        return mark(run, "waiting", "It has a question before it can start.");
      }
      Object.assign(run, { state: "working", note: null, startedAt: now(), sentAt: now(), sawAgent: true });
      inConversation(bot, row.launch?.conversation);
      changed();
      try { await say(bot, run, bot.untold); }
      catch (error) { settle(run, "failed", error.message); }
      return;
    }
    Object.assign(run, { state: "starting", note: null, startedAt: now() });
    changed();
    try {
      const reopen = lastConversation(bot);
      const message = thereToo(bot, botMessage(bot, run.prompt, !reopen));
      const past = withPast(bot, message, run.prompt);
      const line = past.replace(/\s*\n\s*/g, " ");
      // On the command line when the agent takes it there; otherwise typed once its input is ready.
      // An order of several lines is always typed, since a command line would join them into one.
      const inline = !reopen && !/\n/.test(run.prompt) && (message === run.prompt || !/\n/.test(systemOf(bot))) && agentTakesPrompt(definition) && sessionPromptError(line) === null;
      const created = await begin(bot, view.output ?? [], reopen, inline ? line : null);
      if (inline && past !== message) bot.handed = null;
      if (created.agentStarted === false) return settle(run, "failed", `${definition.label} could not be started in its session.`);
      // Working only once the agent is seen: until then its command may have failed.
      Object.assign(run, inline ? { sentAt: now(), before: null } : { unsent: true, reopened: !!reopen });
      changed();
    } catch (error) {
      settle(run, "failed", error instanceof Error ? error.message : "Could not start its session.");
    }
  }

  // ---------------------------------------------------------------- following

  async function follow(bot, run, view) {
    const time = now();
    const watch = watches.get(run.id) ?? { epoch: null, movedAt: time, missingAt: null, seenAt: time };
    watches.set(run.id, watch);
    if (view.output === null) {
      if (time - watch.seenAt > LOST_MS) settle(run, "failed", "Lost contact with its device.");
      return;
    }
    const { row, epoch, exists } = reading(view, bot.session);
    watch.seenAt = time;
    if (!exists) {
      watch.missingAt ??= time;
      if (time - watch.missingAt >= GONE_MS) settle(run, "failed", "Its session was closed.");
      return;
    }
    watch.missingAt = null;
    if (epoch !== watch.epoch) { watch.epoch = epoch; watch.movedAt = time; }
    const quiet = time - watch.movedAt;
    const running = rowAgent(row) === bot.agent.id;
    const launch = running ? row.launch : undefined;
    if (running && !run.sawAgent) { run.sawAgent = true; changed(); }
    const going = run.sawAgent ? "working" : "starting";
    if (launch?.status === "busy" && !run.sawBusy && !run.unsent) { run.sawBusy = true; changed(); }
    if (inConversation(bot, launch?.conversation)) changed();

    if (row && !running && atShell(row) && quiet >= READY_QUIET_MS && (run.sawAgent || time - run.startedAt > START_LIMIT_MS)) {
      const lines = await device.screen(bot.host, bot.session).catch(() => null);
      return settle(run, "failed", run.sawAgent ? "The agent closed before it finished." : "The agent did not start. Check that it is installed and signed in.", lines);
    }
    if (run.unsent) {
      if (!running || quiet < READY_QUIET_MS) return;
      const lines = await device.screen(bot.host, bot.session).catch(() => null);
      if (!lines || atDoor(bot, lines)) return;
      if (screenAsks(lines)) return mark(run, "waiting", "It has a question before it can start.");
      Object.assign(run, { unsent: false, state: "working", note: null, sentAt: now() });
      watch.movedAt = now();
      changed();
      try { await say(bot, run, !run.reopened || bot.untold); }
      catch (error) { settle(run, "failed", error.message); }
      return;
    }
    // An agent that is done and wrote its answer down has nothing left to wait for.
    const records = await answerTo(bot, run, watch, launch, time);
    const { reply } = records ?? {};
    if (reply && (launch?.status === "idle" || (!launch?.status && (reply.done || quiet >= READY_QUIET_MS)))) {
      return settle(run, "done", null, await device.screen(bot.host, bot.session).catch(() => null), reply.text);
    }
    // Claude Code says when its turn ends. A status older than the message only
    // counts after a while: the agent may still be reading it.
    const reported = launch?.status === "idle" && quiet >= READY_QUIET_MS && (run.sawBusy || time - run.sentAt > BOT_QUIET_MS);
    if (!reported && quiet < BOT_QUIET_MS) return mark(run, going);
    const lines = await device.screen(bot.host, bot.session).catch(() => null);
    if (!lines || atDoor(bot, lines)) return;
    if (screenAsks(lines)) return mark(run, "waiting", "It needs an answer.");
    // Mid-turn but silent (a long build, a model thinking): still working.
    if (launch?.status === "busy" || !run.sawAgent || (records && !reply && !launch?.status && quiet < SILENT_MS)) return mark(run, going);
    settle(run, "done", null, lines);
  }

  /** Takes note of the conversation a bot is in; whether that is news. */
  function inConversation(bot, id) {
    if (!id || id === talkOf(bot)) return false;
    if (!validAgentSessionId(sessionAgent(bot.agent.id), id)) { talks.set(bot.id, id); return false; }
    bot.conversation = id;
    return true;
  }

  /** What the agent's records have on a run: { reply }, with only an answer to this very order, or null when they do not have it. */
  async function answerTo(bot, run, watch, launch, time) {
    if (run.before === undefined || time - run.sentAt < FIRST_ANSWER_MS) return null;
    // Its agent says where it is and when it is done.
    if (launch?.status) {
      if (launch.status !== "idle" || !launch.conversation) return null;
    } else if (time - (watch.searchedAt ?? 0) < SEARCH_MS) return watch.records ?? null;
    watch.searchedAt = time;
    const found = await inRecords(bot, launch?.status ? null : run);
    if (found && inConversation(bot, found.id)) changed();
    watch.records = found ? { reply: answerId(found) === run.before ? null : found.reply } : null;
    return watch.records;
  }

  /**
   * Closes the sessions bots left on devices they moved away from, so none
   * stays behind for good. One that is busy, asks something or runs another
   * program is left alone; the conversation stays in the agent's history.
   */
  async function closeLeft() {
    const time = now();
    const all = state.bots.flatMap(bot => bot.left.map(item => ({ bot, item })));
    if (!all.length || time - leftAt < LEFT_LOOK_MS) return;
    leftAt = time;
    await Promise.all([...new Set(all.map(({ item }) => item.host))].map(async host => {
      const view = await readDevice(host);
      if (view.output === null) return;
      for (const { bot, item } of all.filter(entry => entry.item.host === host)) {
        const { row, epoch, exists } = reading(view, item.session);
        const key = `${host}\t${item.session}`;
        const forget = () => { rests.delete(key); bot.left = bot.left.filter(other => other !== item); changed(); };
        if (!exists) { forget(); continue; }
        const rest = rests.get(key);
        if (!row || (!rowAgent(row) && !atShell(row)) || row.launch?.status === "busy" || rest?.epoch !== epoch) { rests.set(key, { epoch, at: time }); continue; }
        if (time - rest.at < LEFT_QUIET_MS) continue;
        const lines = await device.screen(host, item.session).catch(() => null);
        if (!lines || screenAsks(lines)) continue;
        // What it planned goes along; a plan that cannot stays, and so does the session.
        const planned = await plannedIn(host, row);
        if (!planned?.all) continue;
        try { await device.close(item.session, host); } catch { continue; }
        takeOver(bot, planned.jobs);
        forget();
      }
    }));
  }

  /**
   * Gives an agent that was opened again without its system prompt the prompt
   * back while it rests, so what it planned for itself is done with it too.
   */
  async function lookAfterPrompts() {
    const time = now();
    if (time - promptsAt < PROMPT_LOOK_MS) return;
    const all = state.bots.filter(bot => systemOf(bot) && bot.session && !bot.away && !bot.renew && !bot.move && !carries.has(bot.id) && !prompted.has(bot.id)
      && agentTakesSystem(sessionAgent(bot.agent.id)) && !SYSTEM_AT_START_ONLY.has(bot.agent.id) && lastConversation(bot) && !runsOf(bot.id).some(run => run.endedAt === null));
    if (!all.length) return;
    promptsAt = time;
    await Promise.all([...new Set(all.map(bot => bot.host))].map(async host => {
      const view = await readDevice(host);
      for (const bot of all.filter(bot => bot.host === host)) {
        const { row, epoch, exists } = reading(view, bot.session);
        if (!exists || rowAgent(row) !== bot.agent.id || row.system === undefined) continue;
        // Only this device opens sessions again while PzzaCode runs here.
        if (row.system) { retold.delete(bot.id); if (host) prompted.add(bot.id); continue; }
        if (retold.has(bot.id)) continue;
        promptsAt = time - PROMPT_LOOK_MS + PROMPT_WAIT_MS;
        const last = calm.get(bot.id);
        if (row.launch?.status === "busy" || last?.epoch !== epoch) { calm.set(bot.id, { epoch, at: time }); continue; }
        if (time - last.at < BOT_QUIET_MS) continue;
        const lines = await device.screen(host, bot.session).catch(() => null);
        if (!lines || screenAsks(lines) || !lostSystem(bot, row)) continue;
        calm.delete(bot.id);
        try { await begin(bot, view.output, lastConversation(bot), null); changed(); }
        catch (error) { log(`PzzaCode agent: could not give a bot its system prompt back (${error.message})`); }
      }
    }));
  }

  /**
   * Looks whether the agents' plugins, skills or MCP servers changed since they
   * started, which also has each device update them. By itself: no bot waits for it.
   */
  function lookAtExtensions() {
    const time = now();
    const all = state.bots.filter(bot => !bot.away && !bot.move);
    if (extensionsLook || time - extensionsAt < EXTENSIONS_LOOK_MS || !all.length) return;
    extensionsAt = time;
    extensionsLook = Promise.all([...new Set(all.map(bot => bot.host))].map(async host => {
      const here = all.filter(bot => bot.host === host);
      const started = new Map(here.map(bot => [bot.id, bot.extensions]));
      const marks = await device.extensions(host, here, EXTENSIONS_UPDATE_MS).catch(() => null);
      if (!marks || stopped) return;
      let first = false;
      for (const bot of here) {
        const mark = marks[bot.id];
        // Started again meanwhile: the next look tells.
        if (!mark || !bot.session || bot.extensions !== started.get(bot.id)) continue;
        if (bot.extensions === null) { bot.extensions = mark; first = true; }
        if (mark === bot.extensions) { arriving.delete(bot.id); behind.delete(bot.id); }
        // Seen twice, so an update under way is done.
        else if (arriving.get(bot.id) === mark) behind.set(bot.id, mark);
        else { arriving.set(bot.id, mark); behind.delete(bot.id); }
      }
      if (first) changed();
    })).finally(() => { extensionsLook = null; });
  }

  /**
   * Opens the conversation of a bot that rests again, so its agent loads the
   * new ones. One that is asked before that starts again with the order; an
   * agent that cannot go back to its conversation gets them in its next one.
   */
  async function loadExtensions() {
    const time = now();
    const all = state.bots.filter(bot => behind.has(bot.id) && bot.session && !bot.away && !bot.renew && !bot.move && !carries.has(bot.id) && lastConversation(bot)
      && time - (reloaded.get(bot.id) ?? -Infinity) >= EXTENSIONS_AGAIN_MS && !runsOf(bot.id).some(run => run.endedAt === null));
    if (!all.length || time - extensionsRestAt < EXTENSIONS_REST_LOOK_MS) return;
    extensionsRestAt = time;
    await Promise.all([...new Set(all.map(bot => bot.host))].map(async host => {
      const view = await readDevice(host);
      for (const bot of all.filter(bot => bot.host === host)) {
        const { row, epoch, exists } = reading(view, bot.session);
        if (!exists || rowAgent(row) !== bot.agent.id) continue;
        const last = still.get(bot.id);
        if (row.launch?.status === "busy" || last?.epoch !== epoch) { still.set(bot.id, { epoch, at: time }); continue; }
        if (time - last.at < EXTENSIONS_QUIET_MS) continue;
        const lines = await device.screen(host, bot.session).catch(() => null);
        if (!lines || screenAsks(lines)) continue;
        reloaded.set(bot.id, time);
        try { await begin(bot, view.output, lastConversation(bot), null); changed(); }
        catch (error) { log(`PzzaCode agent: could not open a bot's conversation again for its new extensions (${error.message})`); }
      }
    }));
  }

  async function advance() {
    collectDue();
    await lookAfterMoves();
    await closeLeft();
    await lookAfterPrompts();
    lookAtExtensions();
    await loadExtensions();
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
      if (bot.away) return [];
      const active = activeRun(bot.id);
      if (carries.has(bot.id) || settling(bot)) return [time];
      const open = active ? [active.state === "waiting" ? time + ANSWER_CHECK_MS : time] : runsOf(bot.id).some(run => run.state === "queued") ? [time] : [];
      return bot.paused ? open : [...open, ...state.jobs.filter(job => job.botId === bot.id && job.enabled && job.nextAt !== null).map(job => job.nextAt)];
    });
    return times.length ? Math.max(time, Math.min(...times)) : null;
  }

  /** Takes no new step and lets the one under way finish, so no session is left half started. */
  async function stop(limitMs = 4000) {
    stopped = true;
    clearInterval(timer);
    // A copy cut short goes on where it was when PzzaCode is back.
    const copies = [...carries.values()];
    for (const item of copies) item.stop();
    let limit;
    await Promise.race([Promise.all([ticking, ...copies.map(item => item.done)]), new Promise(resolve => { limit = setTimeout(resolve, limitMs); })]);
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
    const said = agentReply(clean(lines.slice(0, asked.start).join("\n")).split("\n"), bot.agent.id, thereToo(bot, activeRun(bot.id)?.prompt ?? ""));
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

  // ---------------------------------------------------------------- moving out and in

  /** What a bot still has to do here before it can live on another device, or null. */
  function holdUp(bot) {
    if (runsOf(bot.id).some(run => run.endedAt === null)) return "It is still at work.";
    if (bot.move || carries.has(bot.id) || setups.has(bot.id)) return "It is still getting ready there.";
    if (bot.left.some(item => now() - item.since < LEFT_WAIT_MS)) return "Its last session is still closing.";
    if (!bot.paused && state.jobs.some(job => job.botId === bot.id && job.enabled && job.nextAt !== null && job.nextAt - now() < DUE_SOON_MS)) return "Its next job is about to start.";
    return null;
  }

  /**
   * All there is of a bot, for the device it will live on. It does nothing here
   * from then on, until `drop` (it arrived) or `keep` (it did not). Texts and
   * schedules lose what only holds on this device: its home folder, its clock.
   */
  function release(id) {
    const bot = knownBot(id);
    const wait = bot.away ? null : holdUp(bot);
    if (wait) throw new BotError(`${bot.name} cannot move yet. ${wait}`, 409);
    if (!bot.away) { bot.away = true; changed(); }
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return {
      bot: { ...bot, host: "", home: "", cwd: portablePaths(bot.cwd), brief: portablePaths(bot.brief), conversation: lastConversation(bot) ?? null, away: false, browser: bot.browser || browserHere() },
      jobs: state.jobs.filter(job => job.botId === id).map(job => ({ ...job, prompt: portablePaths(job.prompt), when: job.when.kind === "weekly" && !job.when.zone ? { ...job.when, zone } : job.when })),
      runs: runsOf(id), history: history.of(id),
    };
  }
  function keep(id) {
    const bot = botOf(id);
    if (!bot?.away) return;
    bot.away = false;
    changed();
  }
  /** It lives elsewhere now: nothing of it stays here, and its session goes on. */
  function drop(id) {
    if (!botOf(id)?.away) return;
    leave(id);
    changed();
  }
  /** Undoes an `adopt` that could not be finished: the bot goes on where it was. */
  function giveBack(id) {
    if (!botOf(id)) return;
    leave(id);
    changed();
  }
  function leave(id) {
    setups.delete(id);
    talks.delete(id);
    state.bots = state.bots.filter(item => item.id !== id);
    state.jobs = state.jobs.filter(job => job.botId !== id);
    state.runs = state.runs.filter(run => run.botId !== id);
    try { history.forget(id); } catch (error) { log(`PzzaCode agent: could not clear the bot's history (${error.code ?? error.message})`); }
  }
  /** Takes in a bot another device released; `host` is the device it works on, "" for this one. Doing it again changes nothing. */
  function adopt(given, host = "") {
    const bot = isObject(given) ? savedBot(isObject(given.bot) ? { ...given.bot, host, home: "", away: false, move: null, left: [] } : null) : null;
    if (!bot || !Array.isArray(given.jobs) || !Array.isArray(given.runs) || !Array.isArray(given.history)) throw new BotError("This bot could not be read.");
    const here = botOf(bot.id);
    if (here && !here.away) return;
    const twin = state.bots.find(item => item !== here && item.name.toLowerCase() === bot.name.toLowerCase());
    if (twin) throw new BotError(`There is already a bot called ${twin.name}.`, 409);
    if (!here && state.bots.length >= BOT_LIMITS.bots) throw new BotError(`You can have at most ${BOT_LIMITS.bots} bots.`, 409);
    if (here) leave(bot.id);
    if (host) bot.browser = false;
    bot.mascot ??= freeLook(state.bots, random).mascot;
    const own = (item) => item?.botId === bot.id;
    state.bots.push(bot);
    state.jobs.push(...given.jobs.map(savedJob).filter(own).slice(0, BOT_LIMITS.jobs));
    state.runs.push(...given.runs.map(savedRun).filter(run => own(run) && run.endedAt !== null));
    try { history.take(bot.id, given.history); } catch (error) { log(`PzzaCode agent: could not keep the bot's history (${error.code ?? error.message})`); }
    changed();
  }

  // ---------------------------------------------------------------- requests

  const publicBot = ({ renew: _renew, untold: _untold, retell: _retell, left: _left, browser: _browser, trusted: _trusted, extensions: _extensions, handed: _handed, remark, move, ...bot }) => ({ ...bot, waits: bot.home && !bot.away ? holdUp(botOf(bot.id)) : null, setup: setups.get(bot.id) ?? (move ? { state: "copying", note: null } : remark ? { state: "remark", note: remark } : null) });
  // The list is sent again on every change, so a run's screen is asked for on its own (/bots/output).
  const publicRun = ({ unsent: _unsent, sentAt: _sentAt, sawAgent: _sawAgent, sawBusy: _sawBusy, reopened: _reopened, tail, reply, before: _before, ...run }) => ({ ...run, output: tail.length > 0 || reply !== null });
  const outputOf = (id) => state.runs.find(run => run.id === id)?.tail ?? [];
  function snapshot(since) {
    const rev = `${boot}:${revision}`;
    return since === rev ? { rev } : { rev, bots: state.bots.map(publicBot), jobs: state.jobs, runs: state.runs.map(publicRun) };
  }

  const handlers = {
    "/bots/save": (body) => {
      onlyKeys(body, ["id", "name", "agent", "host", "cwd", "brief", "memory", "mascot", "color", "files", "declined", "reads", "home", "trusted"]);
      // Said by the app's own form, where the user picks the folder. Anyone else
      // who makes a bot or points it at another folder leaves the question to them.
      if (body.trusted !== undefined && typeof body.trusted !== "boolean") throw new BotError("Invalid bot request.");
      // Left out, the files it takes along and where it lives stay as they are.
      const before = botOf(body.id);
      const fields = readFields({ ...body, files: body.files ?? before?.files, declined: body.declined ?? before?.declined, reads: body.reads ?? before?.reads, home: body.home ?? (before && before.host === body.host ? before.home : "") });
      const twin = state.bots.find(bot => bot.id !== body.id && bot.name.toLowerCase() === fields.name.toLowerCase());
      if (twin) throw new BotError(`There is already a bot called ${twin.name}.`, 409);
      if (body.id === undefined) {
        if (state.bots.length >= BOT_LIMITS.bots) throw new BotError(`You can have at most ${BOT_LIMITS.bots} bots.`, 409);
        const bot = { id: crypto.randomUUID(), ...freeLook(state.bots, random), ...fields, paused: false, createdAt: now(), session: null, conversation: null, renew: false, untold: false, retell: false, handed: null, remark: null, left: [], move: fields.host ? { from: null } : null, away: false, browser: false, trusted: body.trusted === true };
        state.bots.push(bot);
        changed();
        if (bot.move) void tick();
        return { id: bot.id };
      }
      const bot = requireBot(body.id);
      const moved = fields.host !== bot.host;
      if (moved && activeRun(bot.id)) throw new BotError(`${bot.name} is working. Stop it before moving it to another device.`, 409);
      const others = carriedFiles(fields).join("\n") !== carriedFiles(bot).join("\n");
      if (moved && setups.get(bot.id)?.state === "opening") throw new BotError(`${bot.name} is just starting on its device. Try again in a moment.`, 409);
      if (moved || (others && fields.host)) {
        carries.get(bot.id)?.stop();
        setups.delete(bot.id);
        // While it is not ready yet, all it had is still on the device before.
        bot.move = { from: bot.move?.from ?? (moved ? { host: bot.host, files: takesFiles(bot) ? carriedFiles(bot) : [], cwd: bot.cwd, agent: bot.agent, conversation: bot.memory === "keep" ? talkOf(bot) : null, session: bot.session } : null) };
        if (!fields.host && !bot.move.from) bot.move = null;
      }
      const placed = moved || fields.cwd !== bot.cwd;
      const elsewhere = placed || fields.agent.id !== bot.agent.id || fields.agent.account !== bot.agent.account;
      // A running agent keeps how it was started, so the next run starts it again;
      // a conversation belongs to its agent, account and folder.
      if (elsewhere || fields.agent.mode !== bot.agent.mode || fields.brief !== bot.brief || fields.reads.join("\n") !== bot.reads.join("\n")) bot.renew = bot.session !== null;
      if (moved && bot.session) bot.left.push({ host: bot.host, session: bot.session, since: now() });
      Object.assign(bot, fields, elsewhere ? { conversation: null, handed: null } : {}, moved ? { session: null, renew: false, remark: null } : {}, { trusted: body.trusted ?? (bot.trusted && !placed) });
      if (body.trusted) { shut.delete(bot.id); goOn(bot); }
      changed();
      if (bot.move) void tick();
      return { id: bot.id };
    },
    "/bots/open": (body) => {
      onlyKeys(body, ["id"]);
      const bot = requireBot(body.id);
      if (carries.has(bot.id) && setups.get(bot.id)?.state !== "opening") throw new BotError(`${bot.name} is still getting ready on its device. Try again in a moment.`, 409);
      return openSession(bot.id);
    },
    /** Tries a move that failed again. */
    "/bots/setup": (body) => {
      onlyKeys(body, ["id"]);
      const bot = requireBot(body.id);
      if (bot.remark) { bot.remark = null; changed(); }
      if (setups.get(bot.id)?.state === "failed") setUp(bot, null);
      if (bot.move) void tick();
      else if (takesFiles(bot) && !carries.has(bot.id)) carry(bot, signal => fetchBack(bot, signal));
      return { ok: true };
    },
    /** The files a bot takes along with their sizes, and those its texts name that could go too. */
    "/bots/files": async (body) => {
      onlyKeys(body, ["id", "files", "text"]);
      if (typeof body.text !== "string" || body.text.length > BOT_LIMITS.brief) throw new BotError("Invalid bot request.");
      const chosen = readBotFiles(body.files);
      const orders = body.id === undefined ? [] : state.jobs.filter(job => job.botId === body.id).map(job => job.prompt);
      const named = filesNamedIn([body.text, ...orders].join("\n")).filter(file => !chosen.some(item => file === item || file.startsWith(`${item}/`)));
      const [files, offered] = await Promise.all([sizesOf(chosen), sizesOf(named)]);
      return { files, named: offered };
    },
    "/bots/remove": async (body) => {
      onlyKeys(body, ["id", "closeSession"]);
      const bot = requireBot(body.id);
      if (body.closeSession === true && bot.session) {
        const output = await device.output(bot.host).catch(() => null);
        if (output === null) throw new BotError("Its device does not answer, so its session was not closed.", 503);
        if (output.some(row => row.session === bot.session)) await device.close(bot.session, bot.host);
      }
      if (body.closeSession === true) {
        for (const { host, session } of bot.left) {
          const output = await device.output(host).catch(() => null);
          if (output?.some(row => row.session === session)) await device.close(session, host).catch(error => log(`PzzaCode agent: could not close a session of a removed bot (${error.message})`));
        }
      }
      carries.get(bot.id)?.stop();
      setups.delete(bot.id);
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
      const run = state.runs.find(item => item.id === body.id);
      return { lines: outputOf(body.id), reply: run ? replyOf(run, botOf(run.botId)) : [] };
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
    /** Its session got another name from the device that shows it. */
    "/bots/renamed": (body) => {
      onlyKeys(body, ["from", "to"]);
      if (typeof body.from !== "string" || typeof body.to !== "string" || !body.to) throw new BotError("Invalid bot request.");
      sessionRenamed("", body.from, body.to);
      return { ok: true };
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
    for (const item of state.bots.flatMap(bot => bot.left)) if (item.host === (host ?? "") && item.session === from) { item.session = to; changed(); }
    const bot = state.bots.find(item => item.host === (host ?? "") && item.session === from);
    if (!bot) return;
    bot.session = to;
    changed();
  }

  /** How long until the next look. */
  const pace = () => (state.runs.some(run => run.state === "queued" || run.state === "starting" || run.state === "working") ? WORKING_TICK_MS : TICK_MS);
  /** Looks again and again, each time a while after the last look ended. An order in between is begun at once. */
  function keepLooking() {
    let last = now();
    timer = setInterval(() => {
      if (ticking || now() - last < pace()) return;
      void tick().then(() => { last = now(); });
    }, WORKING_TICK_MS / 2);
  }

  return {
    tick, pace, start: keepLooking, snapshot, outputOf, sessionRenamed, nextWork, stop, question, answer, release, keep, drop, adopt, giveBack,
    routes: Object.keys(handlers),
    handle: (route, body) => handlers[route](body),
  };
}
