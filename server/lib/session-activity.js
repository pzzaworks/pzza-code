import { tmuxArgs } from "./tmux-client.js";
import { SESSION_AGENTS, SESSION_AGENT_IDS, agentForProgram, agentModeRules, agentProcessRules, matchAgentMode, matchAgentProcess, startedWithSystem, validAgentAccount } from "./session-agents.js";

// Plain data, so the probe script below can carry the same values to a device.
const AGENT_PROCESS_RULES = agentProcessRules();
const AGENT_MODE_RULES = agentModeRules();
const AGENT_SYSTEM_RULES = Object.fromEntries(SESSION_AGENTS.filter((agent) => agent.system).map((agent) => [agent.id, agent.system]));
const AGENT_ACCOUNTS = Object.fromEntries(SESSION_AGENTS.filter((agent) => agent.account).map((agent) => [agent.id, { ...agent.account }]));
// The environment variables that pick an agent's account folder
// (CLAUDE_CONFIG_DIR, CODEX_HOME), the only ones read from a process.
const ACCOUNT_VARIABLES = [...new Set(Object.values(AGENT_ACCOUNTS).map((rule) => rule.env))];
const AGENT_IDS = [...SESSION_AGENT_IDS];
// Pane command names (tmux pane_current_command) that identify an agent.
const PROGRAM_AGENTS = Object.fromEntries(SESSION_AGENTS.flatMap((agent) =>
  agent.detect.programs.filter((name) => agentForProgram(name) === agent.id).map((name) => [name, agent.id])));
// Other programs a pane label may name.
const KNOWN_PROGRAMS = ["bash", "zsh", "fish", "sh", "dash", "node", "nodejs", "bun", "deno", "python", "python3", "git", "vim", "nvim", "less", "ssh", "tmux", "btop", "htop", "top", "yazi", "ranger", "nnn", "lf", "docker", "lazydocker"];

// The probe and classifier run identically in-process and on an SSH device.
// Process arguments and account settings are examined only on that device.
// `agent` is the catalog agent that reported the model, when known. Claude and
// Codex models are recognized by name; any other agent may run models from any
// provider, so its own report ("gemini-2.5-pro", "anthropic/claude-sonnet-4-5")
// is kept under that agent.
export function normalizeEffectiveModel(value, agent) {
  if (typeof value !== "string") return null;
  // A long-context marker ("opus[1m]") names the same model.
  const model = value.trim().toLowerCase().replace(/\[1m\]$/, "");
  if (model.length === 0 || model.length > 128) return null;
  if (typeof agent === "string" && agent !== "claude" && agent !== "codex" && AGENT_IDS.includes(agent)) {
    return /^[a-z0-9][a-z0-9._:/@+-]*$/.test(model) ? { model, provider: agent } : null;
  }
  if (!/^[a-z0-9.-]+$/.test(model)) return null;
  if (/^claude-(?:opus|sonnet|haiku|fable|mythos)(?:[-.][a-z0-9]+)*$/.test(model)) return { model, provider: "claude" };
  // Claude Code settings usually name a family alias rather than a full id.
  if (/^(?:opus|sonnet|haiku|fable|opusplan)$/.test(model)) return { model, provider: "claude" };
  if (/^gpt-(?:\d+(?:\.\d+)?|4o)(?:-(?:mini|nano|pro|turbo|latest|chat-latest|codex(?:-(?:mini|max))?))*$/.test(model)) return { model, provider: "codex" };
  return null;
}

function modelSelection(value) {
  if (typeof value !== "string" || !value.trim()) return { declared: false, metadata: null };
  const model = normalizeEffectiveModel(value);
  return {
    declared: true,
    metadata: model ? { effectiveModel: model.model, effectiveProvider: model.provider, effectiveModelEvidence: "configured" } : null,
  };
}

// `--model` configures the foreground CLI. Keep its final selector so an
// unknown later override cannot accidentally inherit an earlier known model.
export function foregroundModelSelection(argv) {
  let selection = { declared: false, metadata: null };
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--") break;
    if (typeof argument !== "string") continue;
    if (argument.startsWith("--model=")) {
      selection = modelSelection(argument.slice("--model=".length));
    } else if (argument === "--model") {
      selection = modelSelection(argv[index + 1]);
      index++;
    }
  }
  return selection;
}

function environmentValue(environmentText, name) {
  if (typeof environmentText !== "string") return "";
  const prefix = `${name}=`;
  let start = 0;
  while (start <= environmentText.length) {
    const end = environmentText.indexOf("\0", start);
    const entry = environmentText.slice(start, end < 0 ? environmentText.length : end);
    if (entry.startsWith(prefix)) return entry.slice(prefix.length);
    if (end < 0) break;
    start = end + 1;
  }
  return "";
}

// Return only the allowlisted process selectors: the model and the account
// folder variables the catalog names, the ones that are set. A raw
// argv/environment is never attached to a process or returned by the activity API.
export function processModelSelectors(argv, environmentText) {
  const argument = foregroundModelSelection(argv);
  const accountVariables = {};
  for (const rule of Object.values(AGENT_ACCOUNTS)) {
    const value = environmentValue(environmentText, rule.env);
    if (value) accountVariables[rule.env] = value;
  }
  if (argument.declared) return { modelDeclared: true, metadata: argument.metadata, accountVariables };
  const environment = modelSelection(environmentValue(environmentText, "ANTHROPIC_MODEL"));
  return { modelDeclared: environment.declared, metadata: environment.metadata, accountVariables };
}

function settingsModelSelection(content) {
  try {
    const settings = JSON.parse(content);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return { declared: false, metadata: null };
    const environment = settings.env;
    if (environment && typeof environment === "object" && !Array.isArray(environment) && Object.hasOwn(environment, "ANTHROPIC_MODEL")) {
      return modelSelection(environment.ANTHROPIC_MODEL);
    }
    return Object.hasOwn(settings, "model") ? modelSelection(settings.model) : { declared: false, metadata: null };
  } catch {
    return { declared: false, metadata: null };
  }
}

async function settingsFileSelection(fs, path, directory, filename) {
  try {
    const file = path.join(directory, filename);
    const metadata = await fs.lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 256 * 1024) return { declared: false, metadata: null };
    return settingsModelSelection(await fs.readFile(file, "utf8"));
  } catch {
    return { declared: false, metadata: null };
  }
}

// An agent's account folder (`folder`, such as .claude or .codex, or one named
// `<folder>-<name>`) directly in the home folder, resolved; "" for anything else.
async function accountDirectory(value, folder, fs, os, path) {
  if (typeof value !== "string" || !value.startsWith("/")) return "";
  try {
    const directory = await fs.realpath(value);
    const home = await fs.realpath(os.homedir());
    const name = path.basename(directory);
    if (path.dirname(directory) !== home || !(name === folder || (name.startsWith(`${folder}-`) && name.length > folder.length + 1))) return "";
    return directory;
  } catch {
    return "";
  }
}

// This considers only the exact account selected by the active process. The
// default account is used only after reading that process's environment and
// confirming it has no CLAUDE_CONFIG_DIR override.
export async function configuredModelSelection(sessionEnvironment, selectedAccount, fs, os, path) {
  const fromEnvironment = modelSelection(sessionEnvironment.ANTHROPIC_MODEL);
  if (fromEnvironment.declared) return fromEnvironment.metadata;
  const requestedAccount = selectedAccount || path.join(os.homedir(), ".claude");
  const directory = await accountDirectory(requestedAccount, ".claude", fs, os, path);
  if (!directory) return null;
  for (const filename of ["settings.local.json", "settings.json"]) {
    const selection = await settingsFileSelection(fs, path, directory, filename);
    if (selection.declared) return selection.metadata;
  }
  return null;
}

function processMetadata(process) {
  const argument = Array.isArray(process.argv) ? foregroundModelSelection(process.argv) : { declared: false, metadata: null };
  if (argument.declared) return argument.metadata;
  const normalized = normalizeEffectiveModel(process.effectiveModel);
  if (normalized && process.effectiveProvider === normalized.provider && ["reported", "configured"].includes(process.effectiveModelEvidence)) {
    return { effectiveModel: normalized.model, effectiveProvider: normalized.provider, effectiveModelEvidence: process.effectiveModelEvidence };
  }
  return null;
}

// The catalog agent a process is, or "". A retitled interpreter (`process.title
// = "pi"`) wiped its argv, so only its title is left; on macOS ps reports the
// title as the command name, which the name rules cover.
export function processAgentCommand(process) {
  return matchAgentProcess(process, AGENT_PROCESS_RULES);
}

// Script interpreters whose entrypoint names the agent they run.
export function scriptInterpreter(value) {
  return /^(node|nodejs|bun|deno|python[0-9.]*|Python)$/.test(String(value || "").split("/").pop());
}

// How a detected agent was started, so it can be started again the same way
// (a refresh resuming it, Quick Chat opening it): the catalog mode its
// arguments name and the account folder it runs with. Only values the catalog
// accepts are kept; null when neither is known. Never the raw command line.
// `accountSet`: the process chose a config folder (its agent's account
// variable, CLAUDE_CONFIG_DIR or CODEX_HOME, was set).
// The default folder itself counts as no choice; any other folder the catalog
// does not accept (outside the home folder, a symlink out of it, a name with
// spaces) is reported as `accountUnusable`, so nothing restarts the agent
// with the default account, which holds other logins and conversations.
export function agentLaunch(agent, mode, account, accountSet) {
  const modeKnown = typeof mode === "string" && (AGENT_MODE_RULES[agent] || []).some((rule) => rule.id === mode);
  const rule = Object.prototype.hasOwnProperty.call(AGENT_ACCOUNTS, agent) ? AGENT_ACCOUNTS[agent] : null;
  const valid = rule !== null && validAgentAccount({ account: rule }, account);
  const chosen = valid && !account.endsWith(`/${rule.folder}`);
  const unusable = rule !== null && accountSet === true && !valid;
  if (!modeKnown && !chosen && !unusable) return null;
  return { mode: modeKnown ? mode : null, account: chosen ? account : null, ...(unusable ? { accountUnusable: true } : {}) };
}

// The conversation a Claude Code process is in (its session id, which follows
// /resume) and whether it is mid-turn. Only a lowercase UUID and the two known
// states survive; anything else reports nothing (or no status).
// `since`: when the status last changed (epoch ms), so a turn that started and
// ended between two reads still shows as one.
export function agentSessionState(conversation, status, since) {
  if (typeof conversation !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(conversation)) return null;
  const known = status === "busy" || status === "idle";
  return { conversation, ...(known ? { status } : {}), ...(known && Number.isSafeInteger(since) && since > 0 ? { statusSince: since } : {}) };
}

// Adds a verified session state to a launch; a launch that knew nothing else
// still reports it, with no mode or account.
function withAgentSession(launch, session) {
  if (!session) return launch;
  return { ...(launch || { mode: null, account: null }), ...session };
}

// The session state of a process's Claude Code session file, only when the
// file was written by this very process: a crashed process leaves its file
// behind, and a later process may reuse the pid. Claude Code records its
// start time as `ps lstart` (C locale, UTC; equal to the second for the same
// process) or, on Linux, as the process's start in clock ticks since boot
// (field 22 of /proc/<pid>/stat), which is compared with that field.
function verifiedClaudeSession(process) {
  const session = process.claudeSession;
  if (!session || typeof session.procStart !== "string") return null;
  if (/^\d+$/.test(session.procStart)) {
    if (session.procStart !== process.startTicks) return null;
  } else if (typeof process.started !== "string" || session.procStart !== process.started.trim().replace(/\s+/g, " ")) {
    return null;
  }
  return agentSessionState(session.conversation, session.status, session.statusSince);
}

// A Linux process's start in clock ticks since boot: field 22 of
// /proc/<pid>/stat, read after the command name, which may hold spaces or
// parentheses. null when it cannot be read.
async function linuxStartTicks(fs, pid) {
  try {
    const text = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return /^\d{1,20}$/.test(fields[19] || "") ? fields[19] : null;
  } catch {
    return null;
  }
}

// Claude Code writes `<config folder>/sessions/<pid>.json` for each running
// process and removes it on exit. The format is internal and undocumented, so
// it is read defensively: a small regular file (never a symlink, a FIFO or
// another device), the same pid, an interactive (terminal) session, a UUID
// session id and a start time (`ps lstart` form, or Linux clock ticks). Any
// failure reports null.
export async function readClaudeSessionFile(fs, path, directory, pid) {
  const limit = 16 * 1024;
  if (typeof directory !== "string" || !directory.startsWith("/") || !Number.isInteger(pid) || pid <= 0) return null;
  let handle;
  try {
    const file = path.join(directory, "sessions", `${pid}.json`);
    const metadata = await fs.lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > limit) return null;
    // O_NOFOLLOW and O_NONBLOCK: a swap after lstat can neither redirect the
    // read through a symlink nor block it on a FIFO.
    handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > limit) return null;
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
    if (bytesRead > limit) return null;
    const data = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (data.pid !== pid || data.kind !== "interactive" || typeof data.procStart !== "string") return null;
    const procStart = data.procStart.trim().replace(/\s+/g, " ");
    // `ps lstart` form, or clock ticks since boot (Linux).
    if (!/^[A-Za-z]{3} [A-Za-z]{3} \d{1,2} \d{1,2}:\d{2}:\d{2} \d{4}$/.test(procStart) && !/^\d{1,20}$/.test(procStart)) return null;
    const state = agentSessionState(data.sessionId, data.status, data.statusUpdatedAt);
    return state ? { ...state, procStart } : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// `ps lstart` of each pid in the C locale and UTC (the form Claude Code
// records), for platforms whose process snapshot carries no start time.
export async function processStartTimes(execute, pids) {
  const uniquePids = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 0).slice(0, 1024);
  if (!uniquePids.length) return new Map();
  const output = await execute("ps", ["-o", "pid=,lstart=", "-p", uniquePids.join(",")], { ...globalThis.process.env, LC_ALL: "C", TZ: "UTC" });
  return new Map(output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})$/);
    return match && uniquePids.includes(Number(match[1])) ? [[Number(match[1]), match[2].replace(/\s+/g, " ")]] : [];
  }));
}

function activityMetadata(row) {
  const normalized = normalizeEffectiveModel(row.effectiveModel, row.effectiveProvider);
  if (!normalized || row.effectiveProvider !== normalized.provider || !["reported", "configured"].includes(row.effectiveModelEvidence)) return null;
  return { effectiveModel: normalized.model, effectiveProvider: normalized.provider, effectiveModelEvidence: row.effectiveModelEvidence };
}

// `found` (optional, local only) collects the agent process behind each row,
// by "session\twindow", for what only this device may read from it.
export function detectSessionActivity(panes, processes, found) {
  const known = new Set(KNOWN_PROGRAMS);
  const basename = (value) => String(value || "").split("/").pop().replace(/^-/, "");
  const label = (value) => {
    const name = basename(value);
    if (Object.prototype.hasOwnProperty.call(PROGRAM_AGENTS, name)) return PROGRAM_AGENTS[name];
    return known.has(name) ? name : "";
  };
  const tty = (value) => String(value || "").replace(/^\/dev\//, "").replace(/^tty/, "");
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const byGroup = new Map();
  for (const process of processes) {
    const key = `${process.pgid}:${tty(process.tty)}`;
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(process);
  }
  const ancestry = (process, panePid) => {
    let depth = 0;
    const seen = new Set();
    while (process && !seen.has(process.pid)) {
      if (process.pid === panePid) return depth;
      seen.add(process.pid);
      process = byPid.get(process.ppid);
      depth++;
    }
    return -1;
  };
  return panes.filter((pane) => pane.paneActive).map((pane) => {
    const root = byPid.get(pane.pid);
    let best = null;
    const candidates = root?.tpgid > 0 ? byGroup.get(`${root.tpgid}:${tty(pane.tty)}`) || [] : [];
    for (const process of candidates) {
      const depth = ancestry(process, pane.pid);
      if (depth < 0) continue;
      const command = processAgentCommand(process);
      if (command && (!best || depth > best.depth)) {
        // Only exact arguments name a mode: ps output split on spaces cannot
        // tell a flag from the same words inside a prompt.
        const mode = matchAgentMode(process.exactArgs, AGENT_MODE_RULES[command] || []);
        const session = command === "claude" ? verifiedClaudeSession(process) : null;
        best = { command, process, metadata: processMetadata(process), launch: withAgentSession(agentLaunch(command, mode, process.account, Boolean(process.accountDirectory)), session), system: startedWithSystem(process.exactArgs, AGENT_SYSTEM_RULES[command]), depth };
      }
    }
    // Once a process snapshot exists, never infer an agent or preserve stale
    // model evidence from a pane title/current-command label.
    const fallback = label(pane.command);
    const fallbackAgent = AGENT_IDS.includes(fallback);
    const metadata = best?.metadata || (!root && fallbackAgent ? activityMetadata(pane) : null);
    // A remote device's row (no process snapshot here) brings its own launch;
    // that device verified its session file, and only catalog values survive.
    const remoteSession = fallback === "claude" ? agentSessionState(pane.launch?.conversation, pane.launch?.status, pane.launch?.statusSince) : null;
    const launch = best ? best.launch : !root && fallbackAgent ? withAgentSession(agentLaunch(fallback, pane.launch?.mode, pane.launch?.account, pane.launch?.accountUnusable === true), remoteSession) : null;
    // Whether it was started with a system prompt, for agents that take one; an
    // agent opened again by a refresh is not. Left out when that is not known.
    const system = best ? best.system : !root && fallbackAgent ? pane.system : null;
    if (found && best) found.set(`${pane.session}\t${pane.window}`, { agent: best.command, process: best.process });
    return {
      session: pane.session,
      window: pane.window,
      active: pane.active,
      // Whether its program takes several pasted lines as one message.
      ...(typeof pane.paste === "boolean" ? { paste: pane.paste } : {}),
      // Input reaches only the active pane; a split window shows other panes too.
      // A remote row brings its own count (paneCount); null means unknown.
      ...(pane.paneCount === null ? {} : { panes: pane.paneCount ?? panes.filter((other) => other.session === pane.session && other.window === pane.window).length }),
      command: best?.command || (fallbackAgent && root ? "" : fallback),
      effectiveModel: metadata?.effectiveModel ?? null,
      effectiveProvider: metadata?.effectiveProvider ?? null,
      effectiveModelEvidence: metadata?.effectiveModelEvidence ?? null,
      ...(launch ? { launch } : {}),
      ...(typeof system === "boolean" ? { system } : {}),
    };
  });
}

export function interpreterEntrypoint(argv) {
  const valueFlags = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "-C", "--inspect-port", "--title", "--max-old-space-size"]);
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index];
    if (/^-(?:e|p)/.test(argument) || /^(?:--eval|--print)(?:=|$)/.test(argument)) return "";
    if (argument === "--") return argv[index + 1] || "";
    if (valueFlags.has(argument)) { index++; continue; }
    if (argument.startsWith("-")) continue;
    return argument;
  }
  return "";
}

const MAC_PROCESS_SELECTORS_SCRIPT = String.raw`import ctypes, json, re, sys

ACCOUNT_VARIABLES = {name.encode("ascii") for name in ${JSON.stringify(ACCOUNT_VARIABLES)}}

CLAUDE = re.compile(r"^claude-(?:opus|sonnet|haiku|fable|mythos)(?:[-.][a-z0-9]+)*$")
GPT = re.compile(r"^gpt-(?:\d+(?:\.\d+)?|4o)(?:-(?:mini|nano|pro|turbo|latest|chat-latest|codex(?:-(?:mini|max))?))*$")

def model(value):
    value = value.strip().lower()
    if len(value) > 128 or not re.fullmatch(r"[a-z0-9.-]+", value):
        return None, None
    if CLAUDE.fullmatch(value):
        return value, "claude"
    if GPT.fullmatch(value):
        return value, "codex"
    return None, None

def selector(argv):
    declared = False
    value = ""
    index = 1
    while index < len(argv):
        argument = argv[index]
        if argument == "--":
            break
        if argument.startswith("--model="):
            declared = True
            value = argument[len("--model="):]
        elif argument == "--model":
            declared = True
            index += 1
            value = argv[index] if index < len(argv) else ""
        index += 1
    selected, provider = model(value) if declared else (None, None)
    return declared, selected, provider

def process_data(pid):
    libc = ctypes.CDLL(None)
    mib = (ctypes.c_int * 3)(1, 49, pid) # CTL_KERN, KERN_PROCARGS2, pid
    size = ctypes.c_size_t()
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or not size.value:
        return None
    buffer = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0) != 0:
        return None
    data = buffer.raw[:size.value]
    width = ctypes.sizeof(ctypes.c_int)
    if len(data) < width:
        return None
    argc = ctypes.c_int.from_buffer_copy(data[:width]).value
    if argc < 0 or argc > 4096:
        return None
    offset = width
    end = data.find(b"\0", offset)
    if end < 0:
        return None
    offset = end + 1
    while offset < len(data) and data[offset] == 0:
        offset += 1
    argv = []
    for _ in range(argc):
        end = data.find(b"\0", offset)
        if end < 0:
            return None
        argv.append(data[offset:end].decode("utf-8", "ignore"))
        offset = end + 1
    environment_model = ""
    account_variables = {}
    for entry in data[offset:].split(b"\0"):
        if entry.startswith(b"ANTHROPIC_MODEL="):
            environment_model = entry[len(b"ANTHROPIC_MODEL="):].decode("utf-8", "ignore")
            continue
        name, _, value = entry.partition(b"=")
        if name in ACCOUNT_VARIABLES and value:
            account_variables[name.decode("ascii")] = value.decode("utf-8", "ignore")
    declared, selected, provider = selector(argv)
    if not declared and environment_model:
        declared = True
        selected, provider = model(environment_model)
    # The exact arguments (ps joins them with spaces) tell the mode flags
    # from the same words inside a prompt.
    return {"pid": pid, "modelDeclared": declared, "effectiveModel": selected, "effectiveProvider": provider, "accountVariables": account_variables, "argv": [argument[:512] for argument in argv[:128]]}

result = []
for raw_pid in sys.argv[1].split(",")[:64]:
    try:
        entry = process_data(int(raw_pid))
        if entry is not None:
            result.append(entry)
    except (ValueError, OSError):
        pass
json.dump(result, sys.stdout)`;

function applyProcessSelectors(process, selectors) {
  process.selectorsAvailable = true;
  process.modelDeclared = selectors.modelDeclared;
  process.accountVariables = selectors.accountVariables || {};
  if (Array.isArray(selectors.argv)) process.exactArgs = selectors.argv;
  if (selectors.metadata) Object.assign(process, selectors.metadata);
}

// Returns null when the selector read itself failed, so a caller never caches
// a missing result as if the process had no selectors. Every process is read,
// some at a time: the tool servers each agent runs count too, so a few agents
// are more processes than one read takes.
export async function macProcessSelectors(execute, pids) {
  const uniquePids = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 0);
  if (uniquePids.length > 64) {
    const all = new Map();
    for (let index = 0; index < uniquePids.length; index += 64) {
      const part = await macProcessSelectors(execute, uniquePids.slice(index, index + 64));
      if (!part) return null;
      for (const [pid, selectors] of part) all.set(pid, selectors);
    }
    return all;
  }
  if (!uniquePids.length) return new Map();
  const output = await execute("python3", ["-c", MAC_PROCESS_SELECTORS_SCRIPT, uniquePids.join(",")]);
  try {
    const rows = JSON.parse(output);
    if (!Array.isArray(rows)) return null;
    return new Map(rows.flatMap((row) => {
      if (!row || typeof row !== "object" || !Number.isInteger(row.pid) || !uniquePids.includes(row.pid)) return [];
      const normalized = normalizeEffectiveModel(row.effectiveModel);
      const metadata = normalized && normalized.provider === row.effectiveProvider
        ? { effectiveModel: normalized.model, effectiveProvider: normalized.provider, effectiveModelEvidence: "configured" }
        : null;
      return [[row.pid, {
        modelDeclared: row.modelDeclared === true,
        metadata,
        // Only the catalog's account variables, as strings.
        accountVariables: Object.fromEntries(Object.values(AGENT_ACCOUNTS).flatMap((rule) => {
          const value = row.accountVariables && typeof row.accountVariables === "object" ? row.accountVariables[rule.env] : undefined;
          return typeof value === "string" && value ? [[rule.env, value]] : [];
        })),
        argv: Array.isArray(row.argv) && row.argv.every((argument) => typeof argument === "string") ? row.argv : null,
      }]];
    }));
  } catch {
    return null;
  }
}

// Parses `ps -o pid=,ppid=,pgid=,tpgid=,tty=[,lstart=],comm=` rows. lstart is
// requested only with LC_TIME=C and TZ=UTC, where it always prints as five
// fields in UTC.
export function parseProcessRows(text, withStart) {
  return String(text || "").split("\n").map((line) => {
    const fields = withStart
      ? line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/)
      : line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+()(.+)$/);
    if (!fields) return null;
    const row = { pid: Number(fields[1]), ppid: Number(fields[2]), pgid: Number(fields[3]), tpgid: Number(fields[4]), tty: fields[5], command: fields[7] };
    if (withStart) row.started = fields[6].replace(/\s+/g, " ");
    return row;
  }).filter(Boolean);
}

// A terminal-scoped snapshot yields the same detection as a full one only when
// every pane root is present and each foreground process reaches its pane (or
// the init process) through processes on that same terminal.
export function processSnapshotComplete(panes, processes) {
  const tty = (value) => String(value || "").replace(/^\/dev\//, "").replace(/^tty/, "");
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  for (const pane of panes) {
    const root = byPid.get(pane.pid);
    if (!root) return false;
    if (!(root.tpgid > 0)) continue;
    const group = `${root.tpgid}:${tty(pane.tty)}`;
    for (const process of processes) {
      if (`${process.pgid}:${tty(process.tty)}` !== group) continue;
      const seen = new Set();
      let current = process;
      while (current && current.pid !== pane.pid && !seen.has(current.pid)) {
        seen.add(current.pid);
        const parent = byPid.get(current.ppid);
        if (!parent && current.ppid > 1) return false;
        current = parent;
      }
    }
  }
  return true;
}

// `cache` (optional, kept by a long-lived caller) maps a process's pid and
// start time to its selector and entrypoint reads, so only new processes are
// examined. The returned panes carry each pane's folder for reported models.
// `scope` (optional, local only): { session, window? } reads every pane of
// one session (or of one of its windows), not just each window's active
// pane; the rows then stand for those panes, one each, in the same order.
export async function probeSessionSnapshot(tmuxOptions, cache, scope) {
  const { execFile } = await import("node:child_process");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const execute = (command, args, environment) => new Promise((resolve) => {
    execFile(command, args, { timeout: 3_000, maxBuffer: 4 * 1024 * 1024, ...(environment ? { env: environment } : {}) }, (error, stdout) => resolve(error ? "" : stdout || ""));
  });
  const format = "#{session_name}\t#{window_index}\t#{window_active}\t#{pane_active}\t#{pane_pid}\t#{pane_tty}\t#{pane_current_command}\t#{session_created}\t#{bracket_paste_flag}\t#{pane_current_path}";
  // A client without a UTF-8 locale (typical for a non-interactive SSH
  // command) prints every tab and non-ASCII byte as `_`; -u keeps both.
  const paneText = await execute("tmux", ["-u", ...tmuxOptions, "list-panes", "-a", "-F", format]);
  const listed = paneText.split("\n").filter(Boolean).map((line) => {
    const [session, window, active, paneActive, pid, tty, command, created, paste, ...cwd] = line.split("\t");
    return { session, window: Number(window), active: active === "1", paneActive: paneActive === "1", pid: Number(pid), tty, command, created: Number(created), cwd: cwd.join("\t"),
      // An older tmux does not know the flag and leaves it empty.
      ...(paste === "1" || paste === "0" ? { paste: paste === "1" } : {}) };
  }).filter((pane) => pane.session && Number.isInteger(pane.window) && pane.pid > 0);
  // A scoped read detects the agent of every pane in scope, so each one is
  // examined as a window's active pane is.
  const panes = scope
    ? listed.filter((pane) => pane.session === scope.session && (scope.window === undefined || pane.window === scope.window)).map((pane) => ({ ...pane, paneActive: true }))
    : listed;
  const activePanes = panes.filter((pane) => pane.paneActive);
  const found = new Map();
  if (!activePanes.length) return { rows: detectSessionActivity(panes, [], found), panes, agents: found };
  // The start time identifies a process across polls (a pid can be reused).
  // LC_TIME=C fixes its format and TZ=UTC its zone, the form Claude Code
  // records in its session files; the character locale is kept for names.
  const withStart = globalThis.process.platform === "darwin";
  let processEnvironment;
  if (withStart) {
    processEnvironment = { ...globalThis.process.env };
    const characterLocale = processEnvironment.LC_ALL || processEnvironment.LC_CTYPE || processEnvironment.LANG;
    delete processEnvironment.LC_ALL;
    if (characterLocale) processEnvironment.LC_CTYPE = characterLocale;
    processEnvironment.LC_TIME = "C";
    processEnvironment.TZ = "UTC";
  }
  const listProcesses = async (selection) => parseProcessRows(
    await execute("ps", [...selection, "-o", `pid=,ppid=,pgid=,tpgid=,tty=,${withStart ? "lstart=," : ""}comm=`], processEnvironment), withStart);
  // Only the pane terminals matter; reading every process on the device costs
  // several times more, so it is a fallback for chains that leave a terminal.
  const ttys = [...new Set(activePanes.map((pane) => pane.tty))];
  const scoped = ttys.every((value) => typeof value === "string" && /^\/dev\/[A-Za-z0-9_/-]+$/.test(value));
  let processes = scoped ? await listProcesses(["-t", ttys.join(",")]) : [];
  if (!scoped || !processSnapshotComplete(activePanes, processes)) processes = await listProcesses(["-ax"]);
  const tty = (value) => String(value || "").replace(/^\/dev\//, "").replace(/^tty/, "");
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const paneGroups = new Set(activePanes.flatMap((pane) => {
    const group = byPid.get(pane.pid)?.tpgid;
    return group > 0 ? [`${group}:${tty(pane.tty)}`] : [];
  }));
  const candidates = processes.filter((process) => paneGroups.has(`${process.pgid}:${tty(process.tty)}`));
  const macCandidates = [];
  for (const process of candidates) {
    if (globalThis.process.platform === "linux") {
      try {
        process.executable = await fs.readlink(`/proc/${process.pid}/exe`);
        const direct = processAgentCommand(process);
        const interpreter = scriptInterpreter(process.executable);
        if (!direct && !interpreter) continue;
        const argv = (await fs.readFile(`/proc/${process.pid}/cmdline`, "utf8")).split("\0");
        // For detection rules only (subcommands, one-shot flags), never models.
        process.args = argv.at(-1) === "" ? argv.slice(0, -1) : argv;
        if (interpreter) {
          const entry = interpreterEntrypoint(argv);
          if (entry) {
            const cwd = await fs.readlink(`/proc/${process.pid}/cwd`);
            process.entrypoint = await fs.realpath(path.resolve(cwd, entry)).catch(() => "");
          } else if (argv.length > 1 && argv.slice(1).every((argument) => argument === "")) {
            // Setting process.title overwrites the whole argv area with the title
            // and NUL padding, while /proc/<pid>/exe still names the interpreter.
            process.title = path.basename(argv[0]);
          }
        }
        if (processAgentCommand(process)) {
          // Read even when --model is given: the account folder is needed to
          // start the agent again the same way.
          const environment = await fs.readFile(`/proc/${process.pid}/environ`, "utf8");
          applyProcessSelectors(process, { ...processModelSelectors(argv, environment), argv: process.args });
        }
      } catch { /* A process may exit or deny a selector read during the snapshot. */ }
    } else {
      const direct = processAgentCommand(process);
      if (direct || scriptInterpreter(process.command)) macCandidates.push(process);
    }
  }
  const readKey = (process) => `${process.pid}\t${process.started}`;
  if (macCandidates.length) {
    const reads = new Map();
    const unread = macCandidates.filter((process) => !cache?.has(readKey(process)));
    if (unread.length) {
      const pids = unread.map((process) => process.pid);
      const selectorsByPid = await macProcessSelectors(execute, pids);
      const argumentsText = await execute("ps", ["-ww", "-p", pids.join(","), "-o", "pid=,args="]);
      const byUnreadPid = new Map(unread.map((process) => [process.pid, process]));
      for (const process of unread) reads.set(readKey(process), { selectors: selectorsByPid?.get(process.pid) || null, entrypoint: undefined, args: undefined });
      for (const line of argumentsText.split("\n")) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        const process = match && byUnreadPid.get(Number(match[1]));
        if (!process) continue;
        // ps does not preserve model arguments. It is retained only to identify a
        // simple absolute script entrypoint and an agent's subcommand or
        // one-shot flags, never to attribute a model.
        const argv = match[2].trim().split(/\s+/);
        reads.get(readKey(process)).args = argv;
        if (!scriptInterpreter(argv[0])) continue;
        const entry = interpreterEntrypoint(argv);
        if (entry?.startsWith("/")) reads.get(readKey(process)).entrypoint = await fs.realpath(entry).catch(() => "");
      }
      // Arguments and environment are fixed at exec, but a young interpreter
      // may still retitle itself (rewriting its argument area), so only
      // settled processes are remembered, and only after both reads succeeded.
      const settled = Date.now() - 10_000;
      if (cache && selectorsByPid && argumentsText) {
        for (const process of unread) {
          const started = Date.parse(`${process.started} UTC`);
          if (Number.isFinite(started) && started <= settled) cache.set(readKey(process), reads.get(readKey(process)));
        }
      }
    }
    for (const process of macCandidates) {
      const read = reads.get(readKey(process)) || cache.get(readKey(process));
      if (read.selectors) applyProcessSelectors(process, read.selectors);
      if (read.entrypoint !== undefined) process.entrypoint = read.entrypoint;
      // ps joins the arguments with spaces, so a prompt with "-p" in it would
      // look like a one-shot flag; the exact ones are used when they could be read.
      const args = read.selectors?.argv ?? read.args;
      if (args !== undefined) process.args = args;
    }
  }
  if (cache) {
    const current = new Set(macCandidates.map(readKey));
    for (const key of [...cache.keys()]) if (!current.has(key)) cache.delete(key);
  }
  await Promise.all(candidates.map(async (process) => {
    if (!process.selectorsAvailable) return;
    const agent = processAgentCommand(process);
    const rule = Object.prototype.hasOwnProperty.call(AGENT_ACCOUNTS, agent) ? AGENT_ACCOUNTS[agent] : null;
    // The account folder the process chose through its own agent's variable
    // (CLAUDE_CONFIG_DIR for Claude Code, CODEX_HOME for Codex), only when it
    // is a config folder in the home folder; none means the default one. The
    // other agent's variable, inherited from the session, is no choice.
    process.accountDirectory = rule ? process.accountVariables?.[rule.env] || "" : "";
    if (process.accountDirectory) process.account = await accountDirectory(process.accountDirectory, rule.folder, fs, os, path);
    if (agent !== "claude") return;
    // Its session file lives in that folder; one outside the home folder is
    // never read, and the default folder only for a process without an override.
    const sessionDirectory = process.accountDirectory ? process.account : await accountDirectory(path.join(os.homedir(), ".claude"), ".claude", fs, os, path);
    const session = await readClaudeSessionFile(fs, path, sessionDirectory, process.pid);
    if (session) process.claudeSession = session;
    if (session && /^\d+$/.test(session.procStart)) process.startTicks = await linuxStartTicks(fs, process.pid);
    if (process.modelDeclared || processMetadata(process)) return;
    const metadata = await configuredModelSelection({}, process.accountDirectory, fs, os, path);
    if (metadata) Object.assign(process, metadata);
  }));
  // Without a start time in the snapshot (Linux), read it for the processes
  // whose session file must be checked against it.
  const unstarted = withStart ? [] : candidates.filter((process) => process.claudeSession);
  if (unstarted.length) {
    const starts = await processStartTimes(execute, unstarted.map((process) => process.pid));
    for (const process of unstarted) {
      if (starts.has(process.pid)) process.started = starts.get(process.pid);
    }
  }
  return { rows: detectSessionActivity(panes, processes, found), panes, agents: found };
}

export async function probeSessionActivity(tmuxOptions = tmuxArgs([]), cache) {
  return (await probeSessionSnapshot(tmuxOptions, cache)).rows;
}

export const ACTIVITY_PROBE_SCRIPT = `const AGENT_PROCESS_RULES = ${JSON.stringify(AGENT_PROCESS_RULES)};\nconst AGENT_IDS = ${JSON.stringify(AGENT_IDS)};\nconst AGENT_MODE_RULES = ${JSON.stringify(AGENT_MODE_RULES)};\nconst AGENT_ACCOUNTS = ${JSON.stringify(AGENT_ACCOUNTS)};\nconst matchAgentMode = ${matchAgentMode.toString()};\nconst AGENT_SYSTEM_RULES = ${JSON.stringify(AGENT_SYSTEM_RULES)};\nconst startedWithSystem = ${startedWithSystem.toString()};\nconst validAgentAccount = ${validAgentAccount.toString()};\nconst agentLaunch = ${agentLaunch.toString()};\nconst PROGRAM_AGENTS = ${JSON.stringify(PROGRAM_AGENTS)};\nconst KNOWN_PROGRAMS = ${JSON.stringify(KNOWN_PROGRAMS)};\nconst matchAgentProcess = ${matchAgentProcess.toString()};\nconst scriptInterpreter = ${scriptInterpreter.toString()};\nconst normalizeEffectiveModel = ${normalizeEffectiveModel.toString()};\nconst modelSelection = ${modelSelection.toString()};\nconst foregroundModelSelection = ${foregroundModelSelection.toString()};\nconst environmentValue = ${environmentValue.toString()};\nconst processModelSelectors = ${processModelSelectors.toString()};\nconst settingsModelSelection = ${settingsModelSelection.toString()};\nconst settingsFileSelection = ${settingsFileSelection.toString()};\nconst accountDirectory = ${accountDirectory.toString()};\nconst configuredModelSelection = ${configuredModelSelection.toString()};\nconst processMetadata = ${processMetadata.toString()};\nconst processAgentCommand = ${processAgentCommand.toString()};\nconst agentSessionState = ${agentSessionState.toString()};\nconst withAgentSession = ${withAgentSession.toString()};\nconst verifiedClaudeSession = ${verifiedClaudeSession.toString()};\nconst linuxStartTicks = ${linuxStartTicks.toString()};\nconst readClaudeSessionFile = ${readClaudeSessionFile.toString()};\nconst processStartTimes = ${processStartTimes.toString()};\nconst activityMetadata = ${activityMetadata.toString()};\nconst detectSessionActivity = ${detectSessionActivity.toString()};\nconst interpreterEntrypoint = ${interpreterEntrypoint.toString()};\nconst MAC_PROCESS_SELECTORS_SCRIPT = ${JSON.stringify(MAC_PROCESS_SELECTORS_SCRIPT)};\nconst applyProcessSelectors = ${applyProcessSelectors.toString()};\nconst macProcessSelectors = ${macProcessSelectors.toString()};\nconst parseProcessRows = ${parseProcessRows.toString()};\nconst processSnapshotComplete = ${processSnapshotComplete.toString()};\nconst probeSessionSnapshot = ${probeSessionSnapshot.toString()};\n(${probeSessionActivity.toString()})([]).then((rows) => process.stdout.write(JSON.stringify(rows))).catch(() => process.stdout.write("[]"));`;
