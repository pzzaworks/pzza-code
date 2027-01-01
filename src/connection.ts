import { invoke } from "@tauri-apps/api/core";
import { HAS_TAURI } from "./tauriEnv";
import { sessionAgent, type SessionAgentId } from "../server/lib/session-agents.js";
import { followRenamedScript } from "../server/lib/session-follow.js";
import { remoteShell } from "../server/lib/remote-shell.js";

// How the app reaches the devbox. host === null means "run tmux locally" (used
// when the app itself runs on the devbox for testing); a host string means hop
// over ssh with that Host alias (the normal case, from the Mac: "devbox").
export interface Connection {
  host: string | null;
}

// An empty tile host explicitly selects this device; only an absent host
// inherits the default connection.
export function sessionConnection(host: string | undefined, fallback: Connection): Connection {
  return { host: host === undefined ? fallback.host : host || null };
}

const STORAGE_KEY = "pzza.connection";

function defaultHost(): string | null {
  // The app runs its own agent on the local machine, so a fresh install talks
  // to tmux locally (host === null). A remote box is only reached over ssh once
  // the user adds it as a device and points the connection at it.
  return null;
}

export function loadConnection(): Connection {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as Connection;
  } catch {
    /* fall through to default */
  }
  return { host: defaultHost() };
}

export function saveConnection(conn: Connection): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
  } catch {
    /* preview / private mode - not fatal */
  }
}

// App-owned ssh connection multiplexing. Every tile to the same host shares one
// real ssh connection through this control socket, so opening several tiles at
// once reuses a single connection instead of firing a burst of independent
// connections (each re-resolving the host - an mDNS storm that can fail). A
// command-line `-o` overrides ~/.ssh/config, so this works whether or not the
// user configured ControlMaster themselves. The ControlPath MUST match the one
// the native side uses (src-tauri/src/sshmux.rs), or they would not share a
// master; the RDP tunnel deliberately opts out.
const SSH_MUX = [
  "-o",
  "ControlMaster=auto",
  "-o",
  "ControlPath=~/.ssh/pzza-mux-%C",
  "-o",
  "ControlPersist=120",
  // Fail a cold connect to an unreachable device in seconds instead of the OS
  // default (~75s+), so opening a tile to a dropped device reports quickly
  // rather than hanging. Kept in sync with sshmux.rs control_args.
  "-o",
  "ConnectTimeout=8",
  "-o",
  "ServerAliveInterval=30",
  "-o",
  "ServerAliveCountMax=3",
];

// Single-quote a value for safe embedding in a remote shell command string.
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface SpawnCmd {
  cmd: string;
  args: string[];
}

// Command that attaches to (or creates, with -A) a named tmux session. Over ssh
// the whole tmux invocation is one remote-shell string. Local clients receive
// their service socket from the native process environment. `-u` makes tmux
// write UTF-8 to this client even when the locale env does not advertise it.
export function attachCommand(
  conn: Connection,
  session: string,
  cwd?: string,
  window?: number,
  managedChat?: { agent: SessionAgentId; identity: string },
): SpawnCmd {
  const tmux = conn.host ? "tmux" : '"$@"';
  // A server started without a locale (e.g. by an older build) keeps spawning
  // shells that cannot handle multibyte input; give its environment a UTF-8
  // LANG once so every new window/pane gets one.
  const heal = `${tmux} show-environment -g LANG >/dev/null 2>&1 || ${tmux} set-environment -g LANG "\${LANG:-en_US.UTF-8}" 2>/dev/null; `;
  // The tile footer shows what tmux's status line would, so the attached
  // session hides it. Chained after the attach so a session that new-session
  // -A is about to create gets it too.
  const statusOff = (target: string) => ` \\; set-option -t ${shQuote(target)} status off`;
  let remote: string;
  if (managedChat) {
    if (session !== "pzza-quick-chat" || window !== undefined ||
        !/^\$[0-9]+:[0-9]+:[0-9]+$/.test(managedChat.identity) ||
        !sessionAgent(managedChat.agent)) throw new Error("Invalid Quick Chat attachment.");
    const target = shQuote("=pzza-quick-chat");
    remote = `${tmux} has-session -t ${target} 2>/dev/null || exit 45; ` +
      `[ "$(${tmux} show-environment -t ${target} PZZA_QUICK_CHAT_AGENT 2>/dev/null)" = ${shQuote(`PZZA_QUICK_CHAT_AGENT=${managedChat.agent}`)} ] || exit 44; ` +
      `[ "$(${tmux} display-message -p -t '=pzza-quick-chat:' '#{session_id}:#{session_created}:#{pid}' 2>/dev/null)" = ${shQuote(managedChat.identity)} ] || exit 45; ` +
      `exec ${tmux} -u attach -t ${shQuote(managedChat.identity.split(":")[0])}${statusOff(managedChat.identity.split(":")[0])}`;
  } else if (window !== undefined) {
    // View a specific window through a grouped session (independent view,
    // auto-destroyed on detach).
    const view = `pzza-v-${crypto.randomUUID()}`;
    remote =
      heal +
      // A session renamed elsewhere is followed by its id (see session-follow.js).
      followRenamedScript(tmux, session) +
      `pzza_base=${shQuote(session)}; [ -z "$pzza_follow" ] || pzza_base=$pzza_follow; ` +
      `${tmux} new-session -d -t "$pzza_base" -s ${shQuote(view)} 2>/dev/null || exit 1; ` +
      // Arm cleanup only after attachment; an unattached view is otherwise destroyed immediately.
      `${tmux} set-hook -t ${shQuote(view)} client-attached ${shQuote(`set-option -t ${shQuote(view)} destroy-unattached on`)}; ` +
      `${tmux} select-window -t ${shQuote(view + ":" + window)} 2>/dev/null; ` +
      `exec ${tmux} -u attach -t ${shQuote(view)}${statusOff(view)}`;
  } else {
    // A session renamed elsewhere is attached by its id instead: new-session
    // -A would create an empty one under the old name (see session-follow.js).
    remote = `${heal}${followRenamedScript(tmux, session)}` +
      `[ -z "$pzza_follow" ] || exec ${tmux} -u attach -t "$pzza_follow" \\; set-option -t "$pzza_follow" status off; ` +
      `exec ${tmux} -u new-session -A -s ${shQuote(session)}${cwd ? ` -c ${shQuote(cwd)}` : ""}${statusOff(`=${session}:`)}`;
  }
  if (conn.host) {
    const verificationOptions = managedChat ? ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no"] : [];
    return { cmd: "ssh", args: ["-tt", ...SSH_MUX, ...verificationOptions, conn.host, remoteShell(remote, [], { login: true })] };
  }
  const local = 'set -- tmux; if [ "${PZZA_TMUX_SOCKET+x}" = x ]; then ' +
    'case "$PZZA_TMUX_SOCKET" in /*) ;; *) exit 1 ;; esac; ' +
    'set -- tmux -N -S "$PZZA_TMUX_SOCKET"; unset TMUX; fi; ';
  return { cmd: "sh", args: ["-lc", local + remote] };
}

export interface RemoteSession {
  createdAt?: number | null; // Actual tmux creation time in milliseconds.
  name: string;
  windows: number;
  attached: boolean;
  command?: string; // active pane's current command (for the tile icon)
  path?: string; // active pane's current working directory
}

// Ask the backend for the tmux sessions currently on the devbox.
export async function listRemoteSessions(
  conn: Connection,
): Promise<RemoteSession[]> {
  if (!HAS_TAURI) return [];
  return invoke<RemoteSession[]>("tmux_list_sessions", { host: conn.host });
}
