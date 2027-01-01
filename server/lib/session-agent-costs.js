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
import os from "node:os";
import path from "node:path";
import { listAccounts } from "./accounts.js";
import { IS_CLIENT } from "./config.js";
import { SESSION_USAGE_AGENTS } from "./agent-usage/index.js";
import { deviceAgentRequest } from "./device-agent.js";
import { SSH_TOKEN } from "./shell.js";
import { SESSION_AGENTS_COMPACT_PATH, SESSION_AGENTS_COST_PATH, SessionAgentsRequestError, compactBody, compactRequest, sessionAgentsCostEndpoint, sessionAgentsScope } from "./session-agents-query.js";
import { findSessionCost } from "./session-cost.js";
import { probeSessionSnapshot } from "./session-activity.js";
import { SESSION_AGENTS_PROTOCOL, SESSION_AGENT_IDS, sessionAgent } from "./session-agents.js";
import { tmuxArgs } from "./tmux-client.js";

export { SessionAgentsRequestError, compactRequest, sessionAgentsScope };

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

function exec(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 4000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout || "")));
  });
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
export async function probeAgents(scope, now, probe = probeSessionSnapshot, run = exec) {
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
      // Its config folder: a chosen one, else the default (null); unknown
      // (undefined) when the launch, or the folder it chose, could not be read.
      accountFolder: row.launch && !row.launch.accountUnusable ? (typeof row.launch.account === "string" ? row.launch.account : null) : undefined,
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

// The agents whose config folders are accounts (accounts.js): the folder each
// uses when none was chosen.
const DEFAULT_ACCOUNT_FOLDERS = { claude: ".claude", codex: ".codex" };
const ACCOUNTS_MS = 60_000;
let accountsRead = { at: 0, value: [] };

// This device's accounts with their label and email (never a credential),
// read again at most once a minute.
function accountIdentities(now) {
  if (now - accountsRead.at > ACCOUNTS_MS) {
    let value = [];
    try { value = listAccounts(); } catch { /* no accounts */ }
    accountsRead = { at: now, value };
  }
  return accountsRead.value;
}

/** The account an agent runs under, { label, email? }, from its config folder (null: the default one), or null. */
export function agentAccount(agent, folder, accounts, home = os.homedir()) {
  const fallback = DEFAULT_ACCOUNT_FOLDERS[agent];
  if (!fallback) return null;
  const dir = path.resolve(folder || path.join(home, fallback));
  const match = accounts.find((account) => account.provider === agent && path.resolve(account.dir) === dir);
  return match ? { label: match.label, ...(match.email ? { email: match.email } : {}) } : null;
}

async function lookUp(agents, now, find, accounts) {
  const answers = new Map();
  const seen = new Map();
  const results = [];
  for (const entry of agents) {
    const { cwd, since, conversation, accountFolder, ...shown } = entry;
    const account = accountFolder === undefined ? null : agentAccount(entry.agent, accountFolder, accounts);
    let usage = null;
    if (!PRICED.has(entry.agent)) {
      usage = { tracked: false };
    } else if (typeof cwd === "string" && cwd.startsWith("/")) {
      const key = `${entry.agent}\n${cwd}\n${since}\n${conversation ?? ""}\n${accountFolder ?? ""}`;
      if (!answers.has(key)) {
        answers.set(key, await find({ provider: entry.agent, cwd, since, conversation, accountFolder, now }).catch(() => ({ found: false, provider: entry.agent, error: true })));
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
    results.push({ ...shown, ...(account ? { account } : {}), usage, ...(shared ? { shared: true } : {}) });
  }
  return results;
}

const cache = new Map();
const pending = new Map();

/**
 * The agents of one tmux session on this device with their usage and the
 * session's totals. `probe`, `find` and `run` (tmux) are injectable for tests.
 */
export async function sessionAgentCosts(scope, { now = Date.now(), probe = probeSessionSnapshot, find = findSessionCost, run = exec, fresh = false, accounts = accountIdentities } = {}) {
  const key = `${scope.session}\n${scope.window ?? ""}`;
  const cached = cache.get(key);
  if (!fresh && cached && now - cached.at < FRESH_MS) return cached.value;
  if (!fresh && pending.has(key)) return pending.get(key);
  const request = (async () => {
    const waiting = queuedCompacts();
    const agents = (await lookUp(await probeAgents(scope, now, probe, run), now, find, accounts(now))).map((entry) => (waiting.has(entry.pane) ? { ...entry, compactQueued: true } : entry));
    const value = { session: scope.session, ...(scope.window === undefined ? {} : { window: scope.window }), at: now, protocol: SESSION_AGENTS_PROTOCOL, agents, totals: sessionTotals(agents) };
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

// A rule an agent's input box is drawn between (Claude Code: ──── above and below).
const INPUT_RULE = /^\s*[─━]{8,}\s*$/;
const SGR = /\x1b\[([0-9;]*)m/g;

/**
 * What is typed in Claude Code's input box, from the pane's visible screen as
 * `tmux capture-pane -p -e` prints it: { found, text }. The box is the last
 * "❯" line right under a rule within the bottom rows, with the lines that
 * continue it down to the next rule. Its placeholder ("Try …") is drawn dim
 * and does not count. Not found when the screen shows anything else there,
 * such as a question with numbered answers.
 */
export function claudeInput(screen) {
  const lines = String(screen || "").split("\n");
  const plain = lines.map((line) => line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ""));
  let end = plain.length;
  while (end > 0 && !plain[end - 1].trim()) end--;
  for (let at = end - 1; at >= Math.max(1, end - 14); at--) {
    if (!plain[at].startsWith("❯") || !INPUT_RULE.test(plain[at - 1])) continue;
    let text = "";
    for (let line = at; line < end && !INPUT_RULE.test(plain[line]); line++) {
      // Only what is drawn without dim (SGR 2) is typed text.
      let dim = false;
      let rest = lines[line];
      if (line === at) rest = rest.replace(/^(\x1b\[[0-9;]*m)*❯/, "");
      let last = 0;
      for (const match of rest.matchAll(SGR)) {
        if (!dim) text += rest.slice(last, match.index);
        for (const code of (match[1] || "0").split(";")) {
          if (code === "2") dim = true;
          else if (code === "0" || code === "22" || code === "") dim = false;
        }
        last = match.index + match[0].length;
      }
      if (!dim) text += rest.slice(last);
      text += "\n";
    }
    return { found: true, text: text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim() };
  }
  return { found: false, text: "" };
}

// Why the keys cannot go in now although the agent is idle: Claude Code's box
// holds the user's own text (the command would be added to it), or the box is
// not on screen. null when the keys can go in.
async function inputRefusal(entry, run) {
  if (entry.agent !== "claude") return null;
  const screen = await run("tmux", tmuxArgs(["capture-pane", "-p", "-e", "-t", entry.pane]));
  if (screen === null) return "The pane's screen could not be read, so nothing was sent.";
  const input = claudeInput(screen);
  if (!input.found) return "Claude Code is not at its input box (it may be asking something). Answer it first.";
  if (input.text) return "There is text in Claude Code's input. Send or clear it first.";
  return null;
}

// When keys last went into each pane (real clock, epoch ms), newest last. A
// compact asked for from a context reading older than that (an auto compact
// from a second tile or another app, or one queued before a manual compact)
// is skipped: the reading is from before the conversation was compacted.
const SENT_LIMIT = 256;
const lastSent = new Map();

function noteSent(pane) {
  lastSent.delete(pane);
  lastSent.set(pane, Date.now());
  while (lastSent.size > SENT_LIMIT) lastSent.delete(lastSent.keys().next().value);
}

/** Whether a compact went into the pane at or after `after` (epoch ms). */
export function compactedSince(pane, after) {
  const at = lastSent.get(pane);
  return at !== undefined && at >= after;
}

// One attempt: { sent: true, … }, { sent: false, alreadyCompacted: true } (its
// `after` reading predates the pane's last compact) or { sent: false, error,
// wait } where `wait` marks a reason that passes on its own (the agent is
// working, its input box is busy), so a queued compact keeps waiting.
async function compactOnce(request, now, probe, run) {
  if (request.after !== undefined && compactedSince(request.pane, request.after)) return { sent: false, alreadyCompacted: true, wait: false };
  const agents = await probeAgents({ session: request.session, ...(request.window === undefined ? {} : { window: request.window }) }, now, probe, run);
  const entry = agents.find((candidate) => candidate.pane === request.pane);
  if (!entry) return { sent: false, error: "That agent is no longer running in this session.", wait: false };
  if (request.agent && entry.agent !== request.agent) return { sent: false, error: "Another agent runs in that pane now.", wait: false };
  const refusal = compactRefusal(entry);
  // Only "it is working" passes on its own; another pane or copy mode needs the user.
  if (refusal) return { sent: false, error: refusal, wait: entry.state === "busy" && entry.active && !entry.inMode && !!sessionAgent(entry.agent)?.compact, agent: entry.agent };
  const busyInput = await inputRefusal(entry, run);
  if (busyInput) return { sent: false, error: busyInput, wait: true, agent: entry.agent };
  const { command } = sessionAgent(entry.agent).compact;
  // Literal keys (-l) then Enter, as a new session's agent command is typed
  // (session-create.js); the pane id is the only target and tmux reads both
  // as arguments, so nothing passes through a shell.
  const output = await run("tmux", tmuxArgs(["send-keys", "-t", entry.pane, "-l", command, ";", "send-keys", "-t", entry.pane, "Enter"]));
  if (output === null) return { sent: false, error: "The terminal service did not take the keys.", wait: false };
  noteSent(entry.pane);
  cache.clear();
  return { sent: true, agent: entry.agent, command };
}

// Compacts asked for while the agent works, by pane: each is tried again every
// few seconds and sent once its agent is idle with an empty input, or dropped
// when the agent is gone or it waited too long. They live in this device's
// agent, so closing the panel or the app does not lose them.
export const COMPACT_QUEUE_MS = 10 * 60 * 1000;
const COMPACT_QUEUE_TICK_MS = 3000;
const COMPACT_QUEUE_LIMIT = 32;
const queued = new Map();
let queueTimer = null;
let draining = false;

/** Panes with a compact waiting for their agent to be idle. */
export function queuedCompacts() {
  return new Set(queued.keys());
}

async function drainQueue({ now = Date.now, probe = probeSessionSnapshot, run = exec } = {}) {
  if (draining) return;
  draining = true;
  try {
    for (const [pane, job] of [...queued]) {
      if (queued.get(pane) !== job) continue;
      if (now() - job.at > COMPACT_QUEUE_MS) { queued.delete(pane); continue; }
      const result = await compactOnce(job, now(), probe, run).catch(() => ({ sent: false, wait: true }));
      if (queued.get(pane) === job && (result.sent || !result.wait)) queued.delete(pane);
    }
  } finally {
    draining = false;
    if (!queued.size && queueTimer) { clearInterval(queueTimer); queueTimer = null; }
  }
}

/**
 * Types the pane's agent's compact command and presses Enter, after a fresh
 * read shows that agent still in that pane, active, idle and, for Claude
 * Code, with nothing typed in its input box. Resolves with { sent: true },
 * { sent: false, error } (nothing was typed), or with `queue`, when the agent
 * is working, { sent: false, queued: true }: it is sent once the agent is
 * idle. `cancel` drops the pane's queued compact. With `after`, a pane already
 * compacted since then answers { sent: false, alreadyCompacted: true } and
 * nothing is typed, now or from the queue.
 */
export async function compactSessionAgent(request, { now = Date.now(), probe = probeSessionSnapshot, run = exec, tick = COMPACT_QUEUE_TICK_MS } = {}) {
  if (request.cancel) {
    queued.delete(request.pane);
    if (!queued.size && queueTimer) { clearInterval(queueTimer); queueTimer = null; }
    cache.clear();
    return { sent: false, cancelled: true };
  }
  const result = await compactOnce(request, now, probe, run);
  if (result.sent) {
    queued.delete(request.pane);
    return result;
  }
  if (result.alreadyCompacted) return { sent: false, alreadyCompacted: true };
  if (!request.queue || !result.wait) return { sent: false, error: result.error };
  if (!queued.has(request.pane) && queued.size >= COMPACT_QUEUE_LIMIT) return { sent: false, error: "Too many compacts are waiting on this device." };
  // Its age runs on the real clock, whatever `now` the read was made at.
  queued.set(request.pane, { session: request.session, ...(request.window === undefined ? {} : { window: request.window }), pane: request.pane, agent: result.agent, ...(request.after === undefined ? {} : { after: request.after }), at: Date.now() });
  if (!queueTimer) {
    queueTimer = setInterval(() => void drainQueue({ probe, run }), tick);
    queueTimer.unref?.();
  }
  cache.clear();
  return { sent: false, queued: true };
}

export async function readJson(req, limit = 16 * 1024) {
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


// ------------------------------------------------------------ other devices

// A device's answer is reused this long: the polls of its tiles within it
// share one SSH round trip, as polls of local tiles share one read (FRESH_MS).
const REMOTE_REUSE_MS = FRESH_MS;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A device's cost answer, checked before it is passed on to the app. */
export function checkedSessionAgentsCost(value, scope) {
  const valid = value && typeof value === "object" && !Array.isArray(value) && value.session === scope.session
    && Array.isArray(value.agents) && value.agents.length <= SESSION_AGENT_LIMIT && value.totals && typeof value.totals === "object"
    && value.agents.every((entry) => entry && typeof entry === "object" && typeof entry.pane === "string" && PANE_ID.test(entry.pane)
      && typeof entry.agent === "string" && AGENT_ID.test(entry.agent));
  if (!valid) throw new Error("The device returned an invalid answer.");
  return value;
}

/**
 * Reads and compacts the agents of a session on another device, through its
 * own agent (deviceAgentRequest): only the canonical cost query and compact
 * body are sent, never the client's text or a host. Identical reads share one
 * round trip, and a compact makes the device's next read fresh.
 */
export function createRemoteSessionAgents({ request = deviceAgentRequest, now = Date.now, reuseMs = REMOTE_REUSE_MS } = {}) {
  const cache = new Map();
  const forget = (host) => { for (const key of cache.keys()) if (key.startsWith(`${host}\n`)) cache.delete(key); };
  return {
    async costs(host, scope, fresh = false) {
      const key = `${host}\n${sessionAgentsCostEndpoint(scope)}`;
      const entry = cache.get(key);
      if (entry?.pending) return entry.pending;
      if (entry?.value && !fresh && now() - entry.at < reuseMs) return entry.value;
      const next = { at: now(), value: null, pending: null };
      next.pending = request(host, sessionAgentsCostEndpoint(scope, fresh)).then((value) => {
        next.value = checkedSessionAgentsCost(value, scope);
        next.at = now();
        return next.value;
      }).finally(() => {
        next.pending = null;
        if (!next.value && cache.get(key) === next) cache.delete(key);
      });
      cache.delete(key);
      cache.set(key, next);
      while (cache.size > 64) cache.delete(cache.keys().next().value);
      return next.pending;
    },
    async compact(host, compactRequestValue) {
      const body = compactBody(compactRequestValue);
      if (!body) throw new SessionAgentsRequestError("Invalid request");
      try {
        const value = await request(host, SESSION_AGENTS_COMPACT_PATH, { method: "POST", body });
        if (!value || !(value.sent === true || value.queued === true || value.cancelled === true || value.alreadyCompacted === true)) throw new Error("The device returned an invalid answer.");
        if (value.queued === true) return { sent: false, queued: true };
        if (value.alreadyCompacted === true) return { sent: false, alreadyCompacted: true };
        if (value.cancelled === true) return { sent: false, cancelled: true };
        return { sent: true, ...(typeof value.agent === "string" ? { agent: value.agent } : {}), ...(typeof value.command === "string" ? { command: value.command } : {}) };
      } finally {
        forget(host);
      }
    },
  };
}

const OUTDATED = "This device's PzzaCode agent is older than this app. Update the agent on this device to see session usage.";

// The answer for a device request that failed: a refusal from the device
// passes on as it is (nothing was typed), anything else names the device.
function remoteFailure(error) {
  const status = typeof error?.status === "number" ? error.status : null;
  if (status === 404) return [404, { error: OUTDATED }];
  if ((status === 409 || status === 400) && typeof error.detail === "string") return [status, { sent: false, error: error.detail }];
  if (status === null || status === 401) return [503, { error: error instanceof Error ? error.message : "That device did not answer." }];
  return [503, { error: "Session agents are unavailable on that device." }];
}

/** GET /session/agents/cost and POST /session/agents/compact, on this device or, with a host, on that device. */
export function createSessionAgentCostsRouter({ costs = sessionAgentCosts, compact = compactSessionAgent, remote = createRemoteSessionAgents(), client = IS_CLIENT } = {}) {
  return async (req, res, url, json) => {
    const isCost = url.pathname === SESSION_AGENTS_COST_PATH;
    if (!isCost && url.pathname !== SESSION_AGENTS_COMPACT_PATH) return false;
    if (req.method !== (isCost ? "GET" : "POST")) {
      json(res, 405, { error: isCost ? "Use GET for session agent cost" : "Use POST to compact an agent" });
      return true;
    }
    // Transcripts and panes are this device's; a client device's sessions run
    // on its source device, which answers for them itself.
    if (client) {
      json(res, 400, { error: "Session agents are only read on this device." });
      return true;
    }
    let host;
    let scope;
    let request;
    try {
      if (isCost) {
        host = url.searchParams.get("host") || "";
        scope = sessionAgentsScope(url.searchParams.get("session"), url.searchParams.get("window"));
      } else {
        const body = await readJson(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new SessionAgentsRequestError("Invalid request");
        const { host: bodyHost, ...rest } = body;
        if (bodyHost !== undefined && typeof bodyHost !== "string") throw new SessionAgentsRequestError("Invalid device host");
        host = bodyHost || "";
        request = compactRequest(rest);
      }
      if (host && !SSH_TOKEN.test(host)) throw new SessionAgentsRequestError("Invalid device host");
    } catch (error) {
      json(res, 400, { error: error instanceof SessionAgentsRequestError ? error.message : "Invalid request" });
      return true;
    }
    if (host) {
      try {
        json(res, 200, isCost ? await remote.costs(host, scope, url.searchParams.get("fresh") === "1") : await remote.compact(host, request));
      } catch (error) {
        const [status, body] = remoteFailure(error);
        json(res, status, body);
      }
      return true;
    }
    if (isCost) {
      try {
        json(res, 200, await costs(scope, { fresh: url.searchParams.get("fresh") === "1" }));
      } catch {
        json(res, 503, { error: "Session agents are unavailable on this device" });
      }
      return true;
    }
    try {
      const result = await compact(request);
      json(res, result.sent || result.cancelled || result.alreadyCompacted ? 200 : result.queued ? 202 : 409, result);
    } catch {
      json(res, 503, { error: "Could not reach the terminal service on this device" });
    }
    return true;
  };
}

export const sessionAgentCostsRouter = createSessionAgentCostsRouter();
