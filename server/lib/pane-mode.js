// tmux pane modes (copy-mode, view-mode, choose-tree...). With `mouse on` in
// a user's tmux.conf a wheel-up or a drag over a pane enters copy-mode, and
// while a mode is active every key goes to the mode instead of the program.
// A tile asks here whether its pane is in a mode and leaves the mode before
// delivering typed input.
import { execFile } from "node:child_process";
import { DEVBOX, IS_CLIENT } from "./config.js";
import { remoteShell } from "./remote-shell.js";
import { SSH_TOKEN, deviceEnv, shQuote } from "./shell.js";
import { tmuxCommand } from "./tmux-client.js";

const SESSION_MAX_LENGTH = 256;
// How far above the visible rows a pane's history is read: enough for a long
// command in an approval prompt that starts above the screen.
export const PANE_HISTORY_ROWS = 300;
const PANE_OUTPUT_BYTES = 2 * 1024 * 1024;
// How far back a search reads, and what that may weigh.
export const SEARCH_HISTORY_ROWS = 10_000;
const HISTORY_OUTPUT_BYTES = 32 * 1024 * 1024;

export class PaneModeRequestError extends Error {}

// The active pane of the session's current window, or of one window. tmux
// never allows ":" or "." in a session name, so neither can widen the target.
export function paneTarget(name, window) {
  if (typeof name !== "string" || !name.trim() || name.length > SESSION_MAX_LENGTH || /[\x00-\x1f\x7f:.]/.test(name)) {
    throw new PaneModeRequestError("Invalid session name");
  }
  if (window !== undefined && (!Number.isSafeInteger(window) || window < 0)) throw new PaneModeRequestError("Invalid window");
  return `=${name}:${window ?? ""}`;
}

// One shell command: either print #{pane_in_mode}, or leave every mode.
// `copy-mode -q` cancels any mode; a tmux too old for -q can still leave copy
// and view mode with the cancel command, which fails only when no mode is on.
export function paneModeCommand(name, window, host, leave) {
  const target = shQuote(paneTarget(name, window));
  const tmux = tmuxCommand(host);
  const probe = `${tmux} display-message -p -t ${target} '#{pane_in_mode}'`;
  if (!leave) return probe;
  return `${tmux} copy-mode -q -t ${target} 2>/dev/null || { [ "$(${probe})" = 0 ] || ${tmux} send-keys -X -t ${target} cancel; }`;
}

// Validates an HTTP body naming a pane into { name, window, host }.
export function paneLinesRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PaneModeRequestError("Invalid request");
  if (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host)))) {
    throw new PaneModeRequestError("Invalid device host");
  }
  const window = body.window === null ? undefined : body.window;
  paneTarget(body.name, window);
  return { name: body.name, window, host: body.host };
}

// Validates an HTTP body into { name, window, host, leave }.
export function paneModeRequest(body) {
  const request = paneLinesRequest(body);
  if (typeof body.leave !== "boolean") throw new PaneModeRequestError("Invalid request");
  return { ...request, leave: body.leave };
}

// The pane's last PANE_HISTORY_ROWS history rows and its visible rows in one
// capture, so the two line up. No -J: rows stay wrapped as on screen.
export function paneLinesCommand(name, window, host) {
  return `${tmuxCommand(host)} capture-pane -p -S -${PANE_HISTORY_ROWS} -t ${shQuote(paneTarget(name, window))}`;
}

// Resolves { lines }: the pane's recent history and visible rows, oldest first.
export function paneLines({ name, window, host }) {
  const targetHost = paneHost(host);
  const command = paneLinesCommand(name, window, targetHost);
  return new Promise((resolve, reject) => {
    runOnPaneHost(targetHost, command, (error, stdout) => {
      if (error) return reject(new Error("Could not read the terminal pane on this device"));
      resolve({ lines: String(stdout).replace(/\n$/, "").split("\n") });
    });
  });
}

// What a search reads, in one go so the parts line up: the history's size and
// the visible rows, then the rows as they are wrapped on screen, then the same
// text with wrapped rows joined. The app works out which rows a line spans.
export function paneHistoryCommand(name, window, host) {
  const target = shQuote(paneTarget(name, window));
  const tmux = host ? tmuxCommand(host) : `${tmuxCommand(host)} -u`;
  const capture = flag => `capture-pane -p ${flag} -S -${SEARCH_HISTORY_ROWS} -t ${target}`;
  return `${tmux} display-message -p -t ${target} ${shQuote("#{history_size}\t#{pane_height}")} \\; ${capture("-N")} \\; ${capture("-J")}`;
}

// Resolves { text }: that output as it is.
export function paneHistory({ name, window, host }) {
  const targetHost = paneHost(host);
  const command = paneHistoryCommand(name, window, targetHost);
  return new Promise((resolve, reject) => {
    runOnPaneHost(targetHost, command, (error, stdout) => {
      if (error) return reject(new Error("Could not read the terminal history on this device"));
      resolve({ text: String(stdout) });
    }, { timeout: 10_000, maxBuffer: HISTORY_OUTPUT_BYTES });
  });
}

// The pane's device: this one, or the dev box a client build reaches.
function paneHost(host) {
  return host === undefined ? (IS_CLIENT ? DEVBOX : "") : host;
}

// Runs one tmux command line on the pane's device, bounded tightly: typed
// input and approval answers wait on it.
function runOnPaneHost(targetHost, command, callback, limits = {}) {
  const executable = targetHost ? "ssh" : "sh";
  const args = targetHost
    ? ["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "-o", "StrictHostKeyChecking=yes", targetHost, remoteShell(command)]
    : ["-c", command];
  execFile(executable, args, { timeout: 5000, maxBuffer: PANE_OUTPUT_BYTES, ...limits, env: deviceEnv(targetHost) }, callback);
}

// Resolves { inMode }: whether the pane is in a mode now. Leaving reports
// false once tmux confirmed it.
export function paneMode({ name, window, host, leave }) {
  const targetHost = paneHost(host);
  const command = paneModeCommand(name, window, targetHost, leave);
  return new Promise((resolve, reject) => {
    runOnPaneHost(targetHost, command, (error, stdout) => {
      if (error) return reject(new Error("Could not reach the terminal pane on this device"));
      if (leave) return resolve({ inMode: false });
      const value = String(stdout).trim();
      if (value !== "0" && value !== "1") return reject(new Error("Could not read the terminal pane mode"));
      resolve({ inMode: value === "1" });
    });
  });
}

// A pane's scroll state for the session scrollbar: its history and visible
// rows, and how many rows copy-mode is scrolled up from the bottom (0 when
// the pane is not in copy-mode). Tabs keep an empty #{pane_mode} a field.
// A full-screen program (alternate screen) scrolls itself, so the bar scrolls it instead.
const SCROLL_FORMAT = "#{history_size}\t#{pane_height}\t#{pane_mode}\t#{scroll_position}\t#{alternate_on}";
// The furthest row a scroll may ask for; tmux clamps it to the history.
export const MAX_SCROLL_ROWS = 10_000_000;

// Validates an HTTP body into { name, window, host, to }; `to` is optional.
export function paneScrollRequest(body) {
  const request = paneLinesRequest(body);
  const to = body.to === null ? undefined : body.to;
  if (to !== undefined && (!Number.isSafeInteger(to) || to < 0 || to > MAX_SCROLL_ROWS)) throw new PaneModeRequestError("Invalid scroll position");
  return { ...request, to };
}

// One shell command, mirroring the app's: read the scroll state, after
// scrolling first when `to` is set. A row above the bottom enters copy-mode
// (keeping its place when it is already on) and jumps there: goto-line N
// leaves the view N rows up, as #{scroll_position} counts them. 0 cancels
// copy-mode on its own, since that fails when the pane is in no mode.
export function paneScrollCommand(name, window, host, to) {
  const target = shQuote(paneTarget(name, window));
  // -u for this device too: without a UTF-8 locale tmux prints the tabs as "_".
  const tmux = host ? tmuxCommand(host) : `${tmuxCommand(host)} -u`;
  const read = `display-message -p -t ${target} ${shQuote(SCROLL_FORMAT)}`;
  if (to === undefined) return `${tmux} ${read}`;
  if (to === 0) return `${tmux} send-keys -X -t ${target} cancel 2>/dev/null; ${tmux} ${read}`;
  return `${tmux} copy-mode -t ${target} \\; send-keys -X -t ${target} goto-line ${Math.min(to, MAX_SCROLL_ROWS)} \\; ${read}`;
}

// scroll_position is empty outside copy-mode, so it is read only there.
export function parseScroll(stdout) {
  const fields = String(stdout).replace(/\n$/, "").split("\t");
  const count = value => /^\d+$/.test(value ?? "") ? Number(value) : NaN;
  const copying = fields[2] === "copy-mode";
  const [history, height, position] = [count(fields[0]), count(fields[1]), copying ? count(fields[3]) : 0];
  if (fields.length !== 5 || [history, height, position].some(Number.isNaN)) throw new Error("Could not read the terminal pane scroll");
  return { history, height, position: Math.min(position, history), alternate: fields[4] === "1" };
}

// Resolves { history, height, position, alternate } for a tile's pane, after scrolling
// it to `to` rows above the bottom when given.
export function paneScroll({ name, window, host, to }) {
  const targetHost = paneHost(host);
  const command = paneScrollCommand(name, window, targetHost, to);
  return new Promise((resolve, reject) => {
    runOnPaneHost(targetHost, command, (error, stdout) => {
      if (error) return reject(new Error("Could not reach the terminal pane on this device"));
      try { resolve(parseScroll(stdout)); } catch (parseError) { reject(parseError); }
    });
  });
}
