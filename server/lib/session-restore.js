// Bringing back the sessions another device lost when it restarted. The app
// keeps a record of each remote device's sessions (windows, folders and the
// coding agent in each, with its conversation when known; see
// src/state/remoteSessions.ts); after the device boots again, the sessions
// missing from its new terminal server are created again here and their
// agents continue where they were.
//
// Two operations, each one ssh call running a fixed /bin/sh script with
// positional arguments:
// - layout: the device's boot id, its terminal server and every window's
//   active pane (folder, program, panes, output size), so the app can tell
//   a reboot and a lost session apart from sessions that ended normally.
// - restore: one session at a time, its windows at their old indexes and in
//   their old folders (the home folder when one is gone), and in each the
//   agent's resume line typed into the shell. A session a reconnecting tile
//   already recreated empty (one window at a shell prompt) is restored into:
//   its pane is restarted in the right folder, so the attached tile stays.
// Every typed line is built here from the agent catalog, never taken from
// the request.
import { execFile } from "node:child_process";
import { remoteGitReviewCommand } from "./git-review.js";
import { DEVBOX, IS_CLIENT } from "./config.js";
import { SSH_TOKEN, deviceEnv } from "./shell.js";
import { RESUME_SESSION, sessionAgent, sessionAgentResumeCommand, sessionAgentResumeIdCommand, validAgentAccount, validAgentSessionId } from "./session-agents.js";
import { normalizeSessionName } from "./session-name.js";
import { TYPED_LINE_MAX, TYPE_FILE_SH } from "./typed-command.js";

export const RESTORE_LIMITS = { sessions: 64, windows: 32, timeoutMs: 20000, buffer: 1024 * 1024, folder: 4096 };

export class SessionRestoreError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const RS = "\u001e";
// Sessions the app makes for itself: window views and Quick Chat.
const internal = (name) => name.startsWith("pzza-v-") || name === "pzza-quick-chat";

// Prints the boot id (on macOS the boot session's: its boot time moves when the
// clock is set, which would look like a restart), the terminal server's
// pid and start time (empty when none runs), then one line per window:
// session, index, panes, the active pane's program, its output lines and
// its folder (last, as it is free text).
export const LAYOUT_SCRIPT = `export LC_ALL=C
boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || sysctl -n kern.bootsessionuuid 2>/dev/null)
printf '\\036boot\\n%s\\n' "$boot"
printf '\\036server\\n%s\\n' "$(tmux -u display-message -p '#{pid} #{start_time}' 2>/dev/null)"
printf '\\036windows\\n'
tmux -u list-windows -a -F '#{session_name}\t#{window_index}\t#{window_panes}\t#{pane_current_command}\t#{history_size}\t#{pane_current_path}' 2>/dev/null | head -c ${RESTORE_LIMITS.buffer / 2}
exit 0`;

// Shells a pane can sit at with nothing running (as the other restores count them).
const SHELL_NAMES = ["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"];
/** Most output lines an empty session a reconnecting tile recreated has (a prompt or two). */
export const PLACEHOLDER_HISTORY = 100;

// $1 session, then for every window three arguments: index, folder and the
// line to type ("" for none). A session of that name that exists is restored
// into only when it is the empty one a reconnecting tile recreates (one
// window, one pane, at a shell with almost no output): its pane is restarted
// in the right folder, so the attached tile stays. The device decides this
// itself, as a tile may recreate the session just before. Exit 22: a session
// of that name is in use; 23: tmux could not create it.
export const RESTORE_SCRIPT = `export LC_ALL=C
t() { tmux -u "$@"; }
${TYPE_FILE_SH}
type_line() {
  if [ "\${#2}" -gt ${TYPED_LINE_MAX} ]; then printf %s "$2" | type_file "$1"
  else t send-keys -t "$1" -l "$2" && t send-keys -t "$1" Enter; fi
}
emit() { printf '\\036%s\\n%s\\n' "$1" "$2"; }
name=$1
shift
first=1
while [ $# -ge 3 ]; do
  idx=$1; dir=$2; line=$3
  shift 3
  case $dir in /*) [ -d "$dir" ] || dir=$HOME ;; *) dir=$HOME ;; esac
  if [ "$first" = 1 ]; then
    first=0
    if t has-session -t "=$name" 2>/dev/null; then
      shape=$(t display-message -p -t "=$name:" '#{session_windows} #{window_panes} #{history_size} #{pane_current_command}' 2>/dev/null) || exit 22
      wins=\${shape%% *}; rest=\${shape#* }; panes=\${rest%% *}; rest=\${rest#* }; hist=\${rest%% *}; prog=\${rest#* }; prog=\${prog#-}
      [ "$wins" = 1 ] && [ "$panes" = 1 ] || exit 22
      case $hist in ''|*[!0-9]*) exit 22 ;; esac
      [ "$hist" -le ${PLACEHOLDER_HISTORY} ] || exit 22
      case $prog in ${SHELL_NAMES.join("|")}) ;; *) exit 22 ;; esac
      cur=$(t display-message -p -t "=$name:" '#{window_index}' 2>/dev/null) || exit 22
      t respawn-pane -k -t "=$name:$cur" -c "$dir" >/dev/null 2>&1 || exit 23
      emit into 1
    else
      cur=$(t new-session -d -P -F '#{window_index}' -s "$name" -c "$dir" -e OPENTUI_NOTIFICATION_PROTOCOL=osc777 2>/dev/null) || exit 23
    fi
    if [ "$cur" != "$idx" ]; then t move-window -s "=$name:$cur" -t "=$name:$idx" >/dev/null 2>&1 || idx=$cur; fi
  else
    if ! t new-window -d -t "=$name:$idx" -c "$dir" >/dev/null 2>&1; then
      idx=$(t new-window -d -P -F '#{window_index}' -t "=$name:" -c "$dir" 2>/dev/null) || continue
    fi
  fi
  t set-option -w -t "=$name:$idx" allow-passthrough on >/dev/null 2>&1
  emit window "$idx"
  if [ -n "$line" ]; then
    if type_line "=$name:$idx" "$line"; then emit resumed "$idx"; fi
  fi
done
exit 0`;

const isLocal = (host) => !host && !IS_CLIENT;

function runScript(host, script, args, exec = execFile) {
  const [cmd, cmdArgs] = isLocal(host) ? ["/bin/sh", ["-c", script, "pzza-restore", ...args]] : remoteGitReviewCommand(host, script, args);
  return new Promise((resolve, reject) => {
    exec(cmd, cmdArgs, { env: deviceEnv(host || (IS_CLIENT ? DEVBOX : "")), timeout: RESTORE_LIMITS.timeoutMs, maxBuffer: RESTORE_LIMITS.buffer, encoding: "buffer" }, (error, stdout) => {
      const code = error ? error.code : 0;
      if (error && (typeof code !== "number" || (code === 255 && !isLocal(host)) || error.killed)) {
        reject(new SessionRestoreError(error.killed ? "The device did not answer in time." : "Could not reach the device.", 503));
        return;
      }
      resolve({ code, stdout: Buffer.from(stdout ?? "").toString("utf8") });
    });
  });
}

function sections(text) {
  const out = new Map();
  for (const record of text.split(RS).slice(1)) {
    const newline = record.indexOf("\n");
    const name = newline < 0 ? record : record.slice(0, newline);
    const body = newline < 0 ? "" : record.slice(newline + 1);
    out.set(name, body.endsWith("\n") ? body.slice(0, -1) : body);
  }
  return out;
}

function deviceHost(value) {
  if (typeof value !== "string" || (value && !SSH_TOKEN.test(value))) throw new SessionRestoreError("Invalid device host.");
  return value;
}

/** Reads the layout lines LAYOUT_SCRIPT prints into sessions with their windows (internal sessions left out). */
export function parseLayout(text) {
  const found = sections(text);
  const sessions = new Map();
  for (const line of (found.get("windows") ?? "").split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 6) continue;
    const [name, index, panes, command, history] = parts;
    const path = parts.slice(5).join("\t");
    const window = Number(index);
    if (!name || internal(name) || !Number.isInteger(window) || window < 0) continue;
    const entry = sessions.get(name) ?? { name, windows: [] };
    entry.windows.push({ index: window, panes: Number(panes) || 1, command, history: Number(history) || 0, path: path.startsWith("/") ? path : "" });
    sessions.set(name, entry);
  }
  return {
    boot: (found.get("boot") ?? "").trim().slice(0, 200),
    server: (found.get("server") ?? "").trim().slice(0, 100),
    sessions: [...sessions.values()].slice(0, 500),
  };
}

/** A device's boot, terminal server and sessions ("" = this device). */
export async function readSessionLayout(host, { exec } = {}) {
  const result = await runScript(deviceHost(host), LAYOUT_SCRIPT, [], exec);
  return parseLayout(result.stdout);
}

/**
 * The line that continues a recorded agent in a new shell, or "" when it
 * cannot: its conversation by id when one was recorded and the agent reopens
 * by id, else its last conversation in that folder when the agent does that
 * by itself. Always built from the catalog.
 */
export function agentResumeLine(agent) {
  if (!agent || typeof agent !== "object") return "";
  const definition = sessionAgent(agent.id);
  if (!definition) return "";
  const mode = definition.modes.some((item) => item.id === agent.mode) ? agent.mode : definition.defaultMode;
  const account = agent.account !== undefined && agent.account !== null && validAgentAccount(definition, agent.account) ? { account: agent.account } : {};
  // An account folder that cannot be typed back is never swapped for the default one.
  if (agent.account !== undefined && agent.account !== null && !account.account) return "";
  try {
    if (typeof agent.conversation === "string" && definition.resume.byId && validAgentSessionId(definition, agent.conversation)) {
      return sessionAgentResumeIdCommand({ id: definition.id, mode, session: agent.conversation, ...account });
    }
    const line = sessionAgentResumeCommand(definition.id, { id: definition.id, mode, ...account });
    // A line the native restore completes itself (RESUME_SESSION) cannot be typed as is.
    return line && !line.includes(RESUME_SESSION) ? line : "";
  } catch {
    return "";
  }
}

/** A session name the app can create (see session-name.js); others are not restored. */
export function restorableName(name) {
  try { return typeof name === "string" && normalizeSessionName(name) === name; } catch { return false; }
}

function validSession(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SessionRestoreError("Invalid session.");
  if (!restorableName(value.name)) throw new SessionRestoreError("Invalid session name.");
  if (!Array.isArray(value.windows) || value.windows.length === 0 || value.windows.length > RESTORE_LIMITS.windows) throw new SessionRestoreError("Invalid session windows.");
  const windows = value.windows.map((window) => {
    if (!window || typeof window !== "object" || !Number.isInteger(window.index) || window.index < 0 || window.index > 9999) throw new SessionRestoreError("Invalid window.");
    const path = typeof window.path === "string" && window.path.startsWith("/") && window.path.length <= RESTORE_LIMITS.folder && !CONTROL.test(window.path) ? window.path : "";
    return { index: window.index, path, line: agentResumeLine(window.agent) };
  }).sort((a, b) => a.index - b.index);
  if (new Set(windows.map((window) => window.index)).size !== windows.length) throw new SessionRestoreError("Invalid session windows.");
  return { name: value.name, windows };
}

/**
 * Creates the given sessions again on a device: { host, sessions: [{ name,
 * windows: [{ index, path, agent? }] }] }. Each session is restored
 * on its own; one that exists (and is not an empty one to restore into) is
 * left alone. Resolves { restored, resumed, failed }; a failure with
 * `unreachable` is worth another try, as the device did not answer.
 */
export async function restoreSessions(body, { exec } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SessionRestoreError("Invalid restore request.");
  const host = deviceHost(body.host ?? "");
  if (!Array.isArray(body.sessions) || body.sessions.length === 0 || body.sessions.length > RESTORE_LIMITS.sessions) throw new SessionRestoreError("Choose the sessions to restore.");
  const sessions = body.sessions.map(validSession);
  const restored = [];
  const resumed = [];
  const failed = [];
  for (const session of sessions) {
    const args = [session.name, ...session.windows.flatMap((window) => [String(window.index), window.path, window.line])];
    try {
      const result = await runScript(host, RESTORE_SCRIPT, args, exec);
      if (result.code === 22) { failed.push({ session: session.name, error: "A session with this name is already running." }); continue; }
      if (result.code !== 0) { failed.push({ session: session.name, error: "The terminal service could not create it." }); continue; }
      restored.push(session.name);
      const typed = (result.stdout.match(/\u001eresumed\n/g) ?? []).length;
      if (typed) resumed.push(session.name);
    } catch (error) {
      failed.push({ session: session.name, error: error instanceof Error ? error.message : "Could not restore it.", ...(error instanceof SessionRestoreError && error.status === 503 ? { unreachable: true } : {}) });
    }
  }
  return { restored, resumed, failed };
}
