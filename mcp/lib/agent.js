// HTTP client for the local PzzaCode device agent (127.0.0.1:5190). Every tool
// drives the same guarded backend the app uses, so nothing here runs shell
// directly. The agent's per-launch bearer token is taken from the environment
// or the 0600 token file it writes for local tools.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.PZZA_SERVER_URL || "http://127.0.0.1:5190";

function responseError(status, body) {
  try {
    const value = JSON.parse(body);
    if (typeof value?.error === "string") return Object.assign(new Error(`Agent request failed (${status}): ${value.error.slice(0, 4096)}`), {
      status, code: typeof value.code === "string" && /^[A-Z_]{1,80}$/.test(value.code) ? value.code : "AGENT_REQUEST_FAILED",
      ...(typeof value.requestId === "string" && /^[a-f0-9-]{36}$/.test(value.requestId) ? { requestId: value.requestId } : {}),
    });
  } catch { /* Non-JSON responses use the status-only error. */ }
  return new Error(`Agent request failed (${status})`);
}

function agentToken() {
  const env = (process.env.PZZA_AGENT_TOKEN || "").trim();
  if (env) return env;
  const dir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  try {
    return fs.readFileSync(path.join(dir, "pzzacode", "agent-token"), "utf8").trim();
  } catch {
    return "";
  }
}

// The app may ask the user first, who has a few minutes to answer
// (CONFIRM_MS in server/lib/app-control.js) on top of the command's own time.
const TIMEOUT_MS = { "/git/protect": 60_000, "/mcp/repair": 50_000, "/app/control/command": 210_000 };

async function api(p, opts) {
  const token = agentToken();
  const headers = { ...(opts && opts.headers ? opts.headers : {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${p}`, { ...(opts || {}), headers, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS[p] ?? 30_000) });
  const text = await res.text();
  if (!res.ok) throw responseError(res.status, text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export const get = (p) => api(p);
export const post = (p, body) =>
  api(p, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
export const qs = (params) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && `${v}` !== "") u.set(k, `${v}`);
  }
  const s = u.toString();
  return s ? `?${s}` : "";
};
