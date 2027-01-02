// Device agent (server/index.js). In the app (Tauri) the agent runs locally as
// a managed sidecar on 127.0.0.1, so every panel and the MCP talk to the same
// local backend. In the plain browser build the page is served from a device
// port, so the agent is reached on the same hostname at its own port.
import type { RemoteSession } from "./connection";
import type { DeviceOs } from "./devices";
import type { DeviceProcessList, DeviceStats, DockerContainerAction, DockerOverview, ProcessSignal } from "./deviceHubTypes";
import { HAS_TAURI } from "./tauriEnv";
import { createAgentConnection } from "./agentConnection";
import { agentFailure, readableAnswer } from "./agentAnswer";
import { validSessionCreatedAt, validWindowId, type LocatedWindow } from "./windowIdentity";
import { sessionAgent, type SessionAgentChoice, type SessionAgentId } from "../server/lib/session-agents.js";
import type { AgentSessionRow, AgentSessionsQuery, AgentSessionsResponse } from "../server/lib/agent-sessions.js";
import { copyDeadline } from "../server/lib/copy-deadline.js";
import type { SessionPreviousNames } from "../server/lib/session-follow.js";

function serverPort(): number {
  try {
    const v = localStorage.getItem("pzza.serverPort");
    if (v) return Number(v);
  } catch {
    /* default */
  }
  return 5190;
}

// 127.0.0.1 is a "potentially trustworthy" origin, so the webview may fetch it
// even from the app's secure custom-scheme origin. location.hostname in the app
// is the internal tauri host, never where the agent listens - so pin the loopback.
const HOST = HAS_TAURI
  ? "127.0.0.1"
  : typeof location !== "undefined"
    ? location.hostname || "localhost"
    : "localhost";

export const SERVER_HTTP = `http://${HOST}:${serverPort()}`;
export const SERVER_WS = `ws://${HOST}:${serverPort()}/pty`;

const connection = createAgentConnection({
  credentials: async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const [token, instance] = await Promise.all([
      invoke<string>("agent_token"), invoke<string>("agent_instance"),
    ]);
    return { token, instance };
  },
  health: async () => {
    const response = await globalThis.fetch(`${SERVER_HTTP}/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) throw new Error("Agent health check failed");
    return response.json() as Promise<unknown>;
  },
  pause: () => new Promise(resolve => setTimeout(resolve, 300)),
});
function browserToken(): string {
  try { return localStorage.getItem("pzza.agentToken") ?? ""; } catch { return ""; }
}
// Warm synchronous URL builders, but failed verification is retryable.
if (HAS_TAURI) void connection.ready().catch(() => undefined);

async function agentFetch(input: string, init?: RequestInit): Promise<Response> {
  const token = HAS_TAURI ? await connection.ready() : browserToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  try {
    const response = await globalThis.fetch(input, { ...init, headers });
    if (HAS_TAURI && response.status === 401) connection.invalidate();
    return readableAnswer(response, init?.signal);
  } catch (error) {
    if (HAS_TAURI && !init?.signal?.aborted) connection.invalidate();
    throw agentFailure(error, init?.signal);
  }
}

export interface AppControlCommand { id: string; action: string; args: Record<string, unknown>; /** On this computer's clock. */ expiresAt: number }
export interface AppControlOutcome { result?: unknown; error?: string }

// host "" is this device's agent. Another device's agent is reached through
// this agent's SSH relay (/app/control/remote/*), whose calls may include an
// SSH sign-in on top of the device agent's own 15 s long-poll.
async function appControlRequest(host: string, route: string, query: Record<string, string>, init: RequestInit, signal?: AbortSignal, poll = false): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(abort, host ? (poll ? 27000 : 17000) : (poll ? 18000 : 5000));
  const params = new URLSearchParams(host ? { host, ...query } : query).toString();
  try {
    const response = await agentFetch(`${SERVER_HTTP}/app/control/${host ? "remote/" : ""}${route}${params ? `?${params}` : ""}`, { ...init, signal: controller.signal });
    if (!response.ok) {
      const value: unknown = await response.json().catch(() => null);
      const detail = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error.slice(0, 300) : "";
      throw new Error(detail || `App control request failed (${response.status}).`);
    }
    return response.status === 204 ? null : await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
export const registerAppControl = (host: string, clientId: string, label: string, signal: AbortSignal) =>
  appControlRequest(host, "register", {}, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId, label }) }, signal);

export async function pollAppControl(host: string, clientId: string, signal: AbortSignal): Promise<AppControlCommand | null> {
  const value = await appControlRequest(host, "poll", { clientId }, {}, signal, true);
  if (!value || typeof value !== "object" || !("command" in value)) throw new Error("Invalid app control response.");
  if (value.command === null) return null;
  const command = value.command;
  if (!command || typeof command !== "object" || !("id" in command) || typeof command.id !== "string" ||
    !("action" in command) || typeof command.action !== "string" || !("args" in command) ||
    !command.args || typeof command.args !== "object" || Array.isArray(command.args) ||
    !("expiresIn" in command) || typeof command.expiresIn !== "number" || !Number.isFinite(command.expiresIn)) throw new Error("Invalid app control command.");
  return { id: command.id, action: command.action, args: command.args as Record<string, unknown>, expiresAt: Date.now() + command.expiresIn };
}
/** Gives a command the user's time to answer a question about it; returns its new end on this computer's clock. */
export async function askingAppControl(host: string, clientId: string, id: string, signal: AbortSignal): Promise<number> {
  const value = await appControlRequest(host, "asking", {}, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId, id }) }, signal);
  if (!value || typeof value !== "object" || !("expiresIn" in value) || typeof value.expiresIn !== "number") throw new Error("Invalid app control response.");
  return Date.now() + value.expiresIn;
}
export const reportAppControl = (host: string, clientId: string, id: string, outcome: AppControlOutcome, signal: AbortSignal) =>
  appControlRequest(host, "result", {}, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId, id, ...outcome }) }, signal);

export const unregisterAppControl = (host: string, clientId: string) =>
  appControlRequest(host, "client", { clientId }, { method: "DELETE", keepalive: true });

const tokenQ = () => {
  const token = HAS_TAURI ? connection.token() : browserToken();
  return token ? `token=${encodeURIComponent(token)}` : "";
};

// WebSocket URL for the browser build's PTY bridge, carrying the token as a
// query parameter since the upgrade request cannot set headers.
export function wsUrl(): string {
  const q = tokenQ();
  return q ? `${SERVER_WS}?${q}` : SERVER_WS;
}

export type EffectiveModelProvider = SessionAgentId;
export type EffectiveModelEvidence = "reported" | "configured";

export interface SessionActivity {
  session: string;
  window: number;
  active: boolean;
  /** Panes in the window; absent when the device could not say. */
  panes?: number;
  /** Whether the program in its active pane takes several pasted lines as one message; absent when its terminal server cannot say. */
  paste?: boolean;
  command: string;
  effectiveModel: string | null;
  effectiveProvider: EffectiveModelProvider | null;
  effectiveModelEvidence: EffectiveModelEvidence | null;
  /** How the detected agent was started: its catalog mode and account folder, when known. */
  launch?: SessionAgentLaunchInfo;
  /** Whether it was started with a system prompt, for agents that take one, when known. */
  system?: boolean;
}
export interface SessionAgentLaunchInfo {
  mode: string | null;
  account: string | null;
  /** The agent runs with a config folder that cannot be passed back: never restart it with the default one. */
  accountUnusable?: true;
  /** The conversation the agent is in now (a Claude Code session id), when its process reports one. */
  conversation?: string;
  /** Whether the agent is in the middle of a turn, when its process reports it. */
  status?: "busy" | "idle";
  /** When that status last changed (epoch ms, the device's clock), when reported. */
  statusSince?: number;
  /** The user's shell alias or function the agent was started through (local agents only). */
  launcher?: AgentLauncher;
}
/**
 * A shell alias or function that starts an agent (`ca`), as read from the
 * user's shell: what it sets and runs before the arguments typed after it.
 * A refresh resumes the agent through it.
 */
export interface AgentLauncher {
  name: string;
  /** `NAME=value` assignments it makes. */
  env: string[];
  program: string;
  args: string[];
}
export async function fetchSessionActivity(host?: string, signal?: AbortSignal): Promise<SessionActivity[]> {
  const response = await agentFetch(`${SERVER_HTTP}/sessions/activity${host !== undefined ? `?host=${encodeURIComponent(host)}` : ""}`, { signal });
  if (!response.ok) throw new Error("Session activity unavailable");
  return response.json();
}

// Whether a tile's tmux pane is in a mode (copy-mode after a wheel-up), or
// leave it (leave: true, which resolves false once tmux confirmed it).
export async function fetchPaneMode(session: string, window: number | undefined, host: string | undefined, leave: boolean, signal?: AbortSignal): Promise<boolean> {
  const response = await agentFetch(`${SERVER_HTTP}/session/pane-mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: session, window, host, leave }),
    signal,
  });
  if (!response.ok) throw new Error("The terminal pane mode is unavailable.");
  const data: unknown = await response.json();
  if (!data || typeof data !== "object" || !("inMode" in data) || typeof data.inMode !== "boolean") throw new Error("Invalid pane mode response.");
  return data.inMode;
}

// A tile's tmux pane: its recent history and visible rows, oldest first.
export async function fetchPaneLines(session: string, window: number | undefined, host: string | undefined, signal?: AbortSignal): Promise<string[]> {
  const response = await agentFetch(`${SERVER_HTTP}/session/pane-lines`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: session, window, host }),
    signal,
  });
  if (!response.ok) throw new Error("The terminal pane history is unavailable.");
  const data: unknown = await response.json();
  const lines: unknown = data && typeof data === "object" && "lines" in data ? data.lines : undefined;
  if (!Array.isArray(lines)) throw new Error("Invalid pane history response.");
  const text = lines.filter((line): line is string => typeof line === "string");
  if (text.length !== lines.length) throw new Error("Invalid pane history response.");
  return text;
}

// A tile's whole history as its device prints it (see paneHistoryCommand).
export async function fetchPaneHistory(session: string, window: number | undefined, host: string | undefined, signal?: AbortSignal): Promise<string> {
  const response = await agentFetch(`${SERVER_HTTP}/session/pane-history`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: session, window, host }),
    signal,
  });
  if (!response.ok) throw new Error("The terminal history is unavailable.");
  const data: unknown = await response.json();
  if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string") throw new Error("Invalid terminal history response.");
  return data.text;
}

// A tile's tmux pane scroll: its history and visible rows, and how many rows
// copy-mode is scrolled up from the bottom (0 when it is not in copy-mode).
export interface PaneScroll {
  history: number;
  height: number;
  position: number;
  // A full-screen program is on (it scrolls itself, not through tmux).
  alternate: boolean;
}

const scrollCount = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid pane scroll response.");
  return value;
};

// Reads a tile's pane scroll, or with `to` scrolls it there first.
export async function fetchPaneScroll(session: string, window: number | undefined, host: string | undefined, to: number | undefined, signal?: AbortSignal): Promise<PaneScroll> {
  const response = await agentFetch(`${SERVER_HTTP}/session/pane-scroll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: session, window, host, to }),
    signal,
  });
  if (!response.ok) throw new Error("The terminal pane scroll is unavailable.");
  const data: unknown = await response.json();
  if (!data || typeof data !== "object" || !("history" in data) || !("height" in data) || !("position" in data)) throw new Error("Invalid pane scroll response.");
  if (!("alternate" in data) || typeof data.alternate !== "boolean") throw new Error("Invalid pane scroll response.");
  return { history: scrollCount(data.history), height: scrollCount(data.height), position: scrollCount(data.position), alternate: data.alternate };
}

/** What is not committed in a folder: tracked files that changed, new files (a new folder counts once), and the lines of the tracked ones, null when they were not read. */
export interface GitEdits {
  changed: number;
  fresh: number;
  /** The count stopped at its limit. */
  more: boolean;
  added: number | null;
  removed: number | null;
}
// Branch and uncommitted changes of up to 64 folders on one device (null: not a repo).
export interface GitFolderStatus {
  branch: string;
  detached: boolean;
  dirty: boolean;
  ahead: number | null;
  behind: number | null;
  edits: GitEdits | null;
}
export async function fetchGitStatus(host: string, paths: string[], signal?: AbortSignal): Promise<Record<string, GitFolderStatus | null>> {
  const response = await agentFetch(`${SERVER_HTTP}/git/status`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ host, paths }), signal,
  });
  if (!response.ok) throw new Error("Git status unavailable");
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("results" in body) || !body.results || typeof body.results !== "object") throw new Error("Git status unavailable");
  return body.results as Record<string, GitFolderStatus | null>;
}

// Last-output epoch per tmux pane (tmux window_activity). Tiny JSON poll so
// hidden tiles can show a live dot without streaming pty output.
export interface PaneOutputActivity {
  session: string;
  window: number;
  activity: number;
  command: string;
}
export async function fetchPaneOutputActivity(host?: string, signal?: AbortSignal): Promise<PaneOutputActivity[]> {
  const response = await agentFetch(`${SERVER_HTTP}/sessions/output-activity${host !== undefined ? `?host=${encodeURIComponent(host)}` : ""}`, { signal });
  if (!response.ok) throw new Error("Output activity unavailable");
  return response.json();
}

export async function fetchSessions(): Promise<RemoteSession[]> {
  const res = await agentFetch(`${SERVER_HTTP}/sessions`);
  if (!res.ok) throw new Error(`sessions ${res.status}`);
  return res.json();
}

export interface PortProcess {
  pid: number;
  process: string;
  name: string;
  source: "package" | "folder" | "process";
  folder: string | null;
  // The fields below are missing from a source device running an older agent.
  /** What the service is: its framework, or a well-known server. */
  kind?: string | null;
  /** The terminal session it was started from. */
  session?: string | null;
  /** Seconds since the process started. */
  uptime?: number | null;
  /** An operating system or desktop app service, not a developer's. */
  system?: boolean;
  /** A coding agent's own program (its IDE or MCP bridge). */
  agent?: boolean;
}
export interface PortDetails {
  port: number;
  /** "network": other devices can reach it; "local": this device only. */
  scope?: "local" | "network" | null;
  /** Held only by system services, or a protected port. */
  system?: boolean;
  /** Held only by coding agents' own bridges or the app's own sessions. */
  internal?: boolean;
  containers?: Array<{ name: string; runtime: "docker" | "podman"; project?: string; service?: string; container: string; id: string }>;
  processes: PortProcess[];
}
/** Whether a page on this device answers, and when it is about to be shown (`load`), whether it lets itself be framed. */
export async function fetchPageCheck(page: string, load: boolean, signal?: AbortSignal): Promise<{ up: boolean; framable: boolean }> {
  const response = await agentFetch(`${SERVER_HTTP}/ports/page?url=${encodeURIComponent(page)}${load ? "&load=1" : ""}`, { signal });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok || !isGitRecord(value) || typeof value.up !== "boolean") throw new Error("The page could not be looked at.");
  return { up: value.up, framable: value.framable !== false };
}
export async function fetchPortDetails(host?: string, signal?: AbortSignal): Promise<PortDetails[]> {
  const response = await agentFetch(`${SERVER_HTTP}/ports/details${host !== undefined ? `?host=${encodeURIComponent(host)}` : ""}`, { signal });
  if (!response.ok) throw new Error("Service names are unavailable from this device.");
  return response.json();
}

export async function fetchPorts(): Promise<number[]> {
  const res = await agentFetch(`${SERVER_HTTP}/ports`);
  if (!res.ok) throw new Error(`ports ${res.status}`);
  return res.json();
}
export async function killPortProcess(pid: number, host?: string): Promise<{ pid: number; ports: number[] }> {
  const res = await agentFetch(`${SERVER_HTTP}/ports/kill`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(host === undefined ? { pid } : { pid, host }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const value: unknown = await res.json().catch(() => null);
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not stop the process.");
  }
  return res.json();
}
export async function stopPortContainer(id: string, runtime: "docker" | "podman", host?: string): Promise<{ id: string; runtime: string }> {
  const res = await agentFetch(`${SERVER_HTTP}/ports/stop-container`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(host === undefined ? { id, runtime } : { id, runtime, host }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) {
    const value: unknown = await res.json().catch(() => null);
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not stop the container.");
  }
  return res.json();
}

// The live working directory of a session's active pane (empty string if it
// cannot be resolved). Used to root the code editor at the terminal's real cwd.
export async function fetchSessionPath(
  name: string,
  host?: string,
  window?: string | number,
): Promise<string> {
  const params = new URLSearchParams({ name });
  if (host) params.set("host", host);
  if (window !== undefined && window !== null && `${window}` !== "") {
    params.set("window", `${window}`);
  }
  try {
    const res = await agentFetch(`${SERVER_HTTP}/session/path?${params.toString()}`);
    if (!res.ok) return "";
    const data = (await res.json()) as { path?: string };
    return data.path || "";
  } catch {
    return "";
  }
}

export interface RemoteWindow {
  session: string;
  window: number;
  windowName: string;
  active: boolean;
  command: string;
  path: string;
  /** tmux's stable window id ("@7"), when the device reports one. */
  windowId?: string;
}

// Every tmux window on a device. Without `host` the device the agent serves
// by default; "" is the agent's own device.
export async function fetchWindows(host?: string): Promise<RemoteWindow[]> {
  const res = await agentFetch(`${SERVER_HTTP}/windows${host === undefined ? "" : `?host=${encodeURIComponent(host)}`}`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `windows ${res.status}`);
  const value: unknown = await res.json();
  if (!Array.isArray(value)) throw new Error("The device returned an invalid window list.");
  return value;
}

/**
 * Every tmux window on a device right now with the creation time of its
 * session, which ties each window id to the terminal server that issued it.
 * `host` as for fetchWindows ("" is the agent's own device).
 */
export async function locateWindows(host: string): Promise<LocatedWindow[]> {
  const [windows, sessions] = await Promise.all([fetchWindows(host), scanDevice(host)]);
  const created = new Map(sessions.map((session) => [session.name, session.createdAt]));
  return windows.map((window) => {
    const createdAt = created.get(window.session);
    return {
      session: window.session,
      window: window.window,
      ...(validWindowId(window.windowId) ? { windowId: window.windowId } : {}),
      sessionCreatedAt: validSessionCreatedAt(createdAt) ? createdAt : null,
    };
  });
}

export interface McpFramework {
  label: string;
  cli: boolean;
  config: string;
}
export interface McpConfig {
  path: string;
  frameworks: Record<string, McpFramework>;
}
export async function fetchMcpConfig(): Promise<McpConfig> {
  const res = await agentFetch(`${SERVER_HTTP}/mcp/config`);
  if (!res.ok) throw new Error(`mcp config ${res.status}`);
  const value: unknown = await res.json();
  if (!value || typeof value !== "object" || !("path" in value) || typeof value.path !== "string" ||
    !("frameworks" in value) || !value.frameworks || typeof value.frameworks !== "object" || Array.isArray(value.frameworks)) throw new Error("Invalid MCP configuration response");
  const frameworks: Record<string, McpFramework> = {};
  for (const [id, entry] of Object.entries(value.frameworks as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || !("label" in entry) || typeof entry.label !== "string" ||
      !("cli" in entry) || typeof entry.cli !== "boolean" || !("config" in entry) || typeof entry.config !== "string") throw new Error("Invalid MCP framework response");
    frameworks[id] = { label: entry.label, cli: entry.cli, config: entry.config };
  }
  return { path: value.path, frameworks };
}
export interface McpInstallResult {
  ok: boolean;
  via?: string;
  output?: string;
  error?: string | null;
  manual?: boolean;
  unchanged?: boolean;
}
export async function mcpInstall(framework: string): Promise<McpInstallResult> {
  const res = await agentFetch(`${SERVER_HTTP}/mcp/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ framework }),
  });
  return res.json();
}

// Upload a pasted image to the devbox and get back a path the agent can read.
export async function uploadPasteImage(blob: Blob, host?: string, signal?: AbortSignal): Promise<string> {
  const res = await agentFetch(`${SERVER_HTTP}/paste-image${host !== undefined ? `?host=${encodeURIComponent(host)}` : ""}`, {
    method: "POST",
    headers: { "Content-Type": blob.type || "image/png" },
    body: blob,
    signal,
  });
  const data = (await res.json()) as { path?: string; error?: string };
  if (!res.ok) throw new Error(data.error || `Image upload failed (${res.status})`);
  if (!data.path) throw new Error("paste-image: no path");
  return data.path;
}

async function withRequestDeadline<T>(timeout: number, signal: AbortSignal | undefined, run: (boundedSignal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("Device request timed out", "TimeoutError")), timeout);
  try { return await run(controller.signal); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

export async function uploadTerminalDrop(files: File[], host: string | undefined, signal: AbortSignal): Promise<{ id: string; paths: string[] }> {
  if (!files.length || files.length > 8 || files.some(file => file.size > 16 * 1024 * 1024) || files.reduce((total, file) => total + file.size, 0) > 32 * 1024 * 1024) {
    throw new Error("Drop at most eight files, up to 16 MB each and 32 MB total.");
  }
  const query = new URLSearchParams({ files: JSON.stringify(files.map(file => ({ name: file.name, size: file.size }))) });
  if (host !== undefined) query.set("host", host);
  return withRequestDeadline(copyDeadline(files.reduce((total, file) => total + file.size, 0)) + 10_000, signal, async boundedSignal => {
    const response = await agentFetch(`${SERVER_HTTP}/terminal-drop?${query}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Blob(files), signal: boundedSignal,
    });
    const value: unknown = await response.json();
    if (!response.ok) throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `File upload failed (${response.status})`);
    if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !/^[a-f0-9]{32}$/.test(value.id)) throw new Error("The device returned an invalid upload receipt.");
    if (!("paths" in value) || !Array.isArray(value.paths) || value.paths.length !== files.length ||
        !value.paths.every((path: unknown): path is string => typeof path === "string" && path.startsWith("/") && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path))) {
      await discardTerminalDrop(value.id);
      throw new Error("The device returned invalid uploaded file paths.");
    }
    return { id: value.id, paths: value.paths };
  });
}

export async function discardTerminalDrop(id: string): Promise<void> {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid upload receipt.");
  const response = await agentFetch(`${SERVER_HTTP}/terminal-drop?id=${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Could not clean up the uploaded files.");
}

/** "already-closed": the window a window id named had closed already, and nothing was terminated. */
export type KillOutcome = "terminated" | "already-closed";

// Kill a tmux session (or a single window). Pass host to kill on another
// device. A window tile passes the stable id of the window it shows
// (`windowId`): the device then ends exactly that window, never whatever holds
// its index now, and answers 409 when that window is gone.
export async function killSession(name: string, window?: number, host?: string, windowId?: string): Promise<KillOutcome> {
  if (windowId !== undefined && !validWindowId(windowId)) throw new Error("Invalid window.");
  const targetHost = HAS_TAURI ? host ?? "" : host;
  const res = await agentFetch(`${SERVER_HTTP}/kill`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, window, host: targetHost, ...(windowId ? { windowId } : {}) }),
  });
  const outcome: KillOutcome = res.status === 409 && windowId ? "already-closed" : "terminated";
  if (!res.ok && outcome !== "already-closed") throw new Error((await res.json().catch(() => ({}))).error || `kill ${res.status}`);
  if (HAS_TAURI && !targetHost) await recordLocalSessions();
  globalThis.window.dispatchEvent(new CustomEvent("pzza:sessions-changed", { detail: { name, host: targetHost ?? "", window } }));
  return outcome;
}

// The native side keeps a record of the local sessions to bring back after
// the terminal server is replaced (see sessionRefresh). A terminated session
// is taken out of it right away: otherwise a quit, logout or reboot within the
// next periodic record would bring it back with its agent started again.
// Agents stay as recorded (null). Best effort: the next periodic record
// catches up when this one cannot run.
async function recordLocalSessions(): Promise<void> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("local_tmux_record_sessions", { agents: null });
  } catch {
    /* No local terminal server or a refresh is running: the periodic record follows. */
  }
}

export interface Account {
  provider: "claude" | "codex";
  label: string;
  dir: string;
  email?: string;
  plan?: string;
}
// Claude / Codex accounts (config dirs) on a device ("" = this one).
export async function fetchAccounts(host = ""): Promise<Account[]> {
  const res = await agentFetch(`${SERVER_HTTP}/accounts${host ? `?host=${encodeURIComponent(host)}` : ""}`);
  if (!res.ok) throw new Error(`accounts ${res.status}`);
  return res.json();
}

// Start an independent shell at the source pane's live working directory.
export async function duplicateSession(name: string, window?: number, host?: string): Promise<{ name: string; cwd: string }> {
  const res = await agentFetch(`${SERVER_HTTP}/sessions/duplicate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, window, host: HAS_TAURI ? host ?? "" : host }),
  });
  const data: unknown = await res.json();
  if (!res.ok) throw new Error(data && typeof data === "object" && "error" in data && typeof data.error === "string"
    ? data.error : "Could not duplicate the session");
  if (!data || typeof data !== "object" || !("name" in data) || typeof data.name !== "string" || !data.name ||
      !("cwd" in data) || typeof data.cwd !== "string" || !data.cwd) throw new Error("Invalid duplicate session response");
  return { name: data.name, cwd: data.cwd };
}

/**
 * Every session on a device with the names it had before a rename ("" is the
 * agent's own device), so tiles that still use an old name can follow it.
 */
export async function fetchPreviousNames(host: string): Promise<SessionPreviousNames[]> {
  const res = await agentFetch(`${SERVER_HTTP}/sessions/previous-names?host=${encodeURIComponent(host)}`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `previous names ${res.status}`);
  const value: unknown = await res.json();
  if (!Array.isArray(value)) throw new Error("The device returned an invalid session list.");
  return value.filter((item: unknown): item is SessionPreviousNames =>
    !!item && typeof item === "object" && "name" in item && typeof item.name === "string" &&
    "previous" in item && Array.isArray(item.previous) && item.previous.every((name: unknown) => typeof name === "string") &&
    (!("taken" in item) || (Array.isArray(item.taken) && item.taken.every((name: unknown) => typeof name === "string"))));
}

/** The device refused a rename before changing anything. */
export class SessionRenameRefused extends Error {}

// Rename the tmux session itself, or one window of it when `window` is given
// (with the stable `windowId` the tile was opened on, when known). Resolves
// with the name the device applied (trimmed); rejects with the device's
// message when the name is invalid or already used by another session.
export async function renameSession(name: string, newName: string, host?: string, window?: number, windowId?: string): Promise<string> {
  if (windowId !== undefined && !validWindowId(windowId)) throw new Error("Invalid window.");
  const targetHost = HAS_TAURI ? host ?? "" : host;
  const res = await agentFetch(`${SERVER_HTTP}/sessions/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, newName, host: targetHost, window, ...(window !== undefined && windowId ? { windowId } : {}) }),
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "Could not rename the session";
    // An invalid or taken name, or a session that is gone: nothing was renamed.
    // Any other failure may have come after tmux renamed it.
    throw res.status === 400 || res.status === 409 ? new SessionRenameRefused(message) : new Error(message);
  }
  if (!data || typeof data !== "object" || !("name" in data) || typeof data.name !== "string" || !data.name) throw new Error("Invalid rename response");
  // The native session record must not bring the old name back after a
  // restart. Not awaited: the caller moves the tile to the new name first, so
  // a tile reattaching meanwhile never recreates the old name.
  if (HAS_TAURI && !targetHost && window === undefined) void recordLocalSessions();
  globalThis.window.dispatchEvent(new CustomEvent("pzza:sessions-changed", { detail: { name, host: targetHost ?? "", window } }));
  return data.name;
}

// Create a tmux session up front, optionally bound to a specific agent account.
/** One window of a device's session as its terminal server reports it (server/lib/session-restore.js). */
export interface LayoutWindow { index: number; panes: number; command: string; history: number; path: string }
/** A device's boot, its terminal server ("" when none runs) and its sessions. */
export interface SessionLayout { boot: string; server: string; sessions: { name: string; windows: LayoutWindow[] }[] }

export async function fetchSessionLayout(host: string, signal?: AbortSignal): Promise<SessionLayout> {
  const response = await agentFetch(`${SERVER_HTTP}/sessions/layout?host=${encodeURIComponent(host)}`, { signal: signal ?? AbortSignal.timeout(25000) });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok || !value || typeof value !== "object") throw new Error("Session layout unavailable");
  const v = value as Record<string, unknown>;
  const sessions = Array.isArray(v.sessions) ? v.sessions.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const s = entry as Record<string, unknown>;
    if (typeof s.name !== "string" || !Array.isArray(s.windows)) return [];
    const windows = s.windows.flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const w = item as Record<string, unknown>;
      return Number.isInteger(w.index) ? [{ index: w.index as number, panes: Number(w.panes) || 1, command: typeof w.command === "string" ? w.command : "", history: Number(w.history) || 0, path: typeof w.path === "string" ? w.path : "" }] : [];
    });
    return windows.length ? [{ name: s.name, windows }] : [];
  }) : [];
  return { boot: typeof v.boot === "string" ? v.boot : "", server: typeof v.server === "string" ? v.server : "", sessions };
}

/** A session to create again: its windows with folder and the agent that ran there. */
export interface RestoreSessionInput {
  name: string;
  windows: { index: number; path: string; agent?: { id: string; mode: string | null; account: string | null; conversation?: string } }[];
}
export interface RestoreSessionsResult { restored: string[]; resumed: string[]; failed: { session: string; error: string; unreachable?: boolean }[] }

export async function restoreDeviceSessions(host: string, sessions: RestoreSessionInput[]): Promise<RestoreSessionsResult> {
  const response = await agentFetch(`${SERVER_HTTP}/sessions/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host, sessions }),
    signal: AbortSignal.timeout(sessions.length * 25000 + 5000),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok || !value || typeof value !== "object") throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not restore the sessions.");
  const v = value as Record<string, unknown>;
  const names = (field: unknown) => (Array.isArray(field) ? field.filter((item): item is string => typeof item === "string") : []);
  const failed = Array.isArray(v.failed) ? v.failed.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const f = item as Record<string, unknown>;
    return typeof f.session === "string" ? [{ session: f.session, error: typeof f.error === "string" ? f.error : "", ...(f.unreachable === true ? { unreachable: true } : {}) }] : [];
  }) : [];
  return { restored: names(v.restored), resumed: names(v.resumed), failed };
}

/** Where a session's work landed on the device it moved to (server/lib/session-move.js). */
export interface MovedSessionWork {
  /** The session's folder on the target device. */
  folder: string;
  top: string;
  branch: string | null;
  head: string;
  /** Files changed against HEAD that came along uncommitted. */
  changes: number;
  /** Untracked files too large to carry, left on the source device. */
  skipped: number;
  /** The checkout did not exist on the target device and was cloned. */
  cloned: boolean;
  /** The checkpoint holding the target checkout's own work from before the move, if it had any. */
  backup: number | null;
  /** A local branch of the same name on the target that the move replaced, kept at refs/pzzacode/move-replaced. */
  replaced: string | null;
}

/** What travels in a handoff: the same conversation, a handoff brief for any agent, or only the work. */
export type HandoffCarry = "conversation" | "brief" | "none";

/** A handoff request (server/lib/session-handoff.js validateHandoffRequest). */
export interface HandoffRequest {
  from: string;
  to: string;
  folder: string;
  session?: string;
  source: { agent: SessionAgentId | null; conversation?: string; account?: string };
  target: { agent: SessionAgentId | null; account?: string };
  carry: HandoffCarry;
}

/** What the new session starts from after a handoff. */
export interface HandoffResult {
  /** The session's folder where the new session runs. */
  folder: string;
  /** Where the checkout landed on another device; null on the same device. */
  work: MovedSessionWork | null;
  /** The carried conversation and the account folder it now sits in (null: the default one). */
  conversation: { id: string; account: string | null } | null;
  /** The handoff file on the target device and the prompt that points the new agent at it. */
  brief: { path: string; prompt: string; turns: number; transcript: boolean } | null;
}

function parseMovedSessionWork(value: unknown): MovedSessionWork | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const text = (field: unknown): field is string => typeof field === "string";
  const count = (field: unknown): number => (typeof field === "number" && Number.isSafeInteger(field) && field >= 0 ? field : 0);
  if (!text(v.folder) || !v.folder.startsWith("/") || !text(v.top) || !text(v.head)) return null;
  return {
    folder: v.folder, top: v.top, head: v.head,
    branch: text(v.branch) ? v.branch : null,
    changes: count(v.changes), skipped: count(v.skipped),
    cloned: v.cloned === true,
    backup: typeof v.backup === "number" && Number.isSafeInteger(v.backup) ? v.backup : null,
    replaced: text(v.replaced) ? v.replaced : null,
  };
}

function parseHandoffResult(value: unknown): HandoffResult | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const text = (field: unknown): field is string => typeof field === "string";
  if (!text(v.folder) || !v.folder.startsWith("/")) return null;
  const work = v.work === null ? null : parseMovedSessionWork(v.work);
  if (v.work !== null && !work) return null;
  const carried = v.conversation as Record<string, unknown> | null | undefined;
  const brief = v.brief as Record<string, unknown> | null | undefined;
  return {
    folder: v.folder,
    work,
    conversation: carried && typeof carried === "object" && text(carried.id)
      ? { id: carried.id, account: text(carried.account) && carried.account.startsWith("/") ? carried.account : null } : null,
    brief: brief && typeof brief === "object" && text(brief.path) && brief.path.startsWith("/") && text(brief.prompt)
      ? { path: brief.path, prompt: brief.prompt, turns: typeof brief.turns === "number" && Number.isSafeInteger(brief.turns) ? brief.turns : 0, transcript: brief.transcript === true }
      : null,
  };
}

/**
 * Hands a session over to another device, account or agent ("" = this
 * device): its checkout on another device, and its conversation or a handoff
 * brief for the agent that takes over. The session itself keeps running.
 */
export async function handoffSession(input: HandoffRequest, signal?: AbortSignal): Promise<HandoffResult> {
  const response = await agentFetch(`${SERVER_HTTP}/sessions/handoff`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not hand the session over.");
  const result = parseHandoffResult(value);
  if (!result) throw new Error("The device returned an unexpected answer.");
  return result;
}

export async function createSession(
  name: string,
  cwd?: string,
  account?: { provider: string; dir: string },
  host?: string,
  agent?: SessionAgentChoice,
  worktree?: boolean,
  base?: string,
  deviceSetup?: DeviceSetupRequest,
): Promise<{ agentStarted?: boolean; cwd?: string; setup?: WorktreeSetupReport; setupStarted?: boolean; deviceSetupStarted?: boolean }> {
  const response = await agentFetch(`${SERVER_HTTP}/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name, cwd, account, host, agent, worktree: worktree || undefined, base: worktree && base ? base : undefined,
      deviceSetup: deviceSetup?.id,
      deviceSetupConnection: deviceSetup && "connection" in deviceSetup ? deviceSetup.connection : undefined,
    }),
    // A worktree also copies its setup files before the session starts.
    signal: AbortSignal.timeout(worktree ? 80000 : 20000),
  });
  if (!response.ok) {
    const value: unknown = await response.json().catch(() => null);
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not create the session.");
  }
  const value: unknown = await response.json().catch(() => null);
  if (!value || typeof value !== "object") return {};
  return {
    agentStarted: "agentStarted" in value && typeof value.agentStarted === "boolean" ? value.agentStarted : undefined,
    cwd: "cwd" in value && typeof value.cwd === "string" && value.cwd.startsWith("/") ? value.cwd : undefined,
    setup: "setup" in value ? parseWorktreeSetupReport(value.setup) : undefined,
    setupStarted: "setupStarted" in value && typeof value.setupStarted === "boolean" ? value.setupStarted : undefined,
    deviceSetupStarted: "deviceSetupStarted" in value && typeof value.deviceSetupStarted === "boolean" ? value.deviceSetupStarted : undefined,
  };
}

// A fixed setup command a new terminal runs on a device (server/lib/device-setup.js):
// install git, or install the GitHub CLI and sign git in through it (https or ssh).
export type DeviceSetupId = "git" | "github" | "github-ssh";
/**
 * How this machine reaches a device being added (the Add a device dialog's SSH
 * details), the agent's settings there, and `result`: the install run's id
 * from the dialog's install stream, which waits for that run to finish.
 */
export interface DeviceSetupConnection {
  target: string; port?: number; identity?: string;
  agentPort?: number; serverHost?: string; result: string;
  /** Update an installed agent, keeping its own port and role. */
  update?: boolean;
}
// The agent install runs in a terminal on this machine when sudo on the device
// needs a password: an interactive ssh there, where sudo asks for it.
export type DeviceSetupRequest =
  | { id: DeviceSetupId }
  | { id: "agent-install"; connection: DeviceSetupConnection };

// What a new worktree got from its repository's setup: files copied from the
// main checkout, files skipped (with why), the commands typed before the
// agent, and whether commands were held back for approval.
export interface WorktreeSetupReport {
  copied: string[];
  skipped: Array<{ path: string; reason: string }>;
  run: string[];
  unapproved: boolean;
  error: string | null;
}
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
function parseWorktreeSetupReport(value: unknown): WorktreeSetupReport | undefined {
  if (!isGitRecord(value) || !isStringList(value.copied) || !isStringList(value.run) || typeof value.unapproved !== "boolean" || !Array.isArray(value.skipped)) return undefined;
  const skipped = value.skipped.flatMap((entry: unknown) => (
    isGitRecord(entry) && typeof entry.path === "string" && typeof entry.reason === "string" ? [{ path: entry.path, reason: entry.reason }] : []));
  return { copied: value.copied, skipped, run: value.run, unapproved: value.unapproved, error: typeof value.error === "string" ? value.error : null };
}

export type QuickChatAgent = SessionAgentId;
export type QuickChatLauncher = SessionAgentId;
export interface QuickChatSession {
  session: string;
  host: string;
  // The profile that owns the managed conversation. It is not a claim about
  // the process currently running behind a proxy launcher.
  agent: QuickChatAgent;
  launcher: QuickChatLauncher;
  identity: string;
}

function isQuickChatResponse(value: unknown, host: string): value is QuickChatSession {
  return Boolean(value && typeof value === "object" &&
    "session" in value && value.session === "pzza-quick-chat" &&
    "host" in value && value.host === host &&
    "agent" in value && sessionAgent(value.agent) !== undefined &&
    "launcher" in value && value.launcher === value.agent &&
    "identity" in value && typeof value.identity === "string" && /^\$[0-9]+:[0-9]+:[0-9]+$/.test(value.identity));
}

// `account`: the config folder the agent runs with on that device (see
// quickChatAccount), so the chat opens the same account as its sessions.
export async function openQuickChat(host: string, agent: QuickChatAgent, account?: string): Promise<QuickChatSession> {
  const response = await agentFetch(`${SERVER_HTTP}/quick-chat/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host, agent, ...(account ? { account } : {}) }),
    signal: AbortSignal.timeout(20000),
  });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not open Quick Chat.");
  if (!isQuickChatResponse(value, host)) throw new Error("Invalid Quick Chat response.");
  return value;
}

export async function verifyQuickChat(host: string, agent: QuickChatAgent, identity: string, signal?: AbortSignal): Promise<void> {
  if (!/^\$[0-9]+:[0-9]+:[0-9]+$/.test(identity)) throw new Error("Quick Chat session identity is unavailable.");
  await withRequestDeadline(15000, signal, async boundedSignal => {
    const response = await agentFetch(`${SERVER_HTTP}/quick-chat/verify`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ host, agent, identity }), signal: boundedSignal,
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      const message = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Quick Chat connection is unavailable.";
      throw Object.assign(new Error(message), { status: response.status });
    }
    if (!value || typeof value !== "object" || !("verified" in value) || value.verified !== true) throw new Error("Could not verify the existing Quick Chat session.");
  });
}

export async function closeQuickChat(host: string): Promise<void> {
  const response = await agentFetch(`${SERVER_HTTP}/quick-chat/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host }),
    signal: AbortSignal.timeout(20000),
  });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Could not close Quick Chat.");
  if (!value || typeof value !== "object" || !("closed" in value) || value.closed !== true) throw new Error("Invalid Quick Chat response.");
}

// Scan every tmux session on a device (host empty = the connected device).
export async function scanDevice(host: string): Promise<RemoteSession[]> {
  const res = await agentFetch(`${SERVER_HTTP}/scan?host=${encodeURIComponent(host)}`);
  if (!res.ok) throw new Error(`scan ${res.status}`);
  return res.json();
}

export interface Capabilities {
  role: "receiver" | "source";
  forward: boolean;
  host: string | null;
}
export async function fetchCapabilities(): Promise<Capabilities> {
  const res = await agentFetch(`${SERVER_HTTP}/capabilities`);
  if (!res.ok) throw new Error(`capabilities ${res.status}`);
  return res.json();
}

export interface UsageWindow {
  utilization: number;
  resets_at: string | null;
}
export interface UsageBalance {
  name: string;
  amount: number;
  unit: "usd" | "credits";
}
export interface UsageScoped {
  name: string;
  percent: number;
  resets_at: string | null;
}
export interface AccountUsage {
  sourceHost?: string;
  sourceName?: string;
  provider: SessionAgentId;
  label: string;
  email?: string;
  keyHint?: string;
  plan?: string;
  tier?: string | null;
  usage: {
    five_hour: UsageWindow | null;
    seven_day: UsageWindow | null;
    scoped: UsageScoped[];
    updatedAt?: number;
    stale?: boolean;
    retryAt?: number | null;
    // "session": read from the agent's own session files because its usage
    // endpoint could not be reached; updatedAt is when the agent recorded it.
    source?: "session";
    // Prepaid balances (credits or dollars left), shown as amounts, not bars.
    balances?: UsageBalance[];
  } | null;
  // Its sign-in ran out here; running the agent once renews it.
  lapsed?: boolean;
  error: string | null;
}
// Agent account usage on the connected device: 5h and weekly windows, named limits and balances.
// `fresh` re-reads accounts; provider cooldowns still apply.
export async function fetchUsage(fresh = false, host = ""): Promise<AccountUsage[]> {
  const params = new URLSearchParams({ host, ...(fresh ? { fresh: "1" } : {}) });
  const res = await agentFetch(`${SERVER_HTTP}/usage?${params}`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`usage ${res.status}`);
  return res.json();
}
export async function fixUsage(provider: string, label: string): Promise<void> {
  const res = await agentFetch(`${SERVER_HTTP}/usage/fix`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, label }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    const value: unknown = await res.json().catch(() => null);
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `usage fix ${res.status}`);
  }
}

export interface DirEntry {
  name: string;
  dir: boolean;
  /** A link that leads to a folder; deleting it leaves that folder alone. */
  link?: boolean;
}
// File access runs on the connected device by default; pass `host` (an added
// device's ssh target) to read/write that device's files over ssh instead.
const hostQ = (host?: string) => (host ? `&host=${encodeURIComponent(host)}` : "");

// The version of a file's bytes on disk (hex SHA-256), when the device's agent
// reports one. Agents that do not report it leave it out.
const FILE_VERSION = /^[0-9a-f]{64}$/;
const fileVersion = (value: unknown): string | undefined => (typeof value === "string" && FILE_VERSION.test(value) ? value : undefined);

// Read a text file (restricted to the home tree).
export async function readFile(
  path: string,
  host?: string,
): Promise<{ content: string; tooLarge?: boolean; binary?: boolean; sha256?: string }> {
  const res = await agentFetch(`${SERVER_HTTP}/file/read?path=${encodeURIComponent(path)}${hostQ(host)}`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `read ${res.status}`);
  const value: unknown = await res.json();
  const body = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (typeof body.content !== "string") throw new Error("The file could not be read.");
  const sha256 = fileVersion(body.sha256);
  return { content: body.content, ...(body.tooLarge === true ? { tooLarge: true } : {}), ...(body.binary === true ? { binary: true } : {}), ...(sha256 ? { sha256 } : {}) };
}

/** The file on disk is not the version the save was based on (it changed since it was read). */
export class FileChangedOnDiskError extends Error {
  constructor() {
    super("The file changed on disk after it was opened.");
    this.name = "FileChangedOnDiskError";
  }
}
// Direct URL to a file's raw bytes (served with its media type) - use it as the
// src of an <img> or PDF viewer to preview binary files in the code view.
export function fileRawUrl(path: string, host?: string): string {
  const q = tokenQ();
  return `${SERVER_HTTP}/file/raw?path=${encodeURIComponent(path)}${hostQ(host)}${q ? `&${q}` : ""}`;
}
// Writes a text file. With `expectedSha256` (the version read), an agent that
// supports it refuses with 409 and code "changed" when the file on disk is
// another version, and returns the new version; older agents ignore it and
// write unconditionally. Other refusals carry the agent's own message.
export async function writeFile(path: string, content: string, host?: string, expectedSha256?: string): Promise<{ sha256?: string }> {
  const res = await agentFetch(`${SERVER_HTTP}/file/write`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, content, host, ...(expectedSha256 ? { expectedSha256 } : {}) }),
  });
  const value: unknown = await res.json().catch(() => null);
  const body = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!res.ok) {
    if (res.status === 409 && expectedSha256 && body.code === "changed") throw new FileChangedOnDiskError();
    throw new Error(typeof body.error === "string" && body.error ? body.error : `write ${res.status}`);
  }
  const sha256 = fileVersion(body.sha256);
  return sha256 ? { sha256 } : {};
}
export async function moveFile(root: string, path: string, destination: string, host?: string): Promise<{ path: string }> {
  const res = await agentFetch(`${SERVER_HTTP}/fs/move`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root, path, destination, host }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `move ${res.status}`);
  return res.json();
}

export async function deleteFile(root: string, path: string, host?: string): Promise<{ ok: true }> {
  const res = await agentFetch(`${SERVER_HTTP}/fs/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root, path, host }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `delete ${res.status}`);
  return res.json();
}

/** Makes an empty file or folder at `path` (inside `root`); refused with 409 when anything is already there. */
export async function createFsEntry(root: string, path: string, kind: "file" | "folder", host?: string): Promise<{ path: string }> {
  const res = await agentFetch(`${SERVER_HTTP}/fs/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root, path, kind, host }),
  });
  const value: unknown = await res.json().catch(() => null);
  const body = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!res.ok) throw Object.assign(new Error(typeof body.error === "string" && body.error ? body.error : `create ${res.status}`), { status: res.status });
  if (typeof body.path !== "string") throw new Error("The device did not confirm the new item.");
  return { path: body.path };
}

/** One file or folder's metadata. `modified` is milliseconds since the epoch. */
export interface FsStat {
  path: string;
  name: string;
  type: "file" | "dir" | "link" | "other";
  size: number;
  modified: number;
}
const FS_STAT_TYPES: readonly FsStat["type"][] = ["file", "dir", "link", "other"];

export async function fetchFileStat(path: string, host?: string, signal?: AbortSignal): Promise<FsStat> {
  const res = await agentFetch(`${SERVER_HTTP}/fs/stat?path=${encodeURIComponent(path)}${hostQ(host)}`, { signal });
  const value: unknown = await res.json().catch(() => null);
  const body = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!res.ok) throw Object.assign(new Error(typeof body.error === "string" && body.error ? body.error : `stat ${res.status}`), { status: res.status });
  const type = FS_STAT_TYPES.find((entry) => entry === body.type);
  if (typeof body.path !== "string" || typeof body.name !== "string" || !type || !Number.isFinite(body.size) || !Number.isFinite(body.modified)) {
    throw new Error("Invalid item details from the device.");
  }
  return { path: body.path, name: body.name, type, size: body.size as number, modified: body.modified as number };
}

export async function listDir(
  path?: string,
  host?: string,
  signal?: AbortSignal,
): Promise<{ path: string; parent: string; entries: DirEntry[] }> {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  if (host !== undefined) params.set("host", host);
  const q = params.toString();
  const res = await agentFetch(`${SERVER_HTTP}/fs/list${q ? `?${q}` : ""}`, { signal });
  if (!res.ok) {
    const value: unknown = await res.json().catch(() => null);
    const message = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `Folder listing failed (${res.status})`;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return res.json();
}

// ---- Project files and text search (the editor's Quick Open and project search) ----

/** Every file under an editor folder, as paths relative to `root` (the folder as the device resolved it). */
export interface CodeFileList {
  root: string;
  tool: string;
  files: string[];
  truncated: boolean;
}
export interface CodeSearchMatch {
  line: number;
  text: string;
  /** Matched [from, to) character ranges in `text`. */
  ranges: [number, number][];
}
export interface CodeSearchFile {
  path: string;
  matches: CodeSearchMatch[];
}
export interface CodeSearchResult {
  root: string;
  tool: string;
  files: CodeSearchFile[];
  matchCount: number;
  truncated: boolean;
  timedOut: boolean;
}
export interface CodeSearchQuery {
  root: string;
  host?: string;
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  /** Which files to cover, like "src, *.ts, !*.test.ts"; all of them when left out. */
  files?: string;
}

const isCodeRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCodeStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

async function codeRequest(path: string, init: RequestInit, fallback: string): Promise<Record<string, unknown>> {
  const res = await agentFetch(`${SERVER_HTTP}${path}`, init);
  const value: unknown = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(isCodeRecord(value) && typeof value.error === "string" ? value.error : fallback), { status: res.status });
  if (!isCodeRecord(value) || typeof value.root !== "string" || typeof value.tool !== "string" || typeof value.truncated !== "boolean") throw new Error(fallback);
  return value;
}

function parseCodeRange(value: unknown): [number, number] | null {
  return Array.isArray(value) && value.length === 2 && Number.isInteger(value[0]) && Number.isInteger(value[1]) ? [value[0], value[1]] : null;
}
function parseSearchFile(value: unknown): CodeSearchFile | null {
  if (!isCodeRecord(value) || typeof value.path !== "string" || !Array.isArray(value.matches)) return null;
  const matches: CodeSearchMatch[] = [];
  for (const match of value.matches) {
    if (!isCodeRecord(match) || !Number.isInteger(match.line) || typeof match.text !== "string" || !Array.isArray(match.ranges)) return null;
    const ranges = match.ranges.map(parseCodeRange).filter((range): range is [number, number] => range !== null);
    matches.push({ line: Number(match.line), text: match.text, ranges });
  }
  return { path: value.path, matches };
}

export async function fetchCodeFiles(root: string, host?: string, signal?: AbortSignal): Promise<CodeFileList> {
  const params = new URLSearchParams({ root });
  if (host) params.set("host", host);
  const value = await codeRequest(`/code/files?${params}`, { signal }, "The file list is unavailable");
  if (!isCodeStrings(value.files)) throw new Error("The file list is unavailable");
  return { root: String(value.root), tool: String(value.tool), files: value.files, truncated: value.truncated === true };
}

export async function searchCode(query: CodeSearchQuery, signal?: AbortSignal): Promise<CodeSearchResult> {
  const value = await codeRequest("/code/search", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(query), signal,
  }, "Search is unavailable");
  if (!Array.isArray(value.files) || typeof value.matchCount !== "number") throw new Error("Search is unavailable");
  const files = value.files.map(parseSearchFile);
  if (files.some((file) => file === null)) throw new Error("Search is unavailable");
  return {
    root: String(value.root), tool: String(value.tool), files: files.filter((file): file is CodeSearchFile => file !== null),
    matchCount: value.matchCount, truncated: value.truncated === true, timedOut: value.timedOut === true,
  };
}

// A model without rates of its own yet, priced at its family's previous release.
export interface EstimatedModel {
  model: string;
  pricedAs: string;
}
export interface SpendWindow {
  cost: number | null; // null when any tokens lack verified rates
  pricedCost: number; // known subtotal, not a complete estimate when cost is null
  tokens: number;
  unpricedTokens: number;
  unpricedModels: string[];
  estimatedModels?: EstimatedModel[];
}
export interface SpendDay extends SpendWindow {
  day: string; // YYYY-MM-DD
}
export interface AccountSpend {
  sourceHost?: string;
  provider: SessionAgentId;
  label: string;
  // "agent-recorded": the cost the agent itself stored with each session.
  pricingBasis: "standard-api-short-context" | "agent-recorded";
  // False when the agent records cost but no token counts (Crush).
  tokensTracked?: false;
  today: SpendWindow;
  yesterday: SpendWindow;
  window: SpendWindow;
  days: SpendDay[]; // per-day series for the trailing window (oldest first)
}
// Estimated spend per account (today / yesterday / trailing 30 days), computed
// from transcripts on the requested device. First call can take a few seconds; the agent caches it.
export async function fetchSpend(fresh = false, host = ""): Promise<AccountSpend[]> {
  const params = new URLSearchParams({ host, ...(fresh ? { fresh: "1" } : {}) });
  const res = await agentFetch(`${SERVER_HTTP}/spend?${params}`, { signal: host ? AbortSignal.timeout(15000) : undefined });
  if (!res.ok) throw new Error(`spend ${res.status}`);
  return res.json();
}

// Cost and time span of the agent session a tile runs, from the agent's local
// transcript on this device (matched by folder and start time, best effort).
export interface SessionCost {
  found: boolean;
  provider: SessionAgentId;
  startedAt?: number;
  lastAt?: number;
  subagents?: number;
  models?: string[];
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Null when a model has no known price; pricedCost is then a lower bound. */
  cost?: number | null;
  pricedCost?: number;
  unpricedModels?: string[];
  estimatedModels?: EstimatedModel[];
  pricingBasis?: AccountSpend["pricingBasis"];
  /** The latest request of the main conversation against its context window. */
  context?: SessionContext | null;
  /** When the conversation was compacted (epoch ms) with no request since: its context is not known until the next one. */
  compactedAt?: number;
}
export async function fetchSessionCost(provider: SessionAgentId, cwd: string, since: number, signal?: AbortSignal): Promise<SessionCost> {
  const params = new URLSearchParams({ provider, cwd, since: String(Math.max(0, Math.floor(since))) });
  const res = await agentFetch(`${SERVER_HTTP}/session/cost?${params}`, { signal });
  if (!res.ok) {
    const value: unknown = await res.json().catch(() => null);
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `session cost ${res.status}`);
  }
  return res.json();
}


export interface Doctor {
  role: "source" | "client";
  host: string | null;
  port: number;
  node: string;
  tmux: string | null;
  nodePty: boolean;
  stateDir: string;
  stateWritable: boolean;
  sshReachable?: boolean;
  /** Coding agent CLIs found on the device; absent from older device agents. */
  agents?: { id: SessionAgentId; path: string | null }[];
}
// Environment diagnostics for the setup wizard. Throws if the agent is unreachable.
export async function fetchDoctor(): Promise<Doctor> {
  const res = await agentFetch(`${SERVER_HTTP}/doctor`);
  if (!res.ok) throw new Error(`doctor ${res.status}`);
  return res.json();
}

export interface SshHost {
  host: string; // Host alias from ~/.ssh/config
  hostname?: string;
  user?: string;
  port?: number;
  identity?: string;
}
export interface SshHosts {
  dir: string; // the ~/.ssh directory (for rooting a file picker)
  hosts: SshHost[];
  identities: string[]; // private-key files found in ~/.ssh
}
// Auto-discovered SSH targets + identity files, to prefill the Add-a-device form.
export async function fetchSshHosts(): Promise<SshHosts> {
  const res = await agentFetch(`${SERVER_HTTP}/ssh/hosts`);
  if (!res.ok) throw new Error(`ssh hosts ${res.status}`);
  return res.json();
}

// Where a device's SSH target goes now (server/lib/device-address.js).
export interface DeviceAddress {
  target: string;
  /** The address ssh connects to: an IP or a host name. */
  address: string;
  port: number;
  /** PzzaCode points this target at a new address in ~/.ssh/pzzacode/config. */
  managed: boolean;
  /** A private IPv4 address a router may hand to another machine. */
  lanIp: boolean;
  /** known_hosts holds a key for it, so it can be found again by that key. */
  pinned: boolean;
  /** <hostname>.local when it reaches the same machine; follows it across DHCP changes. */
  stableName: string | null;
}
export type DeviceLocation =
  | { found: true; address: string; ip: string | null; stableName: string | null }
  | { found: false; scanned: number };

async function deviceAddressJson<T>(res: Response): Promise<T> {
  const value: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `device address ${res.status}`);
  }
  return value as T;
}
const postDeviceAddress = (path: "locate" | "apply", body: { host: string; address?: string }) =>
  agentFetch(`${SERVER_HTTP}/device/address/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export async function fetchDeviceAddress(host: string, signal?: AbortSignal): Promise<DeviceAddress> {
  return deviceAddressJson(await agentFetch(`${SERVER_HTTP}/device/address?${new URLSearchParams({ host })}`, { signal }));
}
/** Finds the device on the local network by its pinned host key. Takes several seconds. */
export async function locateDevice(host: string): Promise<DeviceLocation> {
  return deviceAddressJson(await postDeviceAddress("locate", { host }));
}
/** Points the device's SSH target at `address`; the server checks the host key there first. */
export async function applyDeviceAddress(host: string, address: string): Promise<{ target: string; address: string }> {
  return deviceAddressJson(await postDeviceAddress("apply", { host, address }));
}

export interface InstallOpts {
  target: string; // [user@]host or ssh-config alias
  port?: number;
  identity?: string;
  serverHost?: string; // set for a client-role device (forwards to this source)
  agentPort?: number;
  /** Update an installed agent, keeping its own port and role (no serverHost or agentPort then). */
  update?: boolean;
}
/** Which PzzaCode a device runs; `behind` when it is older than this app (server/lib/device-version.js). */
export interface DeviceVersion { installed: boolean; version: string | null; current: string | null; behind: boolean }
export async function fetchDeviceVersion(host: string): Promise<DeviceVersion> {
  const response = await agentFetch(`${SERVER_HTTP}/agent/version?${new URLSearchParams({ host })}`);
  if (!response.ok) throw new Error("Could not read the PzzaCode version of that device.");
  return response.json();
}
// Install the agent on a remote device over SSH; progress streams back as text.
export async function installAgent(
  opts: InstallOpts,
  onLog: (text: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await agentFetch(`${SERVER_HTTP}/agent/install`, {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opts),
  });
  if (!res.body) {
    onLog(await res.text());
    return;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onLog(dec.decode(value, { stream: true }));
  }
}

export interface ForwardState {
  enabled: boolean;
  active: number[];
}
export async function fetchForwardState(): Promise<ForwardState> {
  const res = await agentFetch(`${SERVER_HTTP}/forward/status`);
  if (!res.ok) throw new Error(`forward status ${res.status}`);
  return res.json();
}
export async function setForwardEnabled(enabled: boolean): Promise<void> {
  const response = await agentFetch(`${SERVER_HTTP}/forward/toggle`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!response.ok) throw new Error("Could not change port forwarding.");
}

// --- Project sync ------------------------------------------------------------
// A project is a git repo under the projects root (same ~-relative folder on
// every device). The agent scans/syncs every device itself (local + ssh).

export interface ProjectDeviceRef {
  id: string;
  name: string;
  host: string; // "" = this Mac (the agent's own machine), else [user@]host
}

export interface EnvFile {
  name: string;
  hash: string; // sha256, compared across devices
  mtime: number; // unix seconds; the newest copy wins when syncing
}

export interface ProjectRepo {
  projectId: string;
  originalProjectId?: string;
  canonicalOrigin?: string;
  rel: string; // path below the root, e.g. "Personal/pzza-code"
  origin: string | null;
  defaultBranch: string | null; // remote development when present, otherwise remote main
  branch: string | null; // checked-out branch (or "HEAD" when detached)
  head: string | null; // short sha
  modified: number; // staged + unstaged changes
  untracked: number;
  ahead: number | null; // vs upstream; null when there is no upstream
  behind: number | null;
  stashes: number;
  lastCommitTs: number; // unix seconds, 0 if unknown
  envs: EnvFile[];
}

// What a device has for reaching private origins, probed with every scan
// (server/lib/projects.js ACCESS_FUNC). Absent when the device did not answer.
export interface DeviceGitAccess {
  git: boolean;
  gh: "missing" | "signed-out" | "ready"; // the GitHub CLI and its github.com sign-in
  packageManager: "apt" | "dnf" | "brew" | "none";
  passwordlessSudo: boolean; // only probed when git or gh is missing
  credentialHelper: boolean; // git has a credential helper for https://github.com
}

export interface ProjectScanDevice extends ProjectDeviceRef {
  error: string | null;
  root: string | null; // where the projects root resolved on this device (case-insensitive match)
  rootMissing?: boolean; // reachable, but the projects root does not exist there yet
  access?: DeviceGitAccess;
  repos: ProjectRepo[];
}

export interface ProjectScan {
  root: string;
  devices: ProjectScanDevice[];
}

export type ProjectSyncStatus = "cloned" | "updated" | "stashed" | "current" | "dirty" | "skipped" | "failed";

// What a sync is allowed to do. Per-repo overrides are keyed by projectId.
export interface RepoSyncOptions {
  enabled: boolean; // false = leave this project alone everywhere
  env: boolean; // false = never copy its env files
  copyTo?: string[]; // device ids this project was chosen for; cloned there when missing
}
// Whether a device receives every missing project ("all") or only the ones
// chosen for it ("chosen").
export type DeviceClonePolicy = "all" | "chosen";
export interface SyncOptions {
  cloneMissing: boolean;
  switchToDefault: boolean; // false = keep the branch; only fast-forward a clean development or main
  stashDirty: boolean; // false = dirty repos are reported and skipped
  syncEnvs: boolean;
  envExclude: string[]; // env file name patterns, * wildcard
  repos: Record<string, RepoSyncOptions>;
  deviceClone: Record<string, DeviceClonePolicy>; // by device id; missing = "all"
}
export const DEFAULT_SYNC_OPTIONS: SyncOptions = {
  cloneMissing: true,
  switchToDefault: true,
  stashDirty: true,
  syncEnvs: true,
  envExclude: [],
  repos: {},
  deviceClone: {},
};
// Limits one sync to these projects on these devices.
export interface SyncScope {
  projectIds: string[];
  deviceIds: string[];
}

export interface ProjectSyncResult {
  projectId: string;
  rel: string;
  status: ProjectSyncStatus;
  detail: string;
  // Set on a failure because the device has no credentials for the origin's
  // host: sign-in for https, ssh-key for ssh.
  cause?: "sign-in" | "ssh-key";
}

// An env file copied onto this device from the device holding the newest copy.
export interface EnvSyncResult {
  projectId: string;
  rel: string;
  name: string;
  from: string; // source device name
  status: "copied" | "failed";
  detail: string;
}

export interface ProjectSyncDevice extends ProjectDeviceRef {
  error: string | null;
  results: ProjectSyncResult[];
  envs: EnvSyncResult[];
}

export interface ProjectSync {
  cancelled?: boolean;
  root: string;
  devices: ProjectSyncDevice[];
}

async function projectsPost<T>(
  path: string,
  root: string,
  devices: ProjectDeviceRef[],
  options?: SyncOptions,
  operationId?: string,
  scope?: SyncScope,
): Promise<T> {
  const res = await agentFetch(`${SERVER_HTTP}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root, devices, options, operationId, scope }),
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `${path} ${res.status}`);
  return data;
}

export interface ProjectScanProgress {
  completed: number;
  total: number;
  repos: number;
  finished: Array<{ id: string; error: boolean }>;
}

type ProjectScanEvent =
  | { type: "progress"; progress: ProjectScanProgress }
  | { type: "result"; result: ProjectScan }
  | { type: "error"; error: string };

function scanEvent(line: string): ProjectScanEvent {
  try { return JSON.parse(line) as ProjectScanEvent; }
  catch (error) { throw agentFailure(error); }
}

export async function scanProjects(
  root: string,
  devices: ProjectDeviceRef[],
  onProgress: (progress: ProjectScanProgress) => void,
  signal?: AbortSignal,
): Promise<ProjectScan> {
  const res = await agentFetch(`${SERVER_HTTP}/projects/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: JSON.stringify({ root, devices }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Project scan failed (${res.status})`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read().catch((error: unknown) => { throw agentFailure(error, signal); });
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (done && buffer.trim()) lines.push(buffer);
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = scanEvent(line);
        if (event.type === "error") throw new Error(event.error);
        if (event.type === "result") return event.result;
        if (event.type === "progress") onProgress(event.progress);
      }
      if (done) throw new Error("Project scan ended before its results arrived.");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Long-running: clones, stashes, pulls and copies env files on every device,
// then returns the full report.
export const syncProjects = (root: string, devices: ProjectDeviceRef[], options: SyncOptions, operationId: string, scope?: SyncScope): Promise<ProjectSync> =>
  projectsPost<ProjectSync>("/projects/sync", root, devices, options, operationId, scope);
// Make the projects root on one device that does not have it yet.
export async function createProjectsRoot(root: string, device: ProjectDeviceRef): Promise<{ id: string; root: string | null }> {
  const response = await agentFetch(`${SERVER_HTTP}/projects/root`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ root, device }),
  });
  const data = (await response.json()) as { id: string; root: string | null; error?: string };
  if (!response.ok) throw new Error(data.error || "Could not create the projects folder");
  return data;
}
export async function cancelProjectSync(operationId: string): Promise<void> {
  const response = await agentFetch(`${SERVER_HTTP}/projects/sync/cancel`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId }),
  });
  if (!response.ok) throw new Error("Could not cancel sync");
}

export interface DeviceInfo {
  health: "reachable" | "unreachable";
  connection: "local" | "ssh";
  /** Elapsed system-probe round trip, including SSH and collection; not ICMP ping. */
  connectionMs: number;
  checkedAt: number;
  error: string | null;
  info: {
    os: DeviceOs;
    osName: string;
    osVersion: string | null;
    kernelVersion: string;
    arch: string;
    hostname: string;
    addresses: Array<{ interface: string; address: string; family: "IPv4" | "IPv6" }>;
    uptimeSeconds: number;
    cpu: { model: string | null; logicalCores: number; loadAverage: [number, number, number] | null };
    memory: { totalBytes: number; freeBytes: number; availableBytes: number | null };
  } | null;
}

export async function fetchDeviceInfo(host: string, signal?: AbortSignal, fresh = false): Promise<DeviceInfo> {
  const response = await agentFetch(`${SERVER_HTTP}/device/info?host=${encodeURIComponent(host)}${fresh ? "&fresh=1" : ""}`, { signal });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `device info ${response.status}`);
  return response.json();
}

export async function fetchDeviceOs(host: string): Promise<DeviceOs> {
  const response = await agentFetch(`${SERVER_HTTP}/device/os?host=${encodeURIComponent(host)}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Device OS detection failed");
  const value: unknown = await response.json();
  if (typeof value === "object" && value !== null && "os" in value) {
    const os = value.os;
    if (os === "macos" || os === "linux" || os === "windows" || os === "freebsd") return os;
  }
  return "unknown";
}

export interface McpRepairResult {
  framework: string;
  server: string;
  file: string;
  scope?: string;
  status: "healthy" | "repaired" | "repairable" | "unresolved" | "remote" | "disabled";
  message: string;
  backup?: string;
}
export async function repairMcp(host = "", fresh = false): Promise<{ results: McpRepairResult[] }> {
  const response = await agentFetch(`${SERVER_HTTP}/mcp/repair`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host, fresh }), signal: AbortSignal.timeout(50000),
  });
  if (!response.ok) {
    const value: unknown = await response.json().catch(() => null);
    throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Integration check failed");
  }
  return response.json();
}

// Git review: changed files, one file's before/after contents, the branch's
// web page and pull request, and the repository's worktrees.
export type GitChangeStatus = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
export interface GitChangedFile {
  path: string;
  status: GitChangeStatus;
  from?: string;
}
export interface GitChanges {
  files: GitChangedFile[];
  truncated: boolean;
  root: string;
}
export interface GitFileDiff {
  before: string | null;
  after: string | null;
  binary: boolean;
  truncated: boolean;
}
export type GitPullRequestState = "OPEN" | "MERGED" | "CLOSED";
export type GitChecksState = "passing" | "failing" | "pending" | "none";
/** "ready": nothing holds the merge back; null while that is unknown or something else does. */
export type GitMergeVerdict = "ready" | "conflicts" | null;
export interface GitPullRequest {
  number: number;
  url: string;
  state: GitPullRequestState;
  draft: boolean;
  checks: GitChecksState;
  merge: GitMergeVerdict;
}
export interface GitRemoteInfo {
  web: string | null;
  pr: GitPullRequest | null;
  ghAvailable: boolean;
}
// How a branch's work reached the base: plain ancestry, a squash merge (merging
// it changes nothing) or a rebase merge (every commit matched by patch-id).
export type GitMergeKind = "ancestor" | "squash" | "patch";
export interface GitWorktree {
  path: string;
  branch: string | null;
  head: string;
  merged: boolean;
  mergedBy: GitMergeKind | null;
  dirty: boolean;
  current: boolean;
  locked: boolean;
  main: boolean;
}
export interface GitWorktrees {
  worktrees: GitWorktree[];
  base: string | null;
}
export interface GitWorktreeRemoval {
  removed: true;
  branchDeleted: boolean;
}

const GIT_CHANGE_STATUSES: readonly string[] = ["modified", "added", "deleted", "renamed", "untracked", "conflicted"];
const GIT_PR_STATES: readonly string[] = ["OPEN", "MERGED", "CLOSED"];
const GIT_MERGE_KINDS: readonly GitMergeKind[] = ["ancestor", "squash", "patch"];
const isGitMergeKind = (value: unknown): value is GitMergeKind => GIT_MERGE_KINDS.some((kind) => kind === value);
const GIT_CHECK_STATES: readonly string[] = ["passing", "failing", "pending", "none"];

function isGitRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

/** A failed Git request, with the rest of the error body (for example the checkpoint a failed restore saved). */
export class GitRequestError extends Error {
  constructor(message: string, readonly details: Record<string, unknown>) { super(message); }
}

export async function postGitReview(endpoint: string, body: Record<string, unknown>, fallback: string, signal?: AbortSignal): Promise<unknown> {
  const response = await agentFetch(`${SERVER_HTTP}/git/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new GitRequestError(isGitRecord(value) && typeof value.error === "string" ? value.error : fallback, isGitRecord(value) ? value : {});
  return value;
}

function parseGitChangedFile(value: unknown): GitChangedFile | null {
  if (!isGitRecord(value) || typeof value.path !== "string" || typeof value.status !== "string" || !GIT_CHANGE_STATUSES.includes(value.status)) return null;
  const file: GitChangedFile = { path: value.path, status: value.status as GitChangeStatus };
  if (typeof value.from === "string") file.from = value.from;
  return file;
}

export async function fetchGitChanges(host: string, path: string, signal?: AbortSignal): Promise<GitChanges> {
  const value = await postGitReview("changes", { host, path }, "Git changes unavailable", signal);
  if (!isGitRecord(value) || !Array.isArray(value.files) || typeof value.truncated !== "boolean" || typeof value.root !== "string") throw new Error("Git changes unavailable");
  const files = value.files.map(parseGitChangedFile).filter((file): file is GitChangedFile => file !== null);
  if (files.length !== value.files.length) throw new Error("Git changes unavailable");
  return { files, truncated: value.truncated, root: value.root };
}

export async function fetchGitDiff(host: string, path: string, file: string, from?: string, signal?: AbortSignal): Promise<GitFileDiff> {
  const body: Record<string, unknown> = { host, path, file };
  if (from !== undefined) body.from = from;
  const value = await postGitReview("diff", body, "File changes unavailable", signal);
  if (!isGitRecord(value) || !isStringOrNull(value.before) || !isStringOrNull(value.after) || typeof value.binary !== "boolean" || typeof value.truncated !== "boolean") {
    throw new Error("File changes unavailable");
  }
  return { before: value.before, after: value.after, binary: value.binary, truncated: value.truncated };
}

function parseGitPullRequest(value: unknown): GitPullRequest | null {
  if (!isGitRecord(value) || typeof value.number !== "number" || typeof value.url !== "string" || typeof value.draft !== "boolean"
    || typeof value.state !== "string" || !GIT_PR_STATES.includes(value.state) || typeof value.checks !== "string" || !GIT_CHECK_STATES.includes(value.checks)) return null;
  return { number: value.number, url: value.url, state: value.state as GitPullRequestState, draft: value.draft, checks: value.checks as GitChecksState, merge: value.merge === "ready" || value.merge === "conflicts" ? value.merge : null };
}

export async function fetchGitRemote(host: string, path: string, signal?: AbortSignal): Promise<GitRemoteInfo> {
  const value = await postGitReview("remote", { host, path }, "Git remote unavailable", signal);
  if (!isGitRecord(value) || !isStringOrNull(value.web) || typeof value.ghAvailable !== "boolean") throw new Error("Git remote unavailable");
  const pr = value.pr === null ? null : parseGitPullRequest(value.pr);
  if (value.pr !== null && pr === null) throw new Error("Git remote unavailable");
  return { web: value.web, pr, ghAvailable: value.ghAvailable };
}

function parseGitWorktree(value: unknown): GitWorktree | null {
  if (!isGitRecord(value) || typeof value.path !== "string" || !isStringOrNull(value.branch) || typeof value.head !== "string"
    || typeof value.merged !== "boolean" || typeof value.dirty !== "boolean" || typeof value.current !== "boolean"
    || typeof value.locked !== "boolean" || typeof value.main !== "boolean") return null;
  const mergedBy = value.mergedBy === null ? null : isGitMergeKind(value.mergedBy) ? value.mergedBy : undefined;
  if (mergedBy === undefined || (mergedBy !== null) !== value.merged) return null;
  return {
    path: value.path, branch: value.branch, head: value.head, merged: value.merged, mergedBy,
    dirty: value.dirty, current: value.current, locked: value.locked, main: value.main,
  };
}

/** The folders to read worktrees from: `path` when it is in a repository, else one per repository directly inside it. */
export async function fetchGitRepositories(host: string, path: string, signal?: AbortSignal): Promise<string[]> {
  const value = await postGitReview("repositories", { host, path }, "Repositories unavailable", signal);
  if (!isGitRecord(value) || !Array.isArray(value.folders) || !value.folders.every((folder): folder is string => typeof folder === "string" && folder.startsWith("/"))) {
    throw new Error("Repositories unavailable");
  }
  return value.folders;
}

export async function fetchGitWorktrees(host: string, path: string, signal?: AbortSignal): Promise<GitWorktrees> {
  const value = await postGitReview("worktrees", { host, path }, "Worktrees unavailable", signal);
  if (!isGitRecord(value) || !Array.isArray(value.worktrees) || !isStringOrNull(value.base)) throw new Error("Worktrees unavailable");
  const worktrees = value.worktrees.map(parseGitWorktree).filter((worktree): worktree is GitWorktree => worktree !== null);
  if (worktrees.length !== value.worktrees.length) throw new Error("Worktrees unavailable");
  return { worktrees, base: value.base };
}

export async function removeGitWorktree(host: string, path: string, worktree: string, deleteBranch: boolean): Promise<GitWorktreeRemoval> {
  const value = await postGitReview("worktrees/remove", { host, path, worktree, deleteBranch }, "Could not remove the worktree", AbortSignal.timeout(60000));
  if (!isGitRecord(value) || value.removed !== true || typeof value.branchDeleted !== "boolean") throw new Error("Could not remove the worktree");
  return { removed: true, branchDeleted: value.branchDeleted };
}

// A repository's worktree setup (.pzzacode/worktree.json in its main
// checkout): the copy patterns, the commands typed before the agent, and
// whether those commands are approved on this device.
export interface WorktreeSetup {
  main: string;
  file: string;
  exists: boolean;
  error: string | null;
  copy: string[];
  defaultCopy: boolean;
  run: string[];
  approved: boolean;
}

function parseWorktreeSetup(value: unknown, fallback: string): WorktreeSetup {
  if (!isGitRecord(value) || typeof value.main !== "string" || typeof value.file !== "string" || typeof value.exists !== "boolean"
    || !isStringOrNull(value.error) || !isStringList(value.copy) || typeof value.defaultCopy !== "boolean" || !isStringList(value.run)
    || typeof value.approved !== "boolean") throw new Error(fallback);
  return { main: value.main, file: value.file, exists: value.exists, error: value.error, copy: value.copy, defaultCopy: value.defaultCopy, run: value.run, approved: value.approved };
}

export async function fetchWorktreeSetup(host: string, path: string, signal?: AbortSignal): Promise<WorktreeSetup> {
  return parseWorktreeSetup(await postGitReview("worktree-setup", { host, path }, "Worktree setup unavailable", signal), "Worktree setup unavailable");
}

/** Saves the setup file; `copy: null` keeps the default .env* copy. Saving approves the commands. */
export async function saveWorktreeSetup(host: string, path: string, copy: string[] | null, run: string[]): Promise<WorktreeSetup> {
  const value = await postGitReview("worktree-setup/save", { host, path, copy, run }, "Could not save the worktree setup", AbortSignal.timeout(30000));
  return parseWorktreeSetup(value, "Could not save the worktree setup");
}

/** Approves exactly these commands; refused when the file changed since they were shown. */
export async function approveWorktreeSetup(host: string, path: string, run: string[]): Promise<WorktreeSetup> {
  const value = await postGitReview("worktree-setup/approve", { host, path, run }, "Could not approve the setup commands", AbortSignal.timeout(30000));
  return parseWorktreeSetup(value, "Could not approve the setup commands");
}

// Whether a folder is a linked worktree (not the main checkout), its branch,
// the repository's base branch and its main checkout.
export interface WorktreeInfo {
  linked: boolean;
  branch: string | null;
  base: string | null;
  main: string | null;
}

export async function fetchWorktreeInfo(host: string, path: string, signal?: AbortSignal): Promise<WorktreeInfo> {
  const value = await postGitReview("worktree/info", { host, path }, "Worktree unavailable", signal);
  if (!isGitRecord(value) || typeof value.linked !== "boolean" || !isStringOrNull(value.branch) || !isStringOrNull(value.base) || !isStringOrNull(value.main)) {
    throw new Error("Worktree unavailable");
  }
  return { linked: value.linked, branch: value.branch, base: value.base, main: value.main };
}

// The result of pushing a worktree branch and asking gh for its pull request:
// `url` is the pull request (new or existing); without one, `compareUrl` is
// the host's page to open it by hand and `message` says why.
export interface WorktreePullRequest {
  branch: string;
  base: string | null;
  url: string | null;
  created: boolean;
  compareUrl: string | null;
  message: string | null;
}

export async function openWorktreePullRequest(host: string, path: string): Promise<WorktreePullRequest> {
  const value = await postGitReview("worktree/pr", { host, path }, "Could not open a pull request", AbortSignal.timeout(150000));
  if (!isGitRecord(value) || value.pushed !== true || typeof value.branch !== "string" || !isStringOrNull(value.base) || !isStringOrNull(value.url)
    || typeof value.created !== "boolean" || !isStringOrNull(value.compareUrl) || !isStringOrNull(value.message)) throw new Error("Could not open a pull request");
  const web = (url: string | null) => (url && /^https:\/\/[^\s]+$/.test(url) ? url : null);
  return { branch: value.branch, base: value.base, url: web(value.url), created: value.created, compareUrl: web(value.compareUrl), message: value.message };
}

export async function mergeWorktreeBranch(host: string, path: string, branch: string, base: string): Promise<{ commit: string | null; main: string }> {
  const value = await postGitReview("worktree/merge", { host, path, branch, base }, "Could not merge the worktree", AbortSignal.timeout(150000));
  if (!isGitRecord(value) || value.merged !== true || !isStringOrNull(value.commit) || typeof value.main !== "string") throw new Error("Could not merge the worktree");
  return { commit: value.commit, main: value.main };
}

// Failed CI logs of a folder's branch, saved by the server to a file in the
// repository's git dir; `checks` names the failed jobs.
export interface GitCiFailures { branch: string; sha: string; path: string; checks: string[] }
export async function fetchGitCiFailures(host: string, path: string): Promise<GitCiFailures> {
  // Up to four runs' logs are read one after another on another device.
  const value = await postGitReview("ci-failures", { host, path }, "Could not fetch the failing CI logs", AbortSignal.timeout(180000));
  if (!isGitRecord(value) || typeof value.branch !== "string" || typeof value.sha !== "string" || typeof value.path !== "string"
    || !value.path.startsWith("/") || !Array.isArray(value.checks) || !value.checks.every((name) => typeof name === "string")) {
    throw new Error("Could not fetch the failing CI logs");
  }
  return { branch: value.branch, sha: value.sha, path: value.path, checks: value.checks.filter((name): name is string => typeof name === "string") };
}

// Past coding-agent conversations on a device (GET /agent-sessions), newest
// first after the device's own filtering and paging. Another device's list is
// read through this agent (`host`). A failed request throws with the HTTP
// status as the error's cause (404: a device agent too old to list them).
export async function fetchAgentSessions(host: string, query: AgentSessionsQuery, signal?: AbortSignal): Promise<AgentSessionsResponse> {
  const params = new URLSearchParams();
  if (query.agent) params.set("agent", query.agent);
  if (query.cwd) params.set("cwd", query.cwd);
  if (query.cwd && query.under) params.set("under", "1");
  if (query.since !== undefined) params.set("since", String(Math.max(0, Math.floor(query.since))));
  if (query.q) params.set("q", query.q);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset) params.set("offset", String(query.offset));
  if (query.fresh) params.set("fresh", "1");
  if (host) params.set("host", host);
  // The caller's signal or a timeout, whichever comes first (a cold scan of another device can take a while).
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(abort, host ? 20000 : 12000);
  let response: Response;
  let value: unknown;
  try {
    response = await agentFetch(`${SERVER_HTTP}/agent-sessions?${params}`, { signal: controller.signal });
    value = await response.json().catch(() => null);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  if (!response.ok) {
    const message = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `Agent sessions are unavailable (${response.status}).`;
    throw new Error(message, { cause: response.status });
  }
  if (!value || typeof value !== "object" || !("sessions" in value) || !Array.isArray(value.sessions)) throw new Error("Invalid agent sessions response.");
  const text = (item: unknown, max: number) => (typeof item === "string" ? item.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, max) : "");
  const count = (item: unknown) => (typeof item === "number" && Number.isFinite(item) && item >= 0 ? item : undefined);
  const sessions: AgentSessionRow[] = [];
  for (const entry of value.sessions as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const agent = sessionAgent(row.agent);
    const id = text(row.id, 256);
    const resume = row.resume === "id" || row.resume === "last" ? row.resume : "none";
    const lastAt = count(row.lastAt);
    if (!agent || !id || lastAt === undefined) continue;
    const cwd = text(row.cwd, 4096);
    const resumeIn = text(row.resumeIn, 4096);
    sessions.push({
      agent: agent.id, id, cwd: cwd.startsWith("/") ? cwd : "", title: text(row.title, 200).trim(),
      ...(resumeIn.startsWith("/") && cwd.startsWith("/") && resume === "id" && agent.resume.byId?.anyFolder ? { resumeIn } : {}),
      startedAt: count(row.startedAt) ?? lastAt, lastAt, resume,
      ...(text(row.branch, 256) ? { branch: text(row.branch, 256) } : {}),
      ...(count(row.messages) !== undefined ? { messages: count(row.messages) } : {}),
      ...(count(row.bytes) !== undefined ? { bytes: count(row.bytes) } : {}),
      ...(text(row.account, 160) ? { account: text(row.account, 160) } : {}),
    });
  }
  const agents: Record<string, number> = {};
  if ("agents" in value && value.agents && typeof value.agents === "object" && !Array.isArray(value.agents)) {
    for (const [id, total] of Object.entries(value.agents)) {
      const known = sessionAgent(id);
      const amount = count(total);
      if (known && amount) agents[known.id] = amount;
    }
  }
  const total = "total" in value ? count(value.total) : undefined;
  return { sessions, total: total ?? sessions.length, agents, partial: "partial" in value && value.partial === true };
}

// Devices hub: live stats, processes and Docker on one device. `host` is ""
// for this device, otherwise the device's user@host.
async function hubError(response: Response, fallback: string): Promise<Error> {
  const value: unknown = await response.json().catch(() => null);
  return new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : fallback);
}
const hubQuery = (host: string, extra = "") => `?host=${encodeURIComponent(host)}${extra}`;
async function hubPost<T>(path: string, body: Record<string, unknown>, fallback: string): Promise<T> {
  const response = await agentFetch(`${SERVER_HTTP}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw await hubError(response, fallback);
  return response.json() as Promise<T>;
}

export async function fetchDeviceStats(host: string, signal?: AbortSignal): Promise<DeviceStats> {
  const response = await agentFetch(`${SERVER_HTTP}/device/stats${hubQuery(host)}`, { signal });
  if (!response.ok) throw await hubError(response, "Live stats are unavailable from this device.");
  return response.json() as Promise<DeviceStats>;
}

export async function fetchDeviceProcesses(host: string, limit = 200, signal?: AbortSignal): Promise<DeviceProcessList> {
  const response = await agentFetch(`${SERVER_HTTP}/device/processes${hubQuery(host, `&limit=${limit}`)}`, { signal });
  if (!response.ok) throw await hubError(response, "Processes are unavailable from this device.");
  return response.json() as Promise<DeviceProcessList>;
}

/** Signals one process; `name` must still match the running process, so a reused PID is never hit. */
export const signalDeviceProcess = (host: string, pid: number, name: string, signal: ProcessSignal) =>
  hubPost<{ pid: number; signal: ProcessSignal }>("/device/process/signal", { host, pid, name, signal }, "Could not signal the process.");

export async function fetchDockerOverview(host: string, signal?: AbortSignal): Promise<DockerOverview> {
  const response = await agentFetch(`${SERVER_HTTP}/device/docker${hubQuery(host)}`, { signal });
  if (!response.ok) throw await hubError(response, "Docker is unavailable on this device.");
  return response.json() as Promise<DockerOverview>;
}

export const dockerContainerAction = (host: string, id: string, action: DockerContainerAction) =>
  hubPost<{ id: string; action: DockerContainerAction }>("/device/docker/container", { host, id, action }, `Could not ${action} the container.`);

/** The last `lines` log lines of a container, with secrets redacted. */
export async function fetchDockerLogs(host: string, id: string, lines = 300, signal?: AbortSignal): Promise<string[]> {
  const response = await agentFetch(`${SERVER_HTTP}/device/docker/logs${hubQuery(host, `&id=${encodeURIComponent(id)}&lines=${lines}`)}`, { signal });
  if (!response.ok) throw await hubError(response, "Container logs are unavailable.");
  const value: unknown = await response.json();
  return value && typeof value === "object" && "lines" in value && Array.isArray(value.lines) ? value.lines.filter((line): line is string => typeof line === "string") : [];
}

export interface DeviceReconnect {
  host: string;
  /** False when no shared connection was open (the next one signs in fresh anyway). */
  closed: boolean;
  detail: string;
}
/**
 * Retires the shared SSH connection to another device (`ssh -O stop`) so the
 * next command signs in again, e.g. to pick up a new docker group membership.
 * Open terminal tiles keep their connection; port forwards on it end once its
 * last session closes, so after `closed: true` release and reconcile that
 * device's forwards to re-create them on the new connection.
 */
export const reconnectDevice = (host: string) => hubPost<DeviceReconnect>("/device/reconnect", { host }, "Could not reconnect to this device.");

// How full a conversation's context window is: the prompt tokens of its
// latest request. `window` is null when the model's window is not known.
export interface SessionContext {
  tokens: number;
  window: number | null;
  /**
   * Where the window comes from: the agent's own record, Claude Code's
   * default auto-compact window (400K) of a 1M model, the model's documented
   * window, the 1M window of a [1m] variant the context already passed 200K of,
   * or assumed for a Claude release this build does not list yet.
   */
  windowBasis: "agent-recorded" | "auto-compact" | "documented" | "long-context" | "assumed" | null;
  at: number;
}

// One coding agent in a tmux session pane, with its conversation's usage.
export interface SessionAgentUsage {
  pane: string;
  window: number;
  /** The pane keys reach in its window; only it can be compacted. */
  active: boolean;
  agent: SessionAgentId;
  state: "busy" | "idle" | "unknown";
  inMode: boolean;
  /** `{ tracked: false }` for agents whose usage the app cannot read. */
  usage: SessionCost | { tracked: false } | null;
  /** The account it runs under, from its config folder; absent when unknown. */
  account?: { label: string; email?: string };
  /** A compact asked for while it worked, sent by the device once it is idle. */
  compactQueued?: true;
  /** Same conversation as an earlier pane: counted once in the totals. */
  shared?: true;
}
export interface SessionAgentsTotals {
  agents: number;
  priced: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  /** Null when some priced agent's cost is incomplete; pricedCost is then a lower bound. */
  cost: number | null;
  pricedCost: number;
}
export interface SessionAgentsCost {
  session: string;
  window?: number;
  at: number;
  /** The device's routes (SESSION_AGENTS_PROTOCOL); absent on agents older than 2. */
  protocol?: number;
  agents: SessionAgentUsage[];
  totals: SessionAgentsTotals;
}

async function sessionAgentsError(res: Response, fallback: string): Promise<Error> {
  const value: unknown = await res.json().catch(() => null);
  // The status rides along as the cause: 404 means the device's agent is too old for the route.
  return new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : fallback, { cause: res.status });
}

// Every coding agent of one tmux session on this device (or, with a host, on
// that device), with the usage of
// each one's conversation and the session's totals.
export async function fetchSessionAgentsCost(session: string, window: number | undefined, signal?: AbortSignal, fresh = false, host = ""): Promise<SessionAgentsCost> {
  const params = new URLSearchParams({ ...(host ? { host } : {}), session, ...(window === undefined ? {} : { window: String(window) }), ...(fresh ? { fresh: "1" } : {}) });
  const res = await agentFetch(`${SERVER_HTTP}/session/agents/cost?${params}`, { signal });
  if (!res.ok) throw await sessionAgentsError(res, `session agents ${res.status}`);
  return res.json();
}

/** What the agents of some sessions did since each one's `after`; null for one without a readable record. */
export async function fetchSessionSteps(host: string, of: readonly { session: string; window?: number; after?: string }[]): Promise<({ cursor: string; steps: string[] } | null)[]> {
  const res = await agentFetch(`${SERVER_HTTP}/session/steps`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...(host ? { host } : {}), of }), signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`session steps ${res.status}`);
  const { steps } = await res.json() as { steps: ({ cursor: string; steps: string[] } | null)[] };
  return steps;
}

// Types an agent's own compact command into its pane; the device refuses
// unless that agent is still there, in the active pane, and idle. "queue":
// while it works, the device sends it once it is idle ({ queued: true });
// "cancel" drops a queued one. `after` (auto compact, protocol 3): the time of
// the context reading that asked for it; a pane compacted since answers
// { alreadyCompacted: true } and nothing is typed.
export async function compactSessionAgent(session: string, window: number | undefined, pane: string, signal?: AbortSignal, host = "", mode?: "queue" | "cancel", after?: number): Promise<{ queued: boolean; alreadyCompacted: boolean }> {
  const res = await agentFetch(`${SERVER_HTTP}/session/agents/compact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...(host ? { host } : {}), session, window, pane, ...(mode ? { [mode]: true } : {}), ...(after === undefined ? {} : { after }) }),
    signal,
  });
  if (!res.ok) throw await sessionAgentsError(res, "Could not compact this agent.");
  const value: unknown = await res.json().catch(() => null);
  const answer = value && typeof value === "object" ? value : {};
  return {
    queued: "queued" in answer && answer.queued === true,
    alreadyCompacted: "alreadyCompacted" in answer && answer.alreadyCompacted === true,
  };
}

/** One call to the device agent's bot routes (server/lib/bots.js): a read without a body, an action with one. */
export const botsRequest = (route: string, body?: Record<string, unknown>, signal?: AbortSignal) => crewRequest(`/bots${route}`, body, signal, "Bots are unavailable right now.");
/** The same for the bots' Telegram link (server/lib/telegram.js). */
export const telegramRequest = (route: string, body?: Record<string, unknown>) => crewRequest(`/telegram${route}`, body, undefined, "Telegram is unavailable right now.");
async function crewRequest(route: string, body: Record<string, unknown> | undefined, signal: AbortSignal = AbortSignal.timeout(30000), unavailable: string): Promise<unknown> {
  const response = await agentFetch(`${SERVER_HTTP}${route}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal } : { signal });
  const value: unknown = await response.json().catch(() => null);
  if (response.ok) return value;
  const reason = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : unavailable;
  throw new Error(reason);
}
