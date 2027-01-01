// Tools for the bots of the Bots window (server/lib/bots.js): making them,
// giving them work now or on a schedule, reading what they did, answering and
// stopping them, and their chats on Telegram. They act on the
// device agent directly, so they work without app control.
import { get, post } from "./agent.js";
import { BOT_MASCOTS } from "../../server/lib/bot-mascots.js";
import { BOT_EVERY_MAX, BOT_EVERY_MIN, isTimeZone, wallMoment, wallTime } from "../../server/lib/bot-schedule.js";
import { SESSION_AGENTS, SESSION_AGENT_IDS } from "../../server/lib/session-agents.js";
import { redactTerminalOutput } from "../../server/lib/terminal-redaction.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ACTIVE = new Set(["starting", "working", "waiting"]);
const RUNS_SHOWN = 10;

const iso = (time) => (time === null || time === undefined ? null : new Date(time).toISOString());
const given = (values) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

// ------------------------------------------------------------------ schedules

/** A tool's schedule as the device agent keeps it; one it does not know is refused there. */
export function readWhen(when) {
  if (!when || typeof when !== "object") throw new Error("Give a schedule.");
  const { kind, at, minutes, time, days, zone } = when;
  if (zone !== undefined && !isTimeZone(zone)) throw new Error(`Unknown time zone: ${zone}. Use a name such as Europe/Istanbul.`);
  if (kind === "every") return { kind, minutes };
  if (kind === "weekly") {
    const unknown = (days ?? []).find(day => !DAYS.includes(day));
    if (unknown !== undefined) throw new Error(`Unknown day: ${unknown}. Use ${DAYS.join(", ")}.`);
    return given({ kind, time, days: (days ?? DAYS).map(day => DAYS.indexOf(day)), zone });
  }
  if (kind !== "once") throw new Error("A schedule is once, every or weekly.");
  const [, date, clock, offset] = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(at ?? "") ?? [];
  // A day the month does not have would quietly become one of the next month.
  const real = date && new Date(`${date}T00:00:00Z`);
  const moment = real && !Number.isNaN(real.getTime()) && real.toISOString().startsWith(date) ? (offset ? Date.parse(at) : wallMoment(`${date}T${clock}`, zone)) : NaN;
  if (!Number.isFinite(moment)) throw new Error("Give the moment as 2027-01-31T09:00, or with an offset such as 2027-01-31T09:00:00+03:00.");
  return given({ kind, at: moment, zone });
}

const shownWhen = (when) => (when.kind === "once" ? { ...when, at: wallTime(when.at, when.zone) }
  : when.kind === "weekly" ? { ...when, days: when.days.map(day => DAYS[day]) } : when);

// ------------------------------------------------------------------ what there is

/** The bot an id or a name stands for; names are unique whatever their case. */
function findBot(list, wanted) {
  const name = String(wanted ?? "").trim().toLowerCase();
  const bot = list.bots.find(item => item.id === wanted) ?? list.bots.find(item => item.name.toLowerCase() === name);
  if (!bot) throw new Error(`There is no bot called ${wanted}. ${list.bots.length ? `Bots: ${list.bots.map(item => item.name).join(", ")}.` : "There are no bots yet."}`);
  return bot;
}
const botCalled = async (wanted) => findBot(await get("/bots"), wanted);

const shownJob = (job) => ({ id: job.id, prompt: job.prompt, when: shownWhen(job.when), enabled: job.enabled, catchUp: job.catchUp, nextAt: iso(job.nextAt), lastAt: iso(job.lastAt) });
const shownRun = async (run) => {
  // What it did is known here also while its device does not answer; only the reply is there.
  let problem;
  const { lines, reply } = run.output ? await post("/bots/output", { id: run.id }).catch(error => { problem = reason(error); return { lines: [], reply: [] }; }) : { lines: [], reply: [] };
  return {
    id: run.id, ...(run.jobId ? { jobId: run.jobId } : {}), prompt: run.prompt, state: run.state, note: run.note,
    askedAt: iso(run.at), startedAt: iso(run.startedAt), endedAt: iso(run.endedAt),
    ...(problem ? { replyProblem: problem } : run.output ? { reply: reply.map(part => part.text).join("\n\n") || lines.join("\n") } : {}),
  };
};

function shownBot(bot, { jobs, runs }) {
  const own = runs.filter(run => run.botId === bot.id);
  const active = own.find(run => ACTIVE.has(run.state));
  const last = own.filter(run => run.endedAt !== null).sort((a, b) => b.endedAt - a.endedAt)[0];
  const next = bot.paused ? [] : jobs.filter(job => job.botId === bot.id && job.enabled && job.nextAt !== null).map(job => job.nextAt);
  return {
    id: bot.id, name: bot.name, state: active?.state ?? (bot.paused ? "paused" : "idle"), paused: bot.paused,
    ...(active ? { doing: active.prompt } : {}), queued: own.filter(run => run.state === "queued").length,
    nextAt: next.length ? iso(Math.min(...next)) : null, last: last ? { state: last.state, endedAt: iso(last.endedAt), note: last.note } : null,
    agent: bot.agent, host: bot.host, home: bot.home, ...(bot.waits ? { homeWaits: bot.waits } : {}), cwd: bot.cwd, session: bot.session,
  };
}

/** The last lines of a bot's terminal, without the secrets that may stand there. */
async function screenOf(bot) {
  const { lines } = await post("/bots/screen", { id: bot.id });
  return redactTerminalOutput(lines.join("\n"), { keepIdentifiers: true }).text.split("\n");
}

/** An error of the device agent without the tool's own words in front. */
const reason = (error) => error.message.replace(/^Agent request failed \(\d+\): /, "");

/** The question a bot waits with, or null; its screen when the question has no options to pick from. */
async function asked(bot) {
  const { question } = await post("/bots/question", { id: bot.id });
  if (question) return { mark: question.mark, text: question.text, options: question.options };
  return { options: [], screen: await screenOf(bot), answerWith: `Open its session ${bot.session} to answer: this question has no options to pick from.` };
}

// ------------------------------------------------------------------ inputs

const text = (maxLength, description) => ({ type: "string", minLength: 1, maxLength, description });
const BOT = text(128, "The bot's name or id, from list_bots");
const JOB = text(128, "Job id, from get_bot");
const PROMPT = text(6000, "What the bot should do. A slash command of its agent works too");
const CATCH_UP = { type: "boolean", description: "When the time passes while this machine sleeps: run once on return (true, the default) or skip that turn" };
const WHEN = {
  type: "object",
  description: "once: { kind, at }. every: { kind, minutes }. weekly: { kind, time, days }, every day when days is left out.",
  properties: {
    kind: { type: "string", enum: ["once", "every", "weekly"] },
    at: { type: "string", maxLength: 40, description: "once: the moment, as 2027-01-31T09:00 on the zone's clock, or with an offset" },
    minutes: { type: "integer", minimum: BOT_EVERY_MIN, maximum: BOT_EVERY_MAX, description: "every: minutes between runs" },
    time: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "weekly: the clock time, as 09:00" },
    days: { type: "array", items: { type: "string", enum: DAYS }, minItems: 1, maxItems: 7, description: "weekly: the days" },
    zone: { type: "string", maxLength: 64, description: "once and weekly: time zone, such as Europe/Istanbul; this device's own when left out" },
  },
  required: ["kind"], additionalProperties: false,
};
const AGENT = {
  type: "object",
  description: "The coding agent behind the bot. Use the mode the user asked for, otherwise one that asks before acting",
  properties: {
    id: { type: "string", enum: [...SESSION_AGENT_IDS] },
    mode: { type: "string", enum: [...new Set(SESSION_AGENTS.flatMap(agent => agent.modes.map(mode => mode.id)))], description: "One of this agent's modes" },
    account: { type: "string", maxLength: 4096, description: "Account folder from list_accounts; empty for the default account" },
  },
  required: ["id", "mode"], additionalProperties: false,
};
const FIELDS = {
  name: text(40, "Its name; no two bots share one"),
  agent: AGENT,
  cwd: text(4096, "The folder it works in: absolute, or under ~"),
  host: { type: "string", maxLength: 128, description: "SSH alias of the device it works on; empty for this device" },
  home: { type: "string", maxLength: 128, description: "Which device runs it. Empty: this one starts its jobs and listens to its Telegram, so it must be on. Same as host: that device does, also while this one is off, with its own sign-ins and browser" },
  systemPrompt: { type: "string", maxLength: 8000, description: "Its system prompt: who it is and the rules it always keeps" },
  files: {
    type: "array", items: { type: "string" }, maxItems: 20,
    description: "Files and folders of this device it takes along to another host, as ~/Projects/app/drafts. Copied there before every job; what it changed comes back after",
  },
  promptFiles: {
    type: "array", items: { type: "string" }, maxItems: 10,
    description: "Like files, for its system prompt: its agent reads them at the start of every conversation",
  },
  memory: { type: "string", enum: ["keep", "fresh"], description: "keep (the default): one conversation that goes on. fresh: a new one for every job" },
  mascot: { type: "string", enum: [...BOT_MASCOTS, "agent"], description: "How it looks; agent is its agent's own mark. A free one is picked when left out" },
  color: { type: "string", pattern: "^(white|#[0-9a-f]{6})$", description: "Its color: white or a soft #rrggbb. A free one is picked when left out" },
};

const account = (agent) => { const { account: folder, ...rest } = agent; return folder ? { ...rest, account: folder } : rest; };
const colorOf = (color) => (color === undefined ? undefined : color === "white" ? null : color);

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const WORK = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const END = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const tool = (name, annotations, description, properties, required, run) => ({
  name, description, annotations, inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false }, run,
});

// ------------------------------------------------------------------ the tools

export const BOT_TOOLS = [
  tool("list_bots", READ, "List the user's PzzaCode bots: named coding agents that work when asked and on a schedule. Each has its state (idle, paused, starting, working, waiting for an answer), what it does now, its next scheduled time, how its last job ended, and its session.", {}, [],
    async () => { const list = await get("/bots"); return { bots: list.bots.map(bot => shownBot(bot, list)) }; }),
  tool("get_bot", READ, "Read one bot in full: its settings, its scheduled jobs, what it did lately with its replies, and the question it waits with, if any.", {
    bot: BOT, runs: { type: "integer", minimum: 1, maximum: 30, description: `How many of its newest runs; ${RUNS_SHOWN} when left out` },
  }, ["bot"], async ({ bot: wanted, runs = RUNS_SHOWN }) => {
    const list = await get("/bots");
    const bot = findBot(list, wanted);
    const own = list.runs.filter(run => run.botId === bot.id).sort((a, b) => b.at - a.at);
    return {
      ...shownBot(bot, list), systemPrompt: bot.brief, promptFiles: bot.reads, memory: bot.memory, files: bot.files, setup: bot.setup, mascot: bot.mascot, color: bot.color ?? "white", createdAt: iso(bot.createdAt),
      question: own.some(run => run.state === "waiting") ? await asked(bot).catch(error => ({ problem: reason(error) })) : null,
      jobs: list.jobs.filter(job => job.botId === bot.id).map(shownJob), runs: await Promise.all(own.slice(0, runs).map(shownRun)),
    };
  }),
  tool("bot_history", READ, "What the bots did, newest first, this year and last: each run with its order and its closing words in short, how it ended and when. get_bot has the newest ones in full.", {
    bot: { ...BOT, description: "The bot's name or id; every bot when left out" },
    from: { type: "string", maxLength: 40, description: "Runs that began at or after this moment, as 2026-12-01 or 2026-12-01T09:00:00+03:00" },
    to: { type: "string", maxLength: 40, description: "Runs that began before this moment" },
    skip: { type: "integer", minimum: 0, description: "How many of the newest to leave out, to read on" },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "How many; 50 when left out" },
  }, [], async ({ bot: wanted, from, to, skip, limit }) => {
    const list = await get("/bots");
    const moment = (text) => {
      if (text === undefined) return undefined;
      const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text);
      if (!Number.isFinite(at) || at <= 0) throw new Error(`Not a moment: ${text}. Give it as 2026-12-01 or 2026-12-01T09:00:00+03:00.`);
      return at;
    };
    const { runs, more } = await post("/bots/history", given({ bot: wanted === undefined ? undefined : findBot(list, wanted).id, from: moment(from), to: moment(to), skip, limit }));
    const name = (id) => list.bots.find(bot => bot.id === id)?.name ?? id;
    return { runs: runs.map(run => given({ id: run.id, bot: name(run.bot), state: run.state, startedAt: iso(run.at), endedAt: iso(run.end), prompt: run.ask, said: run.said })), more };
  }),
  tool("create_bot", CHANGE, "Make a bot. It does nothing until it is given work with ask_bot.", FIELDS, ["name", "agent", "cwd"],
    ({ name, agent, cwd, host, home, systemPrompt, promptFiles, memory = "keep", files, mascot, color }) => post("/bots/save", given({ name, agent: account(agent), cwd, host, home, brief: systemPrompt, reads: promptFiles, memory, files, mascot, color: colorOf(color) }))),
  tool("update_bot", CHANGE, "Change a bot; what is left out stays as it is, and an empty list of files removes them. Its running agent keeps its settings until the next job. Another agent, account, folder, system prompt or promptFiles starts a new conversation. On another device it gets ready by itself: its files, its folder when that is missing there, its agent's plugins, skills and MCP servers and its conversation are brought along and its session is opened; setup in get_bot says how that goes, asks means its agent has a question there for the user, and remark says what the user has to add there. With home it then moves over with its jobs, history and Telegram once it is idle; homeWaits says what it still waits for.", { bot: BOT, ...FIELDS }, ["bot"],
    async ({ bot: wanted, agent, color, systemPrompt, promptFiles, ...changes }) => {
      const { id, name, agent: current, host, home, cwd, brief, memory, mascot, color: worn } = await botCalled(wanted);
      return post("/bots/save", {
        id, name, host, cwd, brief: systemPrompt ?? brief, memory, mascot, ...given({ ...changes, reads: promptFiles }),
        // It cannot stay at home on a device it no longer works on.
        home: changes.home ?? (changes.host === undefined || changes.host === host ? home : ""), color: color === undefined ? worn : colorOf(color),
        // The same agent in another mode keeps its account.
        agent: account({ ...(agent && agent.id !== current.id ? {} : current), ...agent }),
      });
    }),
  tool("open_bot_session", CHANGE, "Get a bot's session for the user to look at or type into: the one it has, or a new one where its agent waits for the first order. Show it with app_open_session. To give the bot work use ask_bot instead.", { bot: BOT }, ["bot"],
    async ({ bot }) => post("/bots/open", { id: (await botCalled(bot)).id })),
  tool("delete_bot", END, "Delete a bot with its scheduled jobs and history. This cannot be undone, so do it only when the user asked for it. Its session stays open, and is ended with kill_session.", { bot: BOT }, ["bot"],
    async ({ bot: wanted }) => { const bot = await botCalled(wanted); await post("/bots/remove", { id: bot.id }); return { deleted: bot.name, sessionLeftOpen: bot.session }; }),
  tool("pause_bot", CHANGE, "Pause a bot's schedule, or let it go on. While paused it still does what it is asked directly; what came due meanwhile is not made up for.", {
    bot: BOT, paused: { type: "boolean", description: "true pauses, false lets it go on" },
  }, ["bot", "paused"], async ({ bot, paused }) => post("/bots/pause", { id: (await botCalled(bot)).id, paused })),
  tool("ask_bot", WORK, "Give a bot work: right away, or on a schedule with when. It works in its own session, one job at a time, and more work waits its turn. Returns the run or job id at once; read the outcome later with get_bot.", {
    bot: BOT, prompt: PROMPT, when: WHEN, catchUp: CATCH_UP,
  }, ["bot", "prompt"], async ({ bot, prompt, when, catchUp }) => post("/bots/ask", given({ id: (await botCalled(bot)).id, prompt, ...(when === undefined ? {} : { when: readWhen(when), catchUp }) }))),
  tool("update_bot_job", CHANGE, "Change a bot's scheduled job, or turn it on or off; what is left out stays as it is.", {
    job: JOB, prompt: PROMPT, when: WHEN, catchUp: CATCH_UP, enabled: { type: "boolean", description: "false keeps the job without running it" },
  }, ["job"], async ({ job: id, prompt, when, catchUp, enabled }) => {
    if (prompt !== undefined || when !== undefined || catchUp !== undefined) {
      const job = (await get("/bots")).jobs.find(item => item.id === id);
      if (!job) throw new Error("That job no longer exists.");
      await post("/bots/job", { id, action: "update", prompt: prompt ?? job.prompt, when: when === undefined ? job.when : readWhen(when), catchUp: catchUp ?? job.catchUp });
      // Saving a job turns it on; one that was off stays off unless told otherwise.
      enabled ??= job.enabled ? undefined : false;
    } else if (enabled === undefined) throw new Error("Say what to change.");
    if (enabled !== undefined) await post("/bots/job", { id, action: "enable", enabled });
    const changed = (await get("/bots")).jobs.find(item => item.id === id);
    return changed ? shownJob(changed) : { ok: true };
  }),
  tool("run_bot_job", WORK, "Run a bot's scheduled job now; its schedule stays as it is.", { job: JOB }, ["job"], ({ job }) => post("/bots/job", { id: job, action: "run" })),
  tool("delete_bot_job", END, "Delete one scheduled job of a bot. This cannot be undone; update_bot_job with enabled false keeps it.", { job: JOB }, ["job"], ({ job }) => post("/bots/job", { id: job, action: "remove" })),
  tool("stop_bot", END, "Stop what a bot does now by interrupting its agent, or with run take one waiting job off its list. Its session stays open.", {
    bot: BOT, run: text(128, "Run id from get_bot; what it does now when left out"),
  }, ["bot"], async ({ bot: wanted, run: id }) => {
    const list = await get("/bots");
    const bot = findBot(list, wanted);
    const run = list.runs.find(item => item.botId === bot.id && item.endedAt === null && (id === undefined ? ACTIVE.has(item.state) : item.id === id));
    if (!run) throw new Error(id === undefined ? `${bot.name} is not doing anything right now.` : `${bot.name} has no such run under way or waiting.`);
    return post("/bots/stop", { id: run.id });
  }),
  tool("read_bot_screen", READ, "Read the last lines of a bot's terminal, to see what it is doing right now.", { bot: BOT }, ["bot"],
    async ({ bot: wanted }) => { const bot = await botCalled(wanted); return { session: bot.session, lines: await screenOf(bot) }; }),
  tool("answer_bot", { ...WORK, destructiveHint: true }, "Pick an option of the question a bot waits with, from get_bot. The question usually asks for permission: pick what the user decided, never approve it on your own.", {
    bot: BOT, mark: text(64, "The question's mark from get_bot, so the answer never lands on another question"),
    option: { type: "integer", minimum: 0, maximum: 50, description: "Position in the question's options, from 0" },
  }, ["bot", "mark", "option"], async ({ bot, mark, option }) => post("/bots/answer", { id: (await botCalled(bot)).id, mark, option })),
  tool("bots_telegram_status", READ, "Tell which bots are on the user's Telegram and as which Telegram bot: each has a chat of its own. While one is being connected, pairing has the link the user opens next.", {}, [], async () => {
    const [list, { bots, pairing, failure, managed }] = await Promise.all([get("/bots"), get("/telegram?ways")]);
    const name = (id) => list.bots.find(bot => bot.id === id)?.name ?? id;
    return { bots: bots.map(({ bot, ...rest }) => ({ bot: name(bot), ...rest })), pairing: pairing && { ...pairing, bot: name(pairing.bot) }, failure: failure && { ...failure, bot: name(failure.bot) }, managed };
  }),
  tool("connect_bots_telegram", WORK, "Start giving a bot a Telegram chat of its own, so the user can talk to it from a phone. Give the returned url to the user alone: whoever opens it and presses Start controls the bot. Follow bots_telegram_status for the next step. One bot is connected at a time.", { bot: BOT }, ["bot"],
    async ({ bot }) => post("/telegram/connect", { bot: (await botCalled(bot)).id })),
  tool("set_bots_telegram_face", WORK, "Choose whether a bot's Telegram bot has its name and picture, or keeps those it was made with. When Telegram makes a change wait, it goes out again by itself and bots_telegram_status says when. The Bots window draws the picture, so that changes once it is open (app_navigate with target bots).", {
    bot: BOT, on: { type: "boolean", description: "true gives it the bot's name and picture" },
  }, ["bot", "on"], async ({ bot, on }) => post("/telegram/face", { bot: (await botCalled(bot)).id, on })),
  tool("disconnect_bots_telegram", { ...END, openWorldHint: true }, "Take a bot off Telegram, or give up connecting it. The bot itself stays.", { bot: BOT }, ["bot"],
    async ({ bot }) => post("/telegram/disconnect", { bot: (await botCalled(bot)).id })),
];
