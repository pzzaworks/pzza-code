import { execFile } from "node:child_process";
import { SSH_TOKEN, remoteNodeCommand } from "./shell.js";
import { validAgentSessionsEndpoint } from "./agent-sessions-query.js";
import { SSH_MUX_OPTIONS, createTurns } from "./device-remote.js";
import { SESSION_AGENTS_COMPACT_PATH, compactBody, validSessionAgentsCostEndpoint } from "./session-agents-query.js";
import { SESSION_STEPS_PATH, validStepsBody } from "./session-steps-query.js";
import { checkedAccounts } from "./accounts.js";
import { checkedConversation, validConversationEndpoint } from "./agent-conversations.js";

// Authentication happens inside the destination account; only the response crosses SSH.
async function requestOnDevice() {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  let input = "";
  // A character can arrive in two pieces.
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const { endpoint, method, body, limit } = JSON.parse(input);
  const file = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "pzzacode", "agent-token");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let token;
  try {
    const meta = fs.fstatSync(fd);
    if (!meta.isFile() || meta.size > 4096 || (meta.mode & 0o077) || (process.getuid && meta.uid !== process.getuid())) throw new Error("Unsafe token file");
    token = fs.readFileSync(fd, "utf8").trim();
  } finally { fs.closeSync(fd); }
  const response = await fetch(`http://127.0.0.1:5190${endpoint}`, {
    method: method === "POST" ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    // The device's own reason (a refused compact), short and as plain text.
    let detail;
    try {
      const text = await response.text();
      const value = text.length <= 4096 ? JSON.parse(text) : null;
      if (value && typeof value.error === "string") detail = value.error.slice(0, 300);
    } catch { /* no reason given */ }
    process.stdout.write(JSON.stringify({ deviceAgentError: response.status, ...(detail ? { detail } : {}) }));
    return;
  }
  const text = await response.text();
  if (text.length > limit) throw new Error("Device response is too large");
  process.stdout.write(text);
}

// The remote shell command that runs a fixed script under the device's own
// Node.js, also where a non-login SSH shell has no node on its PATH. Exits
// 127 when the device has no Node.js at all.
export function deviceNodeCommand(script) {
  return remoteNodeCommand(script, "exit 127");
}

// The bots that live on another device (bot-homes.js). One moves with all it did.
const BOT_READ = /^(?:\/bots\?own(?:&since=[\w%-]{1,120})?|\/telegram)$/;
const BOT_ACTION = /^\/(?:bots\/(?:save|open|setup|remove|pause|ask|job|stop|screen|output|calendar|history|question|answer|renamed|release|adopt|keep|drop)|telegram\/(?:connect|cancel|disconnect|face|wear))$/;
const forBots = (endpoint) => /^\/(?:bots|telegram)\b/.test(endpoint);
const ANSWER_BYTES = 2 * 1024 * 1024, BOTS_BYTES = 16 * 1024 * 1024;

// What another device's agent may be asked, in one fixed form each: reads of
// account summaries and the account list, agent session lists, one past
// conversation for a handoff, a session's agents and their steps, and one action,
// compacting an agent (its own checks still decide).
function allowedRequest(endpoint, method, body) {
  if (forBots(endpoint)) return method === "POST" ? BOT_ACTION.test(endpoint) && !!body && typeof body === "object" && !Array.isArray(body) : method === "GET" && body === undefined && BOT_READ.test(endpoint);
  if (method === "POST" && endpoint === SESSION_STEPS_PATH) return validStepsBody(body);
  if (method === "POST") return endpoint === SESSION_AGENTS_COMPACT_PATH && JSON.stringify(compactBody(body)) === JSON.stringify(body);
  return method === "GET" && body === undefined
    && (/^\/(?:usage|spend)(?:\?fresh=1)?$/.test(endpoint) || endpoint === "/accounts" || validConversationEndpoint(endpoint) || validAgentSessionsEndpoint(endpoint) || validSessionAgentsCostEndpoint(endpoint));
}

const inTurn = createTurns();

export function deviceAgentRequest(host, endpoint, { method = "GET", body } = {}) {
  if (!SSH_TOKEN.test(host) || !allowedRequest(endpoint, method, body)) return Promise.reject(new Error("Invalid device agent request"));
  const limit = forBots(endpoint) ? BOTS_BYTES : ANSWER_BYTES;
  const script = `(${requestOnDevice.toString()})().catch(() => { process.exitCode = 1; });`;
  const command = deviceNodeCommand(script);
  return inTurn(host, () => new Promise((resolve, reject) => {
    // The shared multiplexed connection (after these options, which win)
    // saves a handshake on every poll of a device.
    const child = execFile("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "ConnectionAttempts=1", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no", ...SSH_MUX_OPTIONS, "--", host, command],
      { timeout: 14000, maxBuffer: limit * 2 }, (error, stdout) => {
        if (error) return reject(new Error("Device agent is unavailable. Check trusted SSH access, Node.js and that the app is running on the device."));
        let value;
        try { value = JSON.parse(stdout); } catch { return reject(new Error("Device returned an invalid response")); }
        if (value?.deviceAgentError) {
          const status = value.deviceAgentError;
          const detail = typeof value.detail === "string" ? value.detail.slice(0, 300) : undefined;
          return reject(Object.assign(new Error(status === 401 ? "The device agent authentication is out of date. Restart its managed agent." : "Account data is unavailable on the device."), { status, ...(detail ? { detail } : {}) }));
        }
        resolve(value);
      });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(method === "POST" ? { endpoint, method, body, limit } : { endpoint, limit }));
  }));
}

function createRemoteAccountData(endpoint, markStale, { request = deviceAgentRequest, now = Date.now } = {}) {
  const cache = new Map();
  return async (host, fresh = false) => {
    if (!SSH_TOKEN.test(host)) throw new Error("Invalid device host");
    let entry = cache.get(host);
    if (!entry) { entry = { value: null, pending: null, nextAt: 0, error: null }; cache.set(host, entry); }
    if (entry.pending) return entry.value ?? entry.pending;
    if (!fresh && now() < entry.nextAt) {
      if (entry.value) return entry.value;
      throw entry.error;
    }
    entry.pending = request(host, `${endpoint}${fresh ? "?fresh=1" : ""}`).then(value => {
      if (!Array.isArray(value)) throw new Error("Invalid device account response");
      entry.value = value; entry.error = null; entry.nextAt = now() + 5 * 60 * 1000;
      return value;
    }).catch(error => {
      entry.error = error; entry.nextAt = now() + 30000;
      if (entry.value) {
        entry.value = markStale(entry.value);
        return entry.value;
      }
      throw error;
    }).finally(() => { entry.pending = null; });
    if (entry.value && !fresh) { void entry.pending.catch(() => undefined); return entry.value; }
    return entry.pending;
  };
}

export function createRemoteUsage(options) {
  return createRemoteAccountData("/usage", value => value.map(account => ({ ...account, usage: account.usage ? { ...account.usage, stale: true } : null })), options);
}

export function createRemoteSpend(options) {
  return createRemoteAccountData("/spend", value => value, options);
}

/** Another device's Claude and Codex accounts (GET /accounts there), checked. */
export async function remoteAccounts(host, { request = deviceAgentRequest } = {}) {
  if (!SSH_TOKEN.test(host)) throw new Error("Invalid device host");
  return checkedAccounts(await request(host, "/accounts"));
}

/** One past conversation on another device (GET /agent-sessions/conversation there), checked; null when it has none. */
export async function remoteConversation(host, endpoint, { request = deviceAgentRequest } = {}) {
  if (!SSH_TOKEN.test(host) || !validConversationEndpoint(endpoint)) throw new Error("Invalid conversation request");
  return checkedConversation(await request(host, endpoint));
}
