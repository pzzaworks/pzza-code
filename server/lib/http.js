// Access control and HTTP helpers.
//
// The agent is loopback-only, but a hostile web page in a browser on this
// machine can still reach 127.0.0.1, and DNS rebinding can even make such a
// request same-origin. So: (1) every request except /health must carry the
// per-launch bearer token (the app gets it from the process that spawned the
// agent; local tools read it from a 0600 file in STATE_DIR); (2) the Host
// header must be a loopback address on our port; (3) CORS headers are only
// issued to the app's own origins, never "*".
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PORT, STATE_DIR } from "./config.js";

export const AGENT_TOKEN =
  (process.env.PZZA_AGENT_TOKEN || "").trim() || crypto.randomBytes(24).toString("hex");
// Non-secret per-launch instance id, echoed by /health so the app can confirm
// it is talking to the agent it spawned and not to another process that took
// the port first.
export const AGENT_ID = (process.env.PZZA_AGENT_ID || "").trim() || crypto.randomBytes(8).toString("hex");
const TOKEN_FILE = path.join(STATE_DIR, "agent-token");
// Publish only after binding the listener. Imports and unsuccessful starts must
// never replace the credential used by an already-running agent.
export function publishAgentToken() {
  const temporary = path.join(STATE_DIR, `.agent-token-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(temporary, AGENT_TOKEN, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, TOKEN_FILE);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function tokenOk(candidate) {
  if (typeof candidate !== "string" || !candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(AGENT_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function requestToken(req, url) {
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return url ? url.searchParams.get("token") || "" : "";
}

export function hostOk(req) {
  const h = String(req.headers.host || "").toLowerCase();
  return h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}` || h === `[::1]:${PORT}`;
}

// Origins that may read responses cross-origin: the desktop app's webview and
// a browser build served from this machine. Anything else gets no CORS headers.
export function originOk(origin) {
  if (!origin) return false;
  return (
    origin === "tauri://localhost" ||
    origin === "http://tauri.localhost" ||
    origin === "https://tauri.localhost" ||
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)
  );
}

export function cors(res) {
  const origin = res.req && res.req.headers ? res.req.headers.origin : undefined;
  if (!originOk(origin)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

export function json(res, code, body) {
  cors(res);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

export function ndjson(res) {
  cors(res);
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
  return (event) => { if (!res.destroyed) res.write(JSON.stringify(event) + "\n"); };
}

// A JSON request body that routes may dereference: a plain object, never null,
// an array or a primitive (`null` is valid JSON and must not reach a handler).
export function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Without a ceiling, anyone holding the token (an MCP client included) could stream gigabytes
// into memory and take every terminal down with it. The largest legitimate body is a file save:
// the editor opens text up to 2 MiB (TEXT_LIMIT in files.js), and JSON escaping can grow that up
// to six times (\uXXXX), so the ceiling sits above 12 MiB.
export const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

export function readBody(req) {
  return new Promise((resolve) => {
    // Joined before they are read: a character can arrive in two pieces.
    let chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_JSON_BODY_BYTES) {
        // An empty object fails every route's validation; the connection is cut, not drained.
        done = true;
        chunks = [];
        resolve({});
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(c));
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}
