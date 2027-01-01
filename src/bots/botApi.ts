import { botsRequest } from "../serverApi";
import { isBotMascot, isMascotColor, type BotMascot } from "../../server/lib/bot-mascots.js";
import { readBotSchedule, type BotSchedule } from "../../server/lib/bot-schedule.js";
import { sessionAgent, type SessionAgentId } from "../../server/lib/session-agents.js";

// Typed calls to the bots the device agent keeps and runs (server/lib/bots.js).

export interface BotAgent { id: SessionAgentId; mode: string; account?: string }
export interface BotFields {
  name: string;
  mascot: BotMascot;
  /** The mascot's color, null for white. */
  color: string | null;
  agent: BotAgent;
  /** "" is this device. */
  host: string;
  /** Where it lives: "" for this device, or `host`, whose own PzzaCode then runs it, also while this one is off. */
  home: string;
  cwd: string;
  /** Its system prompt. */
  brief: string;
  /** keep: one conversation that goes on; fresh: every run starts a new one. */
  memory: "keep" | "fresh";
  /** What it takes along to another device, as "~/…" on this one. */
  files: string[];
  /** Files its texts name that the user does not want offered. */
  declined: string[];
  /** What goes with its system prompt, as "~/…" on this device. */
  reads: string[];
}
/** How a bot gets ready on the device it moved to; null once it is. remark: it is, and note says what it left behind. offline: the device it lives on does not answer. */
export interface BotSetup { state: "copying" | "folder" | "extensions" | "memory" | "opening" | "asks" | "failed" | "remark" | "offline"; note: string | null }
export interface BotFile { path: string; kb: number | null; folder: boolean; /** It is not there any more. */ gone: boolean }
export interface Bot extends BotFields {
  id: string;
  paused: boolean;
  createdAt: number;
  /** Its tmux session, once it has worked. */
  session: string | null;
  setup: BotSetup | null;
  /** Why it does not live on its `home` yet; null once it does. */
  waits: string | null;
}
export interface BotJob { id: string; botId: string; prompt: string; when: BotSchedule; enabled: boolean; catchUp: boolean; createdAt: number; nextAt: number | null; lastAt: number | null }
export type BotRunState = "queued" | "starting" | "working" | "waiting" | "done" | "failed" | "stopped" | "missed";
export interface BotRun {
  id: string; botId: string; jobId: string | null; prompt: string; state: BotRunState;
  at: number; startedAt: number | null; endedAt: number | null; note: string | null;
  /** The last thing its agent said, in one line. */
  said: string | null;
  /** Whether the end of its screen was kept (fetchBotOutput). */
  output: boolean;
}
/** A run as it is remembered for the calendar: its order and what came of it in short. */
export interface BotPast { id: string; botId: string; state: BotRunState; startedAt: number; endedAt: number; prompt: string; said: string | null }
/** How many runs each bot had on a day and how many of them went wrong, by day ("2026-12-30") and bot. */
export type BotDays = Map<string, Map<string, { runs: number; failed: number }>>;
export interface BotList { rev: string; bots: Bot[]; jobs: BotJob[]; runs: BotRun[] }

const STATES: readonly BotRunState[] = ["queued", "starting", "working", "waiting", "done", "failed", "stopped", "missed"];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const time = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const list = <T,>(value: unknown, read: (item: Record<string, unknown>) => T | null): T[] =>
  Array.isArray(value) ? value.flatMap((item: unknown) => { const row = isRecord(item) ? read(item) : null; return row ? [row] : []; }) : [];

const SETUPS: readonly BotSetup["state"][] = ["copying", "folder", "extensions", "memory", "opening", "asks", "failed", "remark", "offline"];
function readSetup(value: unknown): BotSetup | null {
  const state = isRecord(value) ? SETUPS.find((item) => item === value.state) : undefined;
  return isRecord(value) && state ? { state, note: isString(value.note) ? value.note : null } : null;
}
function readBot(row: Record<string, unknown>): Bot | null {
  const { id, name, mascot, color, agent, host, home, cwd, brief, memory, files, declined, reads, paused, createdAt, session, setup, waits } = row;
  const definition = isRecord(agent) ? sessionAgent(agent.id) : undefined;
  if (!isString(id) || !isString(name) || !isRecord(agent) || !definition || !isString(agent.mode) || !isString(host) || !isString(cwd) || !isString(brief)) return null;
  return {
    id, name, mascot: isBotMascot(mascot) ? mascot : "agent", color: isMascotColor(color) ? color : null, host, home: isString(home) ? home : "", waits: isString(waits) ? waits : null, cwd, brief, memory: memory === "fresh" ? "fresh" : "keep", files: Array.isArray(files) ? files.filter(isString) : [], declined: Array.isArray(declined) ? declined.filter(isString) : [], reads: Array.isArray(reads) ? reads.filter(isString) : [], setup: readSetup(setup), paused: paused === true, createdAt: time(createdAt) ?? 0,
    session: isString(session) ? session : null, agent: { id: definition.id, mode: agent.mode, ...(isString(agent.account) ? { account: agent.account } : {}) },
  };
}
function readJob(row: Record<string, unknown>): BotJob | null {
  const when = readBotSchedule(row.when);
  if (!when || !isString(row.id) || !isString(row.botId) || !isString(row.prompt)) return null;
  return { id: row.id, botId: row.botId, prompt: row.prompt, when, enabled: row.enabled === true, catchUp: row.catchUp !== false, createdAt: time(row.createdAt) ?? 0, nextAt: time(row.nextAt), lastAt: time(row.lastAt) };
}
function readRun(row: Record<string, unknown>): BotRun | null {
  const state = STATES.find((item) => item === row.state);
  if (!state || !isString(row.id) || !isString(row.botId) || !isString(row.prompt)) return null;
  return {
    id: row.id, botId: row.botId, jobId: isString(row.jobId) ? row.jobId : null, prompt: row.prompt, state, at: time(row.at) ?? 0,
    startedAt: time(row.startedAt), endedAt: time(row.endedAt), note: isString(row.note) ? row.note : null, said: isString(row.said) ? row.said : null, output: row.output === true,
  };
}
function readPast(row: Record<string, unknown>): BotPast | null {
  const state = STATES.find((item) => item === row.state);
  const startedAt = time(row.at), endedAt = time(row.end);
  return state && isString(row.id) && isString(row.bot) && isString(row.ask) && startedAt !== null && endedAt !== null
    ? { id: row.id, botId: row.bot, state, startedAt, endedAt, prompt: row.ask, said: isString(row.said) ? row.said : null } : null;
}

/** Every bot, job and run, or null when nothing changed since `rev`. */
export async function fetchBots(rev: string | null): Promise<BotList | null> {
  const value = await botsRequest(rev ? `?since=${encodeURIComponent(rev)}` : "", undefined, AbortSignal.timeout(8000));
  if (!isRecord(value) || !isString(value.rev)) throw new Error("Bots are unavailable right now.");
  if (!Array.isArray(value.bots)) return null;
  return { rev: value.rev, bots: list(value.bots, readBot), jobs: list(value.jobs, readJob), runs: list(value.runs, readRun) };
}

/** `trusted`: the user picked its folder here, so its agent need not ask whether to trust it. */
export async function saveBot(fields: BotFields & { trusted: boolean }, id?: string): Promise<string> {
  const value = await botsRequest("/save", { ...fields, ...(id ? { id } : {}) });
  if (!isRecord(value) || !isString(value.id)) throw new Error("The bot could not be saved.");
  return value.id;
}
/** The bot's session, started when it has none. */
export async function startBotSession(id: string): Promise<string> {
  const value = await botsRequest("/open", { id });
  if (!isRecord(value) || !isString(value.session)) throw new Error("Its session could not be opened.");
  return value.session;
}
/** Tries again to get it ready on its device. */
export const retryBotSetup = (id: string) => botsRequest("/setup", { id });
/** Sizes of the files it takes along, and those its texts name that could go too. */
export async function fetchBotFiles(asked: { id?: string; files: string[]; text: string }, signal: AbortSignal): Promise<{ files: BotFile[]; named: BotFile[] }> {
  const value = await botsRequest("/files", { files: asked.files, text: asked.text, ...(asked.id ? { id: asked.id } : {}) }, signal);
  const read = (rows: unknown) => list(rows, (row): BotFile | null => (isString(row.path) ? { path: row.path, kb: typeof row.kb === "number" ? row.kb : null, folder: row.folder === true, gone: row.gone === true } : null));
  return isRecord(value) ? { files: read(value.files), named: read(value.named) } : { files: [], named: [] };
}
export const removeBot = (id: string, closeSession: boolean) => botsRequest("/remove", { id, closeSession });
export const pauseBot = (id: string, paused: boolean) => botsRequest("/pause", { id, paused });
/** Without `when` the bot does it now, or as soon as it is free. */
export const askBot = (id: string, prompt: string, plan?: { when: BotSchedule; catchUp: boolean }) => botsRequest("/ask", { id, prompt, ...plan });
export const updateJob = (id: string, prompt: string, plan: { when: BotSchedule; catchUp: boolean }) => botsRequest("/job", { id, action: "update", prompt, ...plan });
export const removeJob = (id: string) => botsRequest("/job", { id, action: "remove" });
export const runJob = (id: string) => botsRequest("/job", { id, action: "run" });
export const enableJob = (id: string, enabled: boolean) => botsRequest("/job", { id, action: "enable", enabled });
export const stopRun = (id: string) => botsRequest("/stop", { id });
export async function fetchBotScreen(id: string, signal: AbortSignal): Promise<string[]> {
  const value = await botsRequest("/screen", { id }, signal);
  return isRecord(value) && Array.isArray(value.lines) ? value.lines.filter(isString) : [];
}
/** What an agent said in blocks; tables and code are `fixed`, they need a font of one width. */
export type BotReply = { fixed: boolean; text: string }[];
const readReply = (value: unknown): BotReply => list(value, (block) => (isString(block.text) ? { fixed: block.fixed === true, text: block.text } : null));
/** All of what its agent said at the end of a run. */
export async function fetchBotOutput(runId: string): Promise<BotReply> {
  const value = await botsRequest("/output", { id: runId });
  return isRecord(value) ? readReply(value.reply) : [];
}
/** What a bot that waits asks: `mark` names this very question, `said` is what it said before it. */
export interface BotQuestion { mark: string; text: string; options: string[]; said: BotReply }
/** Null when it has no options to pick from. */
export async function fetchBotQuestion(id: string, signal: AbortSignal): Promise<BotQuestion | null> {
  const value = await botsRequest("/question", { id }, signal);
  const asked = isRecord(value) ? value.question : null;
  return isRecord(asked) && isString(asked.mark) && Array.isArray(asked.options)
    ? { mark: asked.mark, text: isString(asked.text) ? asked.text : "", options: asked.options.filter(isString), said: readReply(asked.said) } : null;
}
export const answerBot = (id: string, mark: string, option: number) => botsRequest("/answer", { id, mark, option });
export async function fetchBotCalendar(year: number, zone: string): Promise<BotDays> {
  const value = await botsRequest("/calendar", { year, zone });
  const days: BotDays = new Map();
  if (!isRecord(value) || !isRecord(value.days)) return days;
  for (const [day, bots] of Object.entries(value.days)) {
    if (!isRecord(bots)) continue;
    days.set(day, new Map(Object.entries(bots).flatMap(([bot, count]): [string, { runs: number; failed: number }][] =>
      (Array.isArray(count) ? [[bot, { runs: time(count[0]) ?? 0, failed: time(count[1]) ?? 0 }]] : []))));
  }
  return days;
}
export async function fetchBotHistory({ bot, from, to, skip, limit }: { bot?: string; from?: number; to?: number; skip: number; limit: number }): Promise<{ runs: BotPast[]; more: boolean }> {
  const value = await botsRequest("/history", { ...(bot ? { bot } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), skip, limit });
  if (!isRecord(value)) throw new Error("Bots are unavailable right now.");
  return { runs: list(value.runs, readPast), more: value.more === true };
}
