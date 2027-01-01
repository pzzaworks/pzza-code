import { execFile } from "node:child_process";
import { remoteShell } from "./remote-shell.js";
import { SSH_TOKEN, shQuote, deviceEnv } from "./shell.js";
import { tmuxCommand } from "./tmux-client.js";
import { SESSION_AGENT_IDS, agentBinaryPathRules, sessionAgent, sessionAgentLaunch, validAgentAccount } from "./session-agents.js";

export const QUICK_CHAT_SESSION = "pzza-quick-chat";

const isQuickChatAgent = (agent) => SESSION_AGENT_IDS.includes(agent);
// Owner records the managed session may carry: an agent with its own launcher,
// or with none (sessions started before the launcher was recorded).
const OWNER_CASES = SESSION_AGENT_IDS.map(id => `PZZA_QUICK_CHAT_AGENT=${id}:PZZA_QUICK_CHAT_LAUNCHER=${id}`).join("|");
const LEGACY_OWNER_CASES = SESSION_AGENT_IDS.map(id => `PZZA_QUICK_CHAT_AGENT=${id}:`).join("|");

export function quickChatCommand(agent, host = "", account = undefined) {
  if (!isQuickChatAgent(agent)) throw new Error("Choose a supported agent.");
  // A fixed name and atomic tmux creation prevent duplicate sessions, even
  // across concurrent clients. The session environment identifies our session.
  // Every profile launches its CLI directly, in the agent's safe default mode.
  const tmux = tmuxCommand(host);
  const definition = sessionAgent(agent);
  // The account folder (CLAUDE_CONFIG_DIR) the agent runs with on this device,
  // so Quick Chat opens the same account as the sessions started there.
  const { env, argv, script } = sessionAgentLaunch({ id: agent, mode: definition.defaultMode, ...(account !== undefined ? { account } : {}) });
  const [binary, ...args] = argv;
  const folders = [...new Set([...definition.installDirs, ".local/bin"])];
  const candidates = folders.map(folder => `"$HOME"/${shQuote(`${folder}/${binary}`)}`).join(" ");
  const environment = env.map(([key, value]) => ` -e ${shQuote(`${key}=${value}`)}`).join("");
  // A binary on PATH can be another tool with the same name (Foundry's forge,
  // Homebrew's goose), so every PATH entry is tried, then the install folders,
  // and a candidate counts only when neither its path nor the path it resolves
  // to is excluded, and one of them matches a required fragment, if any. The
  // PATH walk splits with tr instead of IFS so a zsh login shell runs it too.
  const { exclude, require } = agentBinaryPathRules(definition);
  const fragments = rules => rules.map(rule => `*${shQuote(rule.text)}${rule.end ? "" : "*"}`).join("|");
  const checks = [
    ...(exclude.length ? [`for found in "$1" "$real"; do case "$found" in ${fragments(exclude)}) return 1 ;; esac; done`] : []),
    require.length ? `for found in "$1" "$real"; do case "$found" in ${fragments(require)}) return 0 ;; esac; done; return 1` : "return 0",
  ];
  const create = `
  agent_binary() {
    [ -f "$1" ] && [ -x "$1" ] || return 1
    real=$(realpath "$1" 2>/dev/null || readlink -f "$1" 2>/dev/null) || real=$1${checks.map(check => `
    ${check}`).join("")}
  }
  executable=$(printf '%s\\n' "$PATH" | tr ':' '\\n' | while IFS= read -r folder; do
    if [ "\${folder#/}" != "$folder" ] && agent_binary "$folder"/${shQuote(binary)}; then printf '%s' "$folder"/${shQuote(binary)}; break; fi
  done)
  if [ -z "$executable" ]; then
    for candidate in ${candidates}; do
      if agent_binary "$candidate"; then executable="$candidate"; break; fi
    done
  fi
  [ -n "$executable" ] || exit 42
  ${tmux} new-session -d -s pzza-quick-chat -x 160 -y 45 -c "$HOME" -e PZZA_QUICK_CHAT_AGENT=${agent} -e PZZA_QUICK_CHAT_LAUNCHER=${agent}${environment} -e "PATH=$PATH" sh -c ${script ? shQuote(script) : `${shQuote('exec "$@"')} quick-chat`} "$executable"${args.map(argument => ` ${shQuote(argument)}`).join("")} 2>/dev/null || ${tmux} has-session -t '=pzza-quick-chat' 2>/dev/null || exit 43`;
  return `command -v tmux >/dev/null 2>&1 || exit 41
if ! ${tmux} has-session -t '=pzza-quick-chat' 2>/dev/null; then${create}
fi
owner=$(${tmux} show-environment -t '=pzza-quick-chat' PZZA_QUICK_CHAT_AGENT 2>/dev/null) || exit 44
launcher=$(${tmux} show-environment -t '=pzza-quick-chat' PZZA_QUICK_CHAT_LAUNCHER 2>/dev/null || true)
case "$owner:$launcher" in
  ${OWNER_CASES}) ;;
  ${LEGACY_OWNER_CASES}) launcher="PZZA_QUICK_CHAT_LAUNCHER=\${owner#*=}" ;;
  *) exit 44 ;;
esac
identity=$(${tmux} display-message -p -t '=pzza-quick-chat:' '#{session_id}:#{session_created}:#{pid}') || exit 45
printf '%s\\n%s\\n%s' "\${owner#*=}" "\${launcher#*=}" "$identity"`;
}

export function openQuickChat(body, run = execFile) {
  return runQuickChat(body, "open", run);
}

export function closeQuickChat(body, run = execFile) {
  return runQuickChat(body, "close", run);
}

// This probe never starts a process. Identity guards against attaching to a
// different conversation that reused the fixed name after termination.
export function verifyQuickChat(body, run = execFile) {
  return runQuickChat(body, "verify", run);
}

export function quickChatAttachmentGuard(agent, identity, tmux = "tmux") {
  if (!isQuickChatAgent(agent) || !/^\$[0-9]+:[0-9]+:[0-9]+$/.test(identity)) throw new Error("Invalid Quick Chat identity.");
  return `${tmux} has-session -t '=pzza-quick-chat' 2>/dev/null || exit 45; ` +
    `[ "$(${tmux} show-environment -t '=pzza-quick-chat' PZZA_QUICK_CHAT_AGENT 2>/dev/null)" = ${shQuote(`PZZA_QUICK_CHAT_AGENT=${agent}`)} ] || exit 44; ` +
    `[ "$(${tmux} display-message -p -t '=pzza-quick-chat:' '#{session_id}:#{session_created}:#{pid}' 2>/dev/null)" = ${shQuote(identity)} ] || exit 45; `;
}

function runQuickChat(body, operation, run) {
  const closing = operation === "close";
  const verifying = operation === "verify";
  const opening = operation === "open";
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["host", ...(!closing ? ["agent"] : []), ...(verifying ? ["identity"] : []), ...(opening ? ["account"] : [])].includes(key)) ||
      typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host)) ||
      (!closing && !isQuickChatAgent(body.agent)) ||
      (opening && body.account !== undefined && !validAgentAccount(sessionAgent(body.agent), body.account)) ||
      (verifying && (typeof body.identity !== "string" || !/^\$[0-9]+:[0-9]+:[0-9]+$/.test(body.identity)))) {
    return Promise.reject(Object.assign(new Error("Choose a valid device and agent."), { status: 400 }));
  }
  const tmux = tmuxCommand(body.host);
  const command = closing ? `command -v tmux >/dev/null 2>&1 || exit 41
if ! ${tmux} has-session -t '=pzza-quick-chat' 2>/dev/null; then exit 0; fi
owner=$(${tmux} show-environment -t '=pzza-quick-chat' PZZA_QUICK_CHAT_AGENT 2>/dev/null) || exit 44
launcher=$(${tmux} show-environment -t '=pzza-quick-chat' PZZA_QUICK_CHAT_LAUNCHER 2>/dev/null || true)
case "$owner:$launcher" in
  ${OWNER_CASES}|${LEGACY_OWNER_CASES}) ${tmux} kill-session -t '=pzza-quick-chat' ;;
  *) exit 44 ;;
esac` : verifying ? quickChatAttachmentGuard(body.agent, body.identity, tmux) : quickChatCommand(body.agent, body.host, body.account);
  // Explicit empty host always means this device, including receiver mode.
  const args = body.host ? ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
    "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
    "-o", "ControlMaster=no", "-o", "ControlPath=none", body.host, remoteShell(command)] : ["-c", command];
  return new Promise((resolve, reject) => {
    run(body.host ? "ssh" : "sh", args, { timeout: 15000, maxBuffer: 16384, env: deviceEnv(body.host) }, (error, stdout) => {
      if (error) {
        const message = {
          41: "tmux is not installed or is not on this device's PATH.",
          42: `${sessionAgent(body.agent)?.label ?? "This agent"} is not installed or is not on this device's PATH.`,
          43: "Quick Chat could not start. Check the launcher installation and login on this device.",
          44: "A session named pzza-quick-chat already exists but is not the expected managed Quick Chat session.",
          45: "This Quick Chat conversation ended or was replaced. It cannot be reattached.",
        }[error.code] ?? "Could not reach this device or open Quick Chat. Retry or choose another device. Check SSH access and the trusted host key for remote devices.";
        // 410: the conversation is gone for good (a restarted terminal server, an
        // agent that exited), so the app starts a new one instead of retrying.
        reject(Object.assign(new Error(message), { status: verifying && error.code === 45 ? 410 : 503 }));
        return;
      }
      if (closing) { resolve({ closed: true }); return; }
      if (verifying) { resolve({ verified: true }); return; }
      const [agent, launcher, identity, extra] = String(stdout).trim().split("\n");
      const validLauncher = isQuickChatAgent(agent) && launcher === agent;
      if (!isQuickChatAgent(agent) || !validLauncher ||
          !/^\$[0-9]+:[0-9]+:[0-9]+$/.test(identity ?? "") || extra !== undefined) {
        reject(Object.assign(new Error("The device returned an invalid Quick Chat response."), { status: 502 }));
        return;
      }
      resolve({ session: QUICK_CHAT_SESSION, host: body.host, agent, launcher, identity });
    });
  });
}

export async function quickChatRouter(req, res, url, json) {
  if (!["/quick-chat/open", "/quick-chat/close", "/quick-chat/verify"].includes(url.pathname)) return false;
  if (req.method !== "POST") { json(res, 405, { error: "Use POST." }); return true; }
  const timer = setTimeout(() => req.destroy(), 5000);
  try {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > 2048) {
        json(res, 413, { error: "Request too large." });
        return true;
      }
    }
    clearTimeout(timer);
    let value;
    try { value = JSON.parse(body); }
    catch { json(res, 400, { error: "Invalid request." }); return true; }
    const execute = url.pathname === "/quick-chat/close" ? closeQuickChat : url.pathname === "/quick-chat/verify" ? verifyQuickChat : openQuickChat;
    json(res, 200, await execute(value));
  } catch (error) {
    if (!res.destroyed) json(res, error.status ?? 503, { error: error.message });
  } finally { clearTimeout(timer); }
  return true;
}
