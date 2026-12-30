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
  cwd: string;
  /** Standing instructions, told at the start of every conversation. */
  brief: string;
  /** keep: one conversation that goes on; fresh: every run starts a new one. */
  memory: "keep" | "fresh";
}
export interface Bot extends BotFields {
  id: string;
  paused: boolean;
  createdAt: number;
  /** Its tmux session, once it has worked. */
  session: string | null;
}
export interface BotJob { id: string; botId: string; prompt: string; when: BotSchedule; enabled: boolean; catchUp: boolean; createdAt: number; nextAt: number | null; lastAt: number | null }
export type BotRunState = "queued" | "starting" | "working" | "waiting" | "done" | "failed" | "stopped" | "missed";
export interface BotRun {
  id: string; botId: string; jobId: string | null; prompt: string; state: BotRunState;
  at: number; startedAt: number | null; endedAt: number | null; note: string | null;
  /** The last lines of its screen when it ended. */
  tail: string[];
}
export interface BotList { rev: string; bots: Bot[]; jobs: BotJob[]; runs: BotRun[] }

const STATES: readonly BotRunState[] = ["queued", "starting", "working", "waiting", "done", "failed", "stopped", "missed"];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const time = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const list = <T,>(value: unknown, read: (item: Record<string, unknown>) => T | null): T[] =>
  Array.isArray(value) ? value.flatMap((item: unknown) => { const row = isRecord(item) ? read(item) : null; return row ? [row] : []; }) : [];

function readBot(row: Record<string, unknown>): Bot | null {
  const { id, name, mascot, color, agent, host, cwd, brief, memory, paused, createdAt, session } = row;
  const definition = isRecord(agent) ? sessionAgent(agent.id) : undefined;
  if (!isString(id) || !isString(name) || !isRecord(agent) || !definition || !isString(agent.mode) || !isString(host) || !isString(cwd) || !isString(brief)) return null;
  return {
    id, name, mascot: isBotMascot(mascot) ? mascot : "agent", color: isMascotColor(color) ? color : null, host, cwd, brief, memory: memory === "fresh" ? "fresh" : "keep", paused: paused === true, createdAt: time(createdAt) ?? 0,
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
    startedAt: time(row.startedAt), endedAt: time(row.endedAt), note: isString(row.note) ? row.note : null, tail: Array.isArray(row.tail) ? row.tail.filter(isString) : [],
  };
}

/** Every bot, job and run, or null when nothing changed since `rev`. */
export async function fetchBots(rev: string | null): Promise<BotList | null> {
  const value = await botsRequest(rev ? `?since=${encodeURIComponent(rev)}` : "", undefined, AbortSignal.timeout(8000));
  if (!isRecord(value) || !isString(value.rev)) throw new Error("Bots are unavailable right now.");
  if (!Array.isArray(value.bots)) return null;
  return { rev: value.rev, bots: list(value.bots, readBot), jobs: list(value.jobs, readJob), runs: list(value.runs, readRun) };
}

export async function saveBot(fields: BotFields, id?: string): Promise<string> {
  const value = await botsRequest("/save", { ...fields, ...(id ? { id } : {}) });
  if (!isRecord(value) || !isString(value.id)) throw new Error("The bot could not be saved.");
  return value.id;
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
