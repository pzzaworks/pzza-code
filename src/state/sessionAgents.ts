import { create } from "zustand";
import { sessionAgent, type SessionAgentChoice, type SessionAgentId } from "../../server/lib/session-agents.js";
import { useStore } from "./store";
import type { SessionActivity } from "../serverApi";

// The agent and mode a session was created with, keyed by tile id. This is
// what the user asked for at creation; the running process is still detected
// separately from the terminal's foreground command.
const KEY = "pzza.session.agents.v1";
// Entries of tiles that are gone are dropped beyond this many (see keptSessionAgents).
const MAX_ENTRIES = 200;

function load(): Record<string, SessionAgentChoice> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, SessionAgentChoice> = {};
    for (const [tileId, choice] of Object.entries(value)) {
      if (!choice || typeof choice !== "object" || !("id" in choice) || !("mode" in choice)) continue;
      const agent = sessionAgent(choice.id);
      if (agent && agent.modes.some((mode) => mode.id === choice.mode)) out[tileId] = { id: agent.id, mode: String(choice.mode) };
    }
    return out;
  } catch {
    return {};
  }
}

export const useSessionAgents = create<{ agents: Record<string, SessionAgentChoice> }>(() => ({ agents: load() }));

/**
 * The entries to keep after a change: every one whose tile is still open
 * (however old: a tile left open for months keeps its agent and mode), the
 * one just written, and the newest of the rest up to `max`. Only entries of
 * tiles that are gone ever make room, however many sessions Tasks create.
 */
export function keptSessionAgents(agents: Record<string, SessionAgentChoice>, open: ReadonlySet<string>, written: string, max = MAX_ENTRIES): Record<string, SessionAgentChoice> {
  const entries = Object.entries(agents);
  if (entries.length <= max) return agents;
  const live = (tileId: string) => open.has(tileId) || tileId === written;
  const room = Math.max(0, max - entries.filter(([tileId]) => live(tileId)).length);
  const closed = entries.filter(([tileId]) => !live(tileId));
  const keptClosed = new Set(closed.slice(closed.length - Math.min(room, closed.length)).map(([tileId]) => tileId));
  return Object.fromEntries(entries.filter(([tileId]) => live(tileId) || keptClosed.has(tileId)));
}

export function rememberSessionAgent(tileId: string, choice: SessionAgentChoice | undefined): void {
  const agents = { ...useSessionAgents.getState().agents };
  if (choice) agents[tileId] = choice;
  else delete agents[tileId];
  const kept = keptSessionAgents(agents, new Set(useStore.getState().tiles.map((tile) => tile.id)), tileId);
  useSessionAgents.setState({ agents: kept });
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    /* preferences are optional */
  }
}

/** Moves the recorded choices of renamed tiles to their new ids (old id → new id). */
export function moveSessionAgents(moved: Readonly<Record<string, string>>): void {
  const current = useSessionAgents.getState().agents;
  if (!Object.keys(moved).some((from) => Object.hasOwn(current, from))) return;
  const agents = { ...current };
  for (const [from, to] of Object.entries(moved)) {
    delete agents[to];
    if (Object.hasOwn(current, from)) agents[to] = current[from];
    delete agents[from];
  }
  useSessionAgents.setState({ agents });
  try {
    localStorage.setItem(KEY, JSON.stringify(agents));
  } catch {
    /* preferences are optional */
  }
}

// The agent last seen running in each session's active window, by session name
// on this device and "host::session" on another: what a snapshot records for
// sessions whose agent was not started through the app. Kept in memory; the
// local (sessionRefresh) and remote (remoteSessions) guards keep their own copy.
// Each carries how its process was started (mode and account folder), when
// the device could tell, so a relaunch starts it the same way.
export interface DetectedAgent {
  id: SessionAgentId;
  mode: string | null;
  account: string | null;
}

export const useDetectedAgents = create<{ agents: Record<string, DetectedAgent> }>(() => ({ agents: {} }));

/** The key of a session in the detected agents ("" is this device). */
export const detectedKey = (host: string, session: string): string => (host ? `${host}::${session}` : session);

/** Replaces what is known of one device's sessions ("" is this device) with the agents its activity rows show now (`agentOf` names them). */
export function noteDetectedAgents(host: string, rows: readonly SessionActivity[], agentOf: (row: SessionActivity) => SessionAgentId | undefined): void {
  const previous = useDetectedAgents.getState().agents;
  // tmux allows no ":" in a session name, so only another device's keys have one.
  const ofDevice = (key: string) => (host ? key.startsWith(`${host}::`) : !key.includes("::"));
  const agents = Object.fromEntries(Object.entries(previous).filter(([key]) => !ofDevice(key)));
  for (const row of rows) {
    // An agent whose account folder cannot be passed back is not relaunched.
    const id = row.active && !row.launch?.accountUnusable ? agentOf(row) : undefined;
    if (id) agents[detectedKey(host, row.session)] = { id, mode: row.launch?.mode ?? null, account: row.launch?.account ?? null };
  }
  const keys = Object.keys(agents);
  const same = (left: DetectedAgent | undefined, right: DetectedAgent) => left?.id === right.id && left.mode === right.mode && left.account === right.account;
  if (keys.length === Object.keys(previous).length && keys.every((key) => same(previous[key], agents[key]))) return;
  useDetectedAgents.setState({ agents });
}

