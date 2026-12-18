// Usage of every coding agent running in one tmux session (or one of its
// windows), for the session status bar: each pane's agent with the cost,
// tokens and context of its own conversation, plus totals for the session.
// Agents are found by the same process detection as the activity poll, but in
// every pane rather than only each window's active one. Each pane's agent is
// priced by findSessionCost from the pane's folder and the session's start
// time (a Claude Code process also names its conversation, so two of them in
// one folder each find their own transcript).
//
// The same module compacts one agent's conversation: it types the agent's
// catalog compact command (session-agents.js `compact`, never client text)
// into that pane and presses Enter, only while the agent is known to be idle.
import { execFile } from "node:child_process";
import { IS_CLIENT } from "./config.js";
import { SESSION_USAGE_AGENTS } from "./agent-usage/index.js";
import { PaneModeRequestError, paneTarget } from "./pane-mode.js";
import { findSessionCost } from "./session-cost.js";
import { probeSessionSnapshot } from "./session-activity.js";
import { SESSION_AGENT_IDS, sessionAgent } from "./session-agents.js";
import { tmuxArgs } from "./tmux-client.js";

const PRICED = new Set(SESSION_USAGE_AGENTS);
const AGENTS = new Set(SESSION_AGENT_IDS);
// Agents listed per request: more panes than this in one session are cut.
export const SESSION_AGENT_LIMIT = 32;
// Output that moved this recently means the agent is still printing (the
// task tracker's idle rule, src/tasks/taskStatus.ts IDLE_MS).
export const OUTPUT_IDLE_MS = 8000;
// Polls of several tiles of one session within this window share one read.
const FRESH_MS = 2000;
const PANE_ID = /^%\d{1,9}$/;

export class SessionAgentsRequestError extends Error {}

function exec(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 4000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout || "")));
  });
}

// Validates { session, window } from a query string or a JSON body; the
// window is optional (a session tile shows every window of its session).
export function sessionAgentsScope(session, windowValue) {
  let window;
  if (windowValue !== undefined && windowValue !== null && windowValue !== "") {
    window = typeof windowValue === "string" && /^\d{1,6}$/.test(windowValue) ? Number(windowValue) : windowValue;
  }
  try {
    paneTarget(session, window);
  } catch (error) {
    if (error instanceof PaneModeRequestError) throw new SessionAgentsRequestError(error.message);
    throw error;
  }
  return { session, ...(window === undefined ? {} : { window }) };
}

// tmux's own facts about each pane of the session, by pane pid: its stable id,
// when its window last printed (epoch seconds, kept only while tmux monitors
// activity, which the output-activity poll turns on), whether it is its
// window's active pane (the one keys reach) and whether a mode (copy-mode
// after a scroll) holds its keys.
export function parsePaneFacts(text) {
  const facts = new Map();
  for (const line of String(text || "").split("\n")) {
    const [pid, id, activity, monitored, active, inMode] = line.split("\t");
    if (!/^\d+$/.test(pid || "") || !PANE_ID.test(id || "")) continue;
    const at = /^\d{1,12}$/.test(activity || "") ? Number(activity) * 1000 : null;
    facts.set(Number(pid), { id, activityAt: monitored === "1" ? at : null, active: active === "1", inMode: inMode === "1" });
  }
  return facts;
}

// Whether the agent of one pane is mid-turn: the state Claude Code reports
// for its own process, else whether its window's output still moves. Unknown
// when neither can be read.
export function agentState(row, facts, now) {
  const status = row.launch?.status;
  if (status === "busy" || status === "idle") return status;
  if (!facts || facts.activityAt === null) return "unknown";
  return now - facts.activityAt < OUTPUT_IDLE_MS ? "busy" : "idle";
}

// The detected agents of the session's panes, in tmux's order.
async function probeAgents(scope, now, probe, run) {
  const { rows, panes } = await probe(tmuxArgs([]), undefined, scope);
  const factsText = await run("tmux", tmuxArgs(["-u", "list-panes", "-s", "-t", `=${scope.session}`, "-F",
    "#{pane_pid}\t#{pane_id}\t#{window_activity}\t#{?monitor-activity,1,0}\t#{pane_active}\t#{pane_in_mode}"]));
  const facts = parsePaneFacts(factsText);
  const agents = [];
  rows.forEach((row, index) => {
    const pane = panes[index];
    const agent = row.command;
    const own = facts.get(pane?.pid);
    if (!pane || !AGENTS.has(agent) || !own) return;
    agents.push({
      pane: own.id,
      window: pane.window,
      // The pane a window's keys reach, where the app can read the screen.
      active: own.active,
      agent,
      state: agentState(row, own, now),
      inMode: own.inMode,
      cwd: pane.cwd,
      since: Number.isFinite(pane.created) && pane.created > 0 ? pane.created * 1000 : 0,
      conversation: typeof row.launch?.conversation === "string" ? row.launch.conversation : undefined,
    });
  });
  return agents.slice(0, SESSION_AGENT_LIMIT);
}

function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

// Session totals. Panes whose agents resolved to the same conversation (two
// agents in one folder without their own conversation id) count once.
export function sessionTotals(agents) {
  const tokens = emptyTokens();
  let pricedCost = 0;
  let complete = true;
  let tokensKnown = false;
  for (const entry of agents) {
    const usage = entry.usage;
    if (!usage?.found || entry.shared) continue;
    if (usage.tokens) {
      tokensKnown = true;
      for (const key of Object.keys(tokens)) tokens[key] += usage.tokens[key];
    }
    pricedCost += usage.pricedCost ?? 0;
    if (usage.cost === null || usage.cost === undefined) complete = false;
  }
  const priced = agents.filter((entry) => entry.usage?.found);
  return {
    agents: agents.length,
    priced: priced.length,
    tokens: tokensKnown ? tokens : null,
    cost: priced.length && complete ? pricedCost : priced.length ? null : 0,
    pricedCost,
  };
}

async function lookUp(agents, now, find) {
  const answers = new Map();
  const seen = new Map();
  const results = [];
  for (const entry of agents) {
    const { cwd, since, conversation, ...shown } = entry;
    let usage = null;
    if (!PRICED.has(entry.agent)) {
      usage = { tracked: false };
    } else if (typeof cwd === "string" && cwd.startsWith("/")) {
      const key = `${entry.agent}\n${cwd}\n${since}\n${conversation ?? ""}`;
      if (!answers.has(key)) {
        answers.set(key, await find({ provider: entry.agent, cwd, since, conversation, now }).catch(() => ({ found: false, provider: entry.agent, error: true })));
      }
      usage = answers.get(key);
    } else {
      usage = { found: false, provider: entry.agent };
    }
    // The same transcript reached from two panes: shown on both, counted once.
    let shared = false;
    if (usage?.found) {
      const identity = `${entry.agent}\n${usage.startedAt}\n${usage.lastAt}\n${usage.pricedCost}`;
      shared = seen.has(identity);
      seen.set(identity, true);
    }
    results.push({ ...shown, usage, ...(shared ? { shared: true } : {}) });
  }
  return results;
}

const cache = new Map();
const pending = new Map();

/**
 * The agents of one tmux session on this device with their usage and the
 * session's totals. `probe`, `find` and `run` (tmux) are injectable for tests.
 */
export async function sessionAgentCosts(scope, { now = Date.now(), probe = probeSessionSnapshot, find = findSessionCost, run = exec, fresh = false } = {}) {
  const key = `${scope.session}\n${scope.window ?? ""}`;
  const cached = cache.get(key);
  if (!fresh && cached && now - cached.at < FRESH_MS) return cached.value;
  if (!fresh && pending.has(key)) return pending.get(key);
  const request = (async () => {
    const agents = await lookUp(await probeAgents(scope, now, probe, run), now, find);
    const value = { session: scope.session, ...(scope.window === undefined ? {} : { window: scope.window }), at: now, agents, totals: sessionTotals(agents) };
    for (const [entry, saved] of cache) if (now - saved.at >= FRESH_MS) cache.delete(entry);
    cache.set(key, { at: now, value });
    return value;
  })().finally(() => pending.delete(key));
  if (!fresh) pending.set(key, request);
  return request;
}

// Why an agent's conversation cannot be compacted right now, or null.
export function compactRefusal(entry) {
  const agent = sessionAgent(entry.agent);
  const label = agent?.label ?? "This agent";
  if (!agent?.compact) return `${label} has no compact command.`;
  if (!entry.active) return "Only the active pane of a window can be compacted. Select this pane in tmux first.";
  if (entry.inMode) return "The pane is in copy mode. Leave it first.";
  if (entry.state === "busy") return `${label} is working. Compact once it is idle.`;
  if (entry.state !== "idle") return `Not sure ${label} is idle, so nothing was sent.`;
  return null;
}

// Validates the body of POST /session/agents/compact.
export function compactRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SessionAgentsRequestError("Invalid request");
  if (body.host !== undefined && body.host !== "") throw new SessionAgentsRequestError("Agents are only compacted on this device.");
  const scope = sessionAgentsScope(body.session, body.window ?? undefined);
  if (typeof body.pane !== "string" || !PANE_ID.test(body.pane)) throw new SessionAgentsRequestError("Invalid pane");
  return { ...scope, pane: body.pane };
}

/**
 * Types the pane's agent's compact command and presses Enter, after a fresh
 * read shows that agent still in that pane, active and idle. Resolves with
 * { sent: true } or { sent: false, error } (nothing was typed).
 */
export async function compactSessionAgent(request, { now = Date.now(), probe = probeSessionSnapshot, run = exec } = {}) {
  const agents = await probeAgents({ session: request.session, ...(request.window === undefined ? {} : { window: request.window }) }, now, probe, run);
  const entry = agents.find((candidate) => candidate.pane === request.pane);
  if (!entry) return { sent: false, error: "That agent is no longer running in this session." };
  const refusal = compactRefusal(entry);
  if (refusal) return { sent: false, error: refusal };
  const { command } = sessionAgent(entry.agent).compact;
  // Literal keys (-l) then Enter, as a new session's agent command is typed
  // (session-create.js); the pane id is the only target and tmux reads both
  // as arguments, so nothing passes through a shell.
  const output = await run("tmux", tmuxArgs(["send-keys", "-t", entry.pane, "-l", command, ";", "send-keys", "-t", entry.pane, "Enter"]));
  if (output === null) return { sent: false, error: "The terminal service did not take the keys." };
  cache.clear();
  return { sent: true, agent: entry.agent, command };
}

async function readJson(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return null;
  }
}

export async function sessionAgentCostsRouter(req, res, url, json) {
  if (url.pathname !== "/session/agents/cost" && url.pathname !== "/session/agents/compact") return false;
  // Transcripts and panes are this device's; a client device's sessions run
  // on its source device, which answers for them itself.
  if (IS_CLIENT || url.searchParams.get("host")) {
    json(res, 400, { error: "Session agents are only read on this device." });
    return true;
  }
  if (url.pathname === "/session/agents/cost") {
    if (req.method !== "GET") {
      json(res, 405, { error: "Use GET for session agent cost" });
      return true;
    }
    let scope;
    try {
      scope = sessionAgentsScope(url.searchParams.get("session"), url.searchParams.get("window"));
    } catch (error) {
      json(res, 400, { error: error.message });
      return true;
    }
    try {
      json(res, 200, await sessionAgentCosts(scope, { fresh: url.searchParams.get("fresh") === "1" }));
    } catch {
      json(res, 503, { error: "Session agents are unavailable on this device" });
    }
    return true;
  }
  if (req.method !== "POST") {
    json(res, 405, { error: "Use POST to compact an agent" });
    return true;
  }
  let request;
  try {
    request = compactRequest(await readJson(req));
  } catch (error) {
    json(res, 400, { error: error instanceof SessionAgentsRequestError ? error.message : "Invalid request" });
    return true;
  }
  try {
    const result = await compactSessionAgent(request);
    json(res, result.sent ? 200 : 409, result);
  } catch {
    json(res, 503, { error: "Could not reach the terminal service on this device" });
  }
  return true;
}
