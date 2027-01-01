import { execFile } from "node:child_process";
import { remoteShell } from "./remote-shell.js";
import { SSH_TOKEN, shQuote, deviceEnv } from "./shell.js";
import { tmuxArgs } from "./tmux-client.js";
import { normalizeSessionName } from "./session-name.js";
import { sessionAgentCommand } from "./session-agents.js";
import { AGENT_INSTALL_SETUP, deviceSetupCommand } from "./device-setup.js";
import {
  COPY_SETUP_SCRIPT, DEFAULT_COPY_PATTERNS, MAIN_CONFIG_SH, WORKTREE_SETUP_LIMITS,
  parseCopyOutput, readSetupSections, scriptSections, setupApproved, setupCommandLine,
} from "./worktree-setup.js";
import { validBranchName } from "./worktree-land.js";
import { fitsTypedLine, typedFileScript } from "./typed-command.js";

export const SESSION_CREATE_TARGET = String.raw`
import json, os, re, stat, subprocess, sys
request = json.load(sys.stdin)
def fail(message, status=400):
    json.dump({'error': message, 'status': status}, sys.stdout)
    sys.exit(0)
args = ['tmux', *request['tmuxOptions'], 'new-session', '-d', '-P', '-F', '#{session_id}:#{window_id}', '-s', request['name'], '-e', 'OPENTUI_NOTIFICATION_PROTOCOL=osc777']
cwd = os.path.expanduser(request.get('cwd') or '~')
if not os.path.isabs(cwd) or not os.path.isdir(cwd):
    fail('Choose an existing absolute working directory on the selected device.')
args += ['-c', cwd]
if request.get('replace'):
    # Without a command tmux would run the pane's last one again, which may be the agent itself.
    try:
        shell = subprocess.run(['tmux', *request['tmuxOptions'], 'show-options', '-gv', 'default-shell'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=4).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        shell = ''
    if not os.path.isabs(shell):
        fail('The terminal service is unavailable on the selected device.', 503)
    args = ['tmux', *request['tmuxOptions'], 'respawn-pane', '-k', '-t', '=' + request['name'] + ':', '-c', cwd]
elif request.get('size'):
    args += ['-x', str(int(request['size'][0])), '-y', str(int(request['size'][1]))]
account = request.get('account')
if account:
    home = os.path.realpath(os.path.expanduser('~'))
    directory = os.path.expanduser(account['dir'])
    try:
        metadata = os.lstat(directory)
        canonical = os.path.realpath(directory)
        name = os.path.basename(canonical)
        provider = account['provider']
        if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or os.path.dirname(canonical) != home:
            fail('Choose an existing account owned by the selected device user.')
        if not re.fullmatch(r'\.' + provider + r'(?:-[^/]+)?', name):
            fail('Account directory does not match the selected provider.')
        available = os.path.isfile(os.path.join(canonical, 'auth.json')) if provider == 'codex' else (os.path.isfile(os.path.join(canonical, '.credentials.json')) or os.path.isdir(os.path.join(canonical, 'projects')))
        if not available:
            fail('The selected account is not configured on this device.')
        key = 'CODEX_HOME' if provider == 'codex' else 'CLAUDE_CONFIG_DIR'
        args += ['-e', key + '=' + canonical]
    except OSError:
        fail('The selected account is unavailable on this device.')
if request.get('replace'):
    args += [shell, '-l']
created_session = None
try:
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=8)
    if result.returncode != 0:
        fail('Could not create the session. Check the terminal service and choose an unused name.', 503)
    if request.get('replace'):
        json.dump({'ok': True}, sys.stdout)
        sys.exit(0)
    identity = re.fullmatch(r'(\$[0-9]+):(@[0-9]+)', result.stdout.strip())
    if not identity:
        fail('Invalid terminal session response.', 503)
    created_session, window = identity.groups()
    # Native notifications pass through only the newly created terminal window.
    subprocess.run(['tmux', *request['tmuxOptions'], 'set-option', '-w', '-t', window, 'allow-passthrough', 'on'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3, check=True)
except (OSError, subprocess.TimeoutExpired, subprocess.CalledProcessError):
    if created_session:
        try:
            subprocess.run(['tmux', *request['tmuxOptions'], 'kill-session', '-t', created_session], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            pass
    fail('The terminal service is unavailable on the selected device.', 503)
json.dump({'ok': True}, sys.stdout)
`;

// Types the agent's command into the new session's shell and presses Enter.
// tmux buffers the keys until the login shell reads them, so the agent starts in
// the session's working directory with the user's own PATH and environment, and
// the shell stays open there after the agent exits. A long one (a starting
// prompt) is typed by way of a file: see typed-command.js.
function startSessionAgent(host, name, command, tmuxOptions, run) {
  const target = `=${name}:`;
  const long = !fitsTypedLine(command);
  const options = host ? ["-u"] : tmuxOptions;
  const typed = ["tmux", ...options, "send-keys", "-t", target, "-l", command, ";", "send-keys", "-t", target, "Enter"];
  const [file, args] = host
    ? ["ssh", [...SSH_OPTIONS, host, long ? remoteShell(typedFileScript(options), [target]) : remoteShell(`exec ${typed.map(shQuote).join(" ")}`)]]
    : long ? ["/bin/sh", ["-c", typedFileScript(options), "pzza-command", target]] : [typed[0], typed.slice(1)];
  return new Promise(resolve => {
    const child = run(file, args, { timeout: 8000, maxBuffer: 16384, env: deviceEnv(host) }, error => resolve(!error));
    if (!long) return;
    child.stdin?.on("error", () => {});
    child.stdin?.end(command);
  });
}

const SSH_OPTIONS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "ConnectionAttempts=1", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no", "--"];

// Whether a session with this name runs on the device already, asked once a
// session could not be created, to say so instead of a general reason.
function sessionRuns(host, name, tmuxOptions, run) {
  const command = ["tmux", ...tmuxOptions, "has-session", "-t", `=${name}`];
  const [file, args] = host ? ["ssh", [...SSH_OPTIONS, host, remoteShell(`exec ${command.map(shQuote).join(" ")}`)]] : [command[0], command.slice(1)];
  return new Promise(resolve => { run(file, args, { timeout: 5000, maxBuffer: 16384, env: deviceEnv(host) }, error => resolve(!error)); });
}

// Whether an agent's account folder is a signed-in account of the device's
// user, checked before the session is created: an agent started with a missing
// one would open a new, empty account. $1 is the folder; the last test is the
// same one account discovery uses (accounts.js).
export const ACCOUNT_CHECK_SCRIPT = String.raw`[ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] || exit 3
[ -f "$1/.credentials.json" ] || [ -d "$1/projects" ] || [ -f "$1/auth.json" ] || exit 3`;

function checkAgentAccount(host, account, run) {
  const [file, args] = host
    ? ["ssh", [...SSH_OPTIONS, host, remoteShell(ACCOUNT_CHECK_SCRIPT, [account])]]
    : ["/bin/sh", ["-c", ACCOUNT_CHECK_SCRIPT, "pzza-account", account]];
  return new Promise((resolve, reject) => {
    run(file, args, { timeout: 8000, maxBuffer: 16384, env: deviceEnv(host) }, error => {
      if (!error) return resolve();
      const [message, status] = error.code === 3 ? ["The selected account is not configured on this device.", 400]
        : ["Cannot reach the selected device to check the account.", 503];
      reject(Object.assign(new Error(message), { status }));
    });
  });
}

// Gives a session its own git worktree next to the repository
// (<repo>.worktrees/<slug>) on a new branch pzza/<slug>, so parallel agents in
// one repository never edit the same checkout. Paths and the slug are
// positional arguments, never part of the script text. An optional third
// argument names a local base branch to start from (refs/heads/ is spelled
// out so a tag of the same name never wins); it is recorded as
// branch.pzza/<slug>.pzzabase, which pull requests and merges then target.
// After the path it prints the main checkout and its worktree setup file (see
// worktree-setup.js).
export const WORKTREE_SCRIPT = String.raw`top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || exit 3
dir="$(dirname "$top")/$(basename "$top").worktrees/$2"
[ -e "$dir" ] && exit 4
if [ -n "$3" ]; then
  git -C "$top" show-ref --verify -q "refs/heads/$3" 2>/dev/null || exit 6
  git -C "$top" worktree add -q -b "pzza/$2" "$dir" "refs/heads/$3" >/dev/null 2>&1 || exit 5
  git -C "$top" config "branch.pzza/$2.pzzabase" "$3" >/dev/null 2>&1
else
  git -C "$top" worktree add -q -b "pzza/$2" "$dir" >/dev/null 2>&1 || exit 5
fi
printf '%s\n' "$dir"
` + MAIN_CONFIG_SH;

// Takes back a worktree made for a session that was then not created: nothing
// ever ran in it, and its branch has no commit of its own.
const WORKTREE_UNDO_SCRIPT = String.raw`top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || exit 3
git -C "$top" worktree remove --force "$2" >/dev/null 2>&1 || exit 5
git -C "$top" branch -q -D "pzza/$3" >/dev/null 2>&1
rmdir "$(dirname "$2")" 2>/dev/null
exit 0`;

function undoWorktree(host, cwd, dir, slug, run) {
  const [file, args] = host
    ? ["ssh", [...SSH_OPTIONS, host, remoteShell(WORKTREE_UNDO_SCRIPT, [cwd, dir, slug])]]
    : ["/bin/sh", ["-c", WORKTREE_UNDO_SCRIPT, "pzza-worktree", cwd, dir, slug]];
  // What could not be taken back stays; why the session failed is what counts.
  return new Promise(resolve => { run(file, args, { timeout: 20000, maxBuffer: 16384, env: deviceEnv(host) }, () => resolve()); });
}

export function worktreeSlug(name) {
  return name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").replace(/^-+|-+$/g, "").slice(0, 60);
}

function createWorktree(host, cwd, slug, base, run) {
  const scriptArgs = [cwd, slug, ...(base ? [base] : [])];
  const [file, args] = host
    ? ["ssh", [...SSH_OPTIONS, host, remoteShell(WORKTREE_SCRIPT, scriptArgs)]]
    : ["/bin/sh", ["-c", WORKTREE_SCRIPT, "pzza-worktree", ...scriptArgs]];
  const failures = {
    3: ["The chosen folder is not inside a git repository.", 400],
    4: ["A worktree for this session name already exists. Choose another name.", 400],
    5: [`git could not create the worktree. The branch pzza/${slug} may already exist.`, 400],
    6: [`The base branch ${base} does not exist in this repository.`, 400],
  };
  return new Promise((resolve, reject) => {
    run(file, args, { timeout: 20000, maxBuffer: WORKTREE_SETUP_LIMITS.configBytes + 16384, env: deviceEnv(host) }, (error, output) => {
      const [message, status] = error ? failures[error.code] ?? ["Cannot reach the selected device to create the worktree.", 503] : [];
      if (message) return reject(Object.assign(new Error(message), { status }));
      const text = String(output);
      const records = text.indexOf("\u001e");
      const dir = (records < 0 ? text : text.slice(0, records)).trim();
      if (!dir.startsWith("/") || dir.length > 4096 || /[\x00-\x1f\x7f]/.test(dir)) return reject(Object.assign(new Error("Invalid worktree response."), { status: 502 }));
      // Without the main checkout there is nothing to set up from.
      resolve({ dir, setup: records < 0 ? null : readSetupSections(scriptSections(text.slice(records))) });
    });
  });
}

// Copies the configured files from the main checkout into the new worktree
// and decides which setup commands may run. Never rejects: the worktree
// already exists, so a setup problem is reported with the session instead.
async function prepareWorktree(host, dir, setup, run, approvals) {
  if (!setup) return null;
  if (!setup.config) return { copied: [], skipped: [], run: [], unapproved: false, error: setup.error };
  const { copy, run: commands } = setup.config;
  const patterns = copy ?? DEFAULT_COPY_PATTERNS;
  let copied = { copied: [], skipped: [] }, error = null;
  if (patterns.length) {
    const scriptArgs = [setup.main, dir, copy === null ? "ignored" : "untracked", ...patterns];
    const [file, args] = host
      ? ["ssh", [...SSH_OPTIONS, host, remoteShell(COPY_SETUP_SCRIPT, scriptArgs)]]
      : ["/bin/sh", ["-c", COPY_SETUP_SCRIPT, "pzza-worktree-setup", ...scriptArgs]];
    copied = await new Promise(resolve => {
      run(file, args, { timeout: WORKTREE_SETUP_LIMITS.copyMs, maxBuffer: WORKTREE_SETUP_LIMITS.buffer, env: deviceEnv(host) }, (failure, output) => {
        if (failure) { error = "Could not copy the setup files into the worktree."; resolve({ copied: [], skipped: [] }); }
        else resolve(parseCopyOutput(String(output)));
      });
    });
  }
  const approved = await setupApproved(host, setup.main, commands, approvals).catch(() => false);
  return { copied: copied.copied, skipped: copied.skipped, run: approved ? commands : [], unapproved: !approved, error };
}

/**
 * `size` is the columns and rows of its pane until a terminal shows it. With
 * `replace` the session of that name is kept, with the terminals that show it,
 * and only what runs in it is ended and started anew.
 */
export async function createDeviceSession(body, run = execFile, approvals = {}, { size = null, replace = false } = {}) {
  const invalid = message => Promise.reject(Object.assign(new Error(message), { status: 400 }));
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["name", "cwd", "account", "host", "agent", "worktree", "base", "deviceSetup", "deviceSetupConnection"].includes(key))) return invalid("Invalid session request.");
  if (body.worktree !== undefined && typeof body.worktree !== "boolean") return invalid("Invalid worktree choice.");
  if (body.base !== undefined && (body.worktree !== true || !validBranchName(body.base))) return invalid("Choose an existing local branch as the base of a new worktree.");
  if (body.worktree && (typeof body.cwd !== "string" || !body.cwd.startsWith("/"))) return invalid("Choose a folder inside a git repository to create a worktree.");
  let name;
  try { name = normalizeSessionName(body.name); } catch (error) { return invalid(error.message); }
  let agentCommand;
  if (body.agent !== undefined) {
    // A `session` id is checked against the agent's id shape by the catalog.
    try { agentCommand = sessionAgentCommand(body.agent); } catch (error) { return invalid(error.message); }
    // A reopened conversation belongs to the folder it ran in, never a new worktree.
    if (body.agent.session !== undefined && body.worktree) return invalid("Reopen a conversation in its own folder, not in a new worktree.");
  }
  // A device setup (install git, sign in to GitHub, install the agent on a
  // device being added when sudo there needs a password) is a fixed command from
  // device-setup.js, typed into a plain terminal of its own.
  let setupCommand;
  if (body.deviceSetupConnection !== undefined && body.deviceSetup === undefined) return invalid("Invalid session request.");
  if (body.deviceSetup !== undefined) {
    if (body.agent !== undefined || body.worktree) return invalid("A device setup runs in a plain terminal of its own.");
    try { setupCommand = deviceSetupCommand(body.deviceSetup, body.deviceSetupConnection); } catch (error) { return invalid(error.message); }
  }
  if (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host)))) return invalid("Invalid session device.");
  if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(body.cwd) || (body.cwd && !body.cwd.startsWith("/") && body.cwd !== "~" && !body.cwd.startsWith("~/")))) return invalid("Choose an absolute or home-relative working directory.");
  if (body.account !== undefined && (!body.account || typeof body.account !== "object" || Array.isArray(body.account) || Object.keys(body.account).some(key => !["provider", "dir"].includes(key)) || !["claude", "codex"].includes(body.account.provider) || typeof body.account.dir !== "string" || !body.account.dir.startsWith("/") || body.account.dir.length > 4096 || /[\x00-\x1f\x7f]/.test(body.account.dir))) return invalid("Choose a supported provider and its absolute account directory.");
  const host = body.host ?? "";
  // It connects to the new device with this machine's ssh keys, so it never opens elsewhere.
  if (body.deviceSetup === AGENT_INSTALL_SETUP && host) return invalid("The agent install runs on this device.");
  const slug = body.worktree ? worktreeSlug(name) : "";
  if (body.worktree && !slug) return invalid("Use letters or numbers in the session name to name its worktree.");
  if (body.agent?.account !== undefined) await checkAgentAccount(host, body.agent.account, run);
  const worktree = body.worktree ? await createWorktree(host, body.cwd, slug, body.base, run) : null;
  const cwd = worktree ? worktree.dir : body.cwd;
  const setup = worktree ? await prepareWorktree(host, worktree.dir, worktree.setup, run, approvals) : null;
  // Approved setup commands run first, in the terminal, and the agent after them.
  const startCommand = setup?.run.length ? setupCommandLine(setup.run, agentCommand) : agentCommand ?? setupCommand;
  const tmuxOptions = host ? [] : tmuxArgs([]);
  const args = host ? [...SSH_OPTIONS, host, remoteShell(`exec python3 -c ${shQuote(SESSION_CREATE_TARGET)}`)] : ["-c", SESSION_CREATE_TARGET];
  const created = worktree ? { ok: true, host, name, cwd, ...(setup ? { setup } : {}) } : { ok: true, host, name };
  return new Promise((resolve, reject) => {
    const child = run(host ? "ssh" : "python3", args, { timeout: 14000, maxBuffer: 16384, env: deviceEnv(host) }, (error, output) => {
      if (error) return reject(Object.assign(new Error("Cannot reach the selected device. Trusted SSH, Python 3 and tmux are required."), { status: 503 }));
      let result;
      try { result = JSON.parse(output); } catch { return reject(Object.assign(new Error("Invalid session creation response."), { status: 502 })); }
      if (!result || typeof result !== "object" || Array.isArray(result)) return reject(Object.assign(new Error("Invalid session creation response."), { status: 502 }));
      if (result.ok !== true) {
        return void (async () => {
          const taken = result.status !== 400 && !replace && await sessionRuns(host, name, tmuxOptions, run);
          const failure = result.status === 400 ? Object.assign(new Error(result.error), { status: 400 })
            : taken ? Object.assign(new Error(`A session named ${name} already runs on this device. Choose another name.`), { status: 409 })
            : Object.assign(new Error("Could not create the session on this device. Check its terminal service."), { status: 503 });
          if (worktree) await undoWorktree(host, body.cwd, worktree.dir, slug, run);
          reject(failure);
        })();
      }
      if (!startCommand) return resolve(created);
      // The session already exists, so a failed launch is reported, not thrown.
      void startSessionAgent(host, name, startCommand, tmuxOptions, run).then(started => resolve({
        ...created, ...(agentCommand ? { agentStarted: started } : {}), ...(setupCommand ? { deviceSetupStarted: started } : {}), ...(setup?.run.length ? { setupStarted: started } : {}),
      }));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ name, cwd, account: body.account, tmuxOptions, ...(size ? { size } : {}), ...(replace ? { replace } : {}) }));
  });
}
