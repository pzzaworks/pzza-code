import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeviceSession } from "../lib/session-create.js";
import { remoteScript } from "./fixtures/remote-script.js";
import { shQuote } from "../lib/shell.js";
import { SESSION_NAME_MAX_LENGTH } from "../lib/session-name.js";
import { SESSION_AGENTS, agentCanAutoResume, agentModeRules, matchAgentMode, sessionAgent, sessionAgentCommand, sessionAgentResumeAllowlist, sessionAgentResumeCommand, validAgentAccount } from "../lib/session-agents.js";
import { validateAppCommand } from "../lib/app-control-schema.js";
import { DEVICE_SETUP_IDS, deviceSetupCommand } from "../lib/device-setup.js";
const exec = promisify(execFile);

test("session creation rejects invalid targets, malformed accounts and extra inputs before executing", async () => {
  let called = false;
  const run = () => { called = true; throw new Error("Unexpected process"); };
  for (const body of [null, [], { name: "bad:name" }, { name: "valid", host: "-oProxyCommand=bad" }, { name: "valid", cwd: "relative" }, { name: "valid", account: { provider: "other", dir: "/account" } }, { name: "valid", account: { provider: "codex", dir: "/account", extra: true } }, { name: "valid", extra: true }]) {
    await assert.rejects(createDeviceSession(body, run), { status: 400 });
  }
  assert.equal(called, false);
});

test("session names enforce the character limit and reject unsafe characters before executing", async () => {
  const run = () => { throw new Error("Unexpected process"); };
  for (const name of ["", "   ", "x".repeat(SESSION_NAME_MAX_LENGTH + 1), "tab\tname", "line\nname", "name\n", "name\r", "name\0", "a:b", "a.b", "$(touch bad)", "semi;colon"]) {
    await assert.rejects(createDeviceSession({ name }, run), { status: 400 });
  }
  await assert.rejects(createDeviceSession({ name: "x".repeat(SESSION_NAME_MAX_LENGTH + 1) }, run), /at most 128 characters/);
  for (const name of ["My project notes", "x".repeat(SESSION_NAME_MAX_LENGTH)]) {
    assert.equal(validateAppCommand("create_session", { name, deviceId: "this-mac" }).name, name);
    assert.equal(validateAppCommand("open_session", { session: name, cwd: "/tmp" }).session, name);
  }
  assert.throws(() => validateAppCommand("create_session", { name: "x".repeat(SESSION_NAME_MAX_LENGTH + 1), deviceId: "this-mac" }));
});

test("remote session requests use explicit trusted SSH and never carry the local tmux socket", async () => {
  const prior = process.env.PZZA_TMUX_SOCKET;
  process.env.PZZA_TMUX_SOCKET = "/tmp/local-session-service";
  try {
    let request;
    const result = await createDeviceSession({ name: "  remote work  ", host: "devbox", cwd: "/home/user/project" }, (command, args, options, callback) => {
      assert.equal(command, "ssh");
      assert.ok(args.includes("StrictHostKeyChecking=yes"));
      assert.equal(args.at(-2), "devbox");
      assert.equal(options.env.PZZA_TMUX_SOCKET, undefined);
      assert.ok(!args.at(-1).includes("/tmp/local-session-service"));
      return { stdin: { on() {}, end(data) { request = JSON.parse(data); callback(null, JSON.stringify({ ok: true })); } } };
    });
    assert.deepEqual(request.tmuxOptions, []);
    assert.equal(request.name, "remote work");
    assert.equal(result.name, "remote work");
    assert.equal(result.host, "devbox");
  } finally { if (prior === undefined) delete process.env.PZZA_TMUX_SOCKET; else process.env.PZZA_TMUX_SOCKET = prior; }
});

test("creation binds only an actual account on the destination and preserves literal working directories", { timeout: 15000 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pzza-session-create-"));
  const socket = path.join(home, "tmux");
  const cwd = path.join(home, "folder ' $(literal)");
  await fs.mkdir(cwd);
  await fs.mkdir(path.join(home, ".codex"));
  await fs.writeFile(path.join(home, ".codex/auth.json"), "{}");
  const tmux = args => exec("tmux", ["-S", socket, ...args], { timeout: 5000 });
  t.after(async () => { await tmux(["kill-server"]).catch(() => {}); await fs.rm(home, { recursive: true, force: true }); });
  await tmux(["-f", "/dev/null", "new-session", "-d", "-s", "anchor", "exec sleep 30"]);
  await tmux(["set-option", "-g", "default-shell", "/bin/sh"]);
  const environment = { ...process.env, HOME: home, PZZA_TMUX_SOCKET: socket };
  const run = (command, args, options, callback) => execFile(command, args, { ...options, env: environment }, callback);
  const previous = process.env.PZZA_TMUX_SOCKET;
  process.env.PZZA_TMUX_SOCKET = socket;
  try {
    const boundaryName = "x".repeat(SESSION_NAME_MAX_LENGTH);
    await createDeviceSession({ name: boundaryName, cwd }, run);
    await tmux(["has-session", "-t", `=${boundaryName}`]);
    await createDeviceSession({ name: "account work", cwd, account: { provider: "codex", dir: path.join(home, ".codex") } }, run);
    assert.equal((await tmux(["show-environment", "-t", "=account work", "OPENTUI_NOTIFICATION_PROTOCOL"])).stdout.trim(), "OPENTUI_NOTIFICATION_PROTOCOL=osc777");
    assert.equal((await tmux(["show-options", "-wv", "-t", "=account work:", "allow-passthrough"])).stdout.trim(), "on");
    assert.equal((await tmux(["show-options", "-wAv", "-t", "=anchor:", "allow-passthrough"])).stdout.trim(), "off");
    const result = await tmux(["show-environment", "-t", "=account work", "CODEX_HOME"]);
    assert.equal(result.stdout.trim(), `CODEX_HOME=${await fs.realpath(path.join(home, ".codex"))}`);
    const report = path.join(home, "working-directory.txt");
    await tmux(["send-keys", "-t", "=account work:", "-l", `pwd > ${shQuote(report)}; tmux -S ${shQuote(socket)} wait-for -S cwd-ready`]);
    await tmux(["send-keys", "-t", "=account work:", "Enter"]);
    await tmux(["wait-for", "cwd-ready"]);
    assert.equal(await fs.realpath((await fs.readFile(report, "utf8")).trim()), await fs.realpath(cwd));
    await assert.rejects(createDeviceSession({ name: "missing-account", account: { provider: "codex", dir: path.join(home, ".codex-missing") } }, run), { status: 400 });
    await fs.symlink(path.join(home, ".codex"), path.join(home, ".codex-link"));
    await assert.rejects(createDeviceSession({ name: "linked-account", account: { provider: "codex", dir: path.join(home, ".codex-link") } }, run), { status: 400 });
    await assert.rejects(tmux(["has-session", "-t", "=missing-account"]));
    await assert.rejects(tmux(["has-session", "-t", "=linked-account"]));
    // Replacing keeps the session and ends what ran in it, also when that was the pane's own command.
    await tmux(["new-session", "-d", "-s", "kept", "exec sleep 30"]);
    const read = async (format) => (await tmux(["display-message", "-p", "-t", "=kept:", format])).stdout.trim();
    const before = await read("#{session_id}:#{pane_id}");
    assert.equal(await read("#{pane_current_command}"), "sleep");
    assert.equal((await createDeviceSession({ name: "kept", cwd: home }, undefined, undefined, { replace: true })).ok, true);
    assert.equal(await read("#{session_id}:#{pane_id}"), before);
    assert.equal(await read("#{pane_start_command}"), "/bin/sh -l", "a fresh shell, never the last command again");
    await assert.rejects(createDeviceSession({ name: "never there", cwd: home }, undefined, undefined, { replace: true }));
  } finally { if (previous === undefined) delete process.env.PZZA_TMUX_SOCKET; else process.env.PZZA_TMUX_SOCKET = previous; }
});

test("agent launches accept only catalog agents and modes before executing", async () => {
  let called = false;
  const run = () => { called = true; throw new Error("Unexpected process"); };
  for (const agent of [null, "claude", { id: "claude" }, { id: "claude", mode: "yolo" }, { id: "bash", mode: "default" }, { id: "codex", mode: "default", args: "--x" }, { id: "claude; rm -rf ~", mode: "default" }]) {
    await assert.rejects(createDeviceSession({ name: "valid", agent }, run), { status: 400 });
  }
  // A prompt that could press keys in the terminal is refused before anything runs.
  await assert.rejects(createDeviceSession({ name: "valid", agent: { id: "claude", mode: "default", prompt: "x\u001b[A" } }, run),
    { status: 400, message: "The starting prompt has characters that cannot be typed." });
  assert.equal(called, false);
  assert.equal(sessionAgentCommand({ id: "claude", mode: "bypass" }), "claude --dangerously-skip-permissions");
  assert.equal(sessionAgentCommand({ id: "codex", mode: "default" }), "codex --sandbox workspace-write --ask-for-approval on-request");
  assert.equal(sessionAgentCommand({ id: "opencode", mode: "default" }), "env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"build\",\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent build \"$@\"' opencode");
  // Safe defaults ask, whatever the CLI itself starts in.
  assert.equal(sessionAgentCommand({ id: "claude", mode: "default" }), "claude --permission-mode manual");
  assert.equal(sessionAgentCommand({ id: "codex", mode: "readOnly" }), "codex --sandbox read-only --ask-for-approval on-request");
});

test("a created session types the agent command into its own tmux target, locally and over SSH", async () => {
  const prior = process.env.PZZA_TMUX_SOCKET;
  process.env.PZZA_TMUX_SOCKET = "/tmp/local-session-service";
  try {
    const calls = [];
    const run = (command, args, options, callback) => {
      calls.push({ command, args });
      if (calls.length === 1) return { stdin: { on() {}, end() { callback(null, JSON.stringify({ ok: true })); } } };
      callback(null, "");
      return { stdin: null };
    };
    const local = await createDeviceSession({ name: "my work", cwd: "/tmp", agent: { id: "claude", mode: "plan" } }, run);
    assert.equal(local.agentStarted, true);
    assert.deepEqual(calls[1], { command: "tmux", args: ["-N", "-S", "/tmp/local-session-service", "send-keys", "-t", "=my work:", "-l", "claude --permission-mode plan", ";", "send-keys", "-t", "=my work:", "Enter"] });
    calls.length = 0;
    const remote = await createDeviceSession({ name: "remote", host: "devbox", agent: { id: "codex", mode: "default" } }, run);
    assert.equal(remote.agentStarted, true);
    assert.equal(calls[1].command, "ssh");
    assert.ok(calls[1].args.includes("StrictHostKeyChecking=yes"));
    assert.equal(remoteScript(calls[1].args.at(-1)), "set --\nPATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin\"\nexec 'tmux' '-u' 'send-keys' '-t' '=remote:' '-l' 'codex --sandbox workspace-write --ask-for-approval on-request' ';' 'send-keys' '-t' '=remote:' 'Enter'");
    assert.ok(!calls[1].args.at(-1).includes("/tmp/local-session-service"));
    const failed = await createDeviceSession({ name: "remote", host: "devbox", agent: { id: "codex", mode: "default" } }, (command, args, options, callback) => {
      if (command === "ssh" && args.at(-1).includes("python3")) return { stdin: { on() {}, end() { callback(null, JSON.stringify({ ok: true })); } } };
      callback(new Error("tmux failed"));
      return { stdin: null };
    });
    assert.deepEqual(failed, { ok: true, host: "devbox", name: "remote", agentStarted: false });
  } finally { if (prior === undefined) delete process.env.PZZA_TMUX_SOCKET; else process.env.PZZA_TMUX_SOCKET = prior; }
});

test("an agent's account goes on its command line only, checked on the device before anything is created", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pzza-agent-account-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const account = path.join(home, ".claude-work");
  const calls = [];
  const requests = [];
  const run = (command, args, options, callback) => {
    calls.push(args);
    // The account check runs for real; creating the session does not.
    if (command === "/bin/sh") return execFile(command, args, options, callback);
    if (command === "python3") return { stdin: { on() {}, end(text) { requests.push(JSON.parse(text)); callback(null, JSON.stringify({ ok: true })); } } };
    callback(null, "");
    return { stdin: null };
  };
  const create = () => createDeviceSession({ name: "work", cwd: "/tmp", agent: { id: "claude", mode: "plan", account } }, run);
  await assert.rejects(create(), { status: 400, message: "The selected account is not configured on this device." });
  await fs.mkdir(account);
  await assert.rejects(create(), { status: 400 }, "an empty folder is not an account");
  assert.equal(requests.length, 0);
  await fs.mkdir(path.join(account, "projects"));
  assert.equal((await create()).agentStarted, true);
  // Nothing is bound to the session, so what is typed into it later keeps its own account.
  assert.equal(requests[0].account, undefined);
  assert.ok(calls.at(-1).includes(`env CLAUDE_CONFIG_DIR=${account} claude --permission-mode plan`));
});

test("agent commands add resume flags and a single quoted starting prompt", () => {
  assert.equal(sessionAgentCommand({ id: "claude", mode: "plan", resume: true, prompt: "fix the login bug" }), "claude -c --permission-mode plan 'fix the login bug'");
  assert.equal(sessionAgentCommand({ id: "codex", mode: "readOnly", resume: true }), "codex resume --last --sandbox read-only --ask-for-approval on-request");
  assert.equal(sessionAgentCommand({ id: "opencode", mode: "default", prompt: "it's $(whoami) `id`" }), "env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"build\",\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent build \"$@\"' opencode" + " --prompt 'it'\\''s $(whoami) `id`'");
  for (const prompt of ["", "   ", "x".repeat(4001), 42, "two\r\nlines", "x\u001b[A"]) {
    assert.throws(() => sessionAgentCommand({ id: "claude", mode: "default", prompt }));
  }
  assert.throws(() => sessionAgentCommand({ id: "claude", mode: "default", resume: "yes" }));
});

test("restarted terminals resume every folder-scoped catalog agent in its recorded mode", () => {
  assert.deepEqual(SESSION_AGENTS.slice(0, 3).map(agent => agent.id), ["claude", "codex", "opencode"]);
  for (const agent of SESSION_AGENTS) {
    if (!agentCanAutoResume(agent)) {
      // "Last conversation" reaches past this folder (or needs an id): never resumed by itself.
      assert.equal(sessionAgentResumeCommand(agent.id), null, agent.id);
      continue;
    }
    for (const mode of agent.modes) {
      const command = sessionAgentResumeCommand(agent.id, { id: agent.id, mode: mode.id });
      assert.equal(command, sessionAgentCommand({ id: agent.id, mode: mode.id, resume: true }, true));
      assert.ok(command.includes(agent.resume.args.join(" ")), agent.id);
    }
    // Detected without a record, or recorded as another agent: the default mode.
    const fallback = sessionAgentCommand({ id: agent.id, mode: agent.defaultMode, resume: true }, true);
    assert.equal(sessionAgentResumeCommand(agent.id), fallback);
    const other = SESSION_AGENTS.find(item => item.id !== agent.id);
    assert.equal(sessionAgentResumeCommand(agent.id, { id: other.id, mode: other.modes.at(-1).id }), fallback);
    assert.equal(sessionAgentResumeCommand(agent.id, { id: agent.id, mode: "unknown" }), fallback);
  }
  assert.equal(sessionAgentResumeCommand("claude"), "claude -c --permission-mode manual");
  assert.equal(sessionAgentResumeCommand("codex", { id: "codex", mode: "readOnly" }), "codex resume --last --sandbox read-only --ask-for-approval on-request");
  assert.throws(() => sessionAgentResumeCommand("bash"));
});

test("resumed agents keep the account folder and mode their process was started with", () => {
  const claude = sessionAgent("claude");
  // `pz` as a shell function: CLAUDE_CONFIG_DIR="$HOME/.claude-pz" claude --dangerously-skip-permissions
  assert.equal(sessionAgentResumeCommand("claude", { id: "claude", mode: "bypass", account: "/Users/dev/.claude-pz" }),
    "env CLAUDE_CONFIG_DIR=/Users/dev/.claude-pz claude -c --dangerously-skip-permissions");
  assert.equal(sessionAgentResumeCommand("claude", { id: "claude", mode: "", account: "/Users/dev/.claude" }),
    "env CLAUDE_CONFIG_DIR=/Users/dev/.claude claude -c --permission-mode manual");
  // An account the agent cannot be started with is never typed.
  for (const account of ["/Users/dev/other", "relative/.claude-x", "/Users/dev/.claude-", "/Users/dev/../x/.claude-y", "/Users/dev/.claude-$(id)", "/Users/my dev/.claude-x", "/.claude-x", `/${"a".repeat(160)}/.claude-x`]) {
    assert.equal(validAgentAccount(claude, account), false, account);
    assert.equal(sessionAgentResumeCommand("claude", { id: "claude", mode: "bypass", account }), "claude -c --dangerously-skip-permissions", account);
    assert.throws(() => sessionAgentCommand({ id: "claude", mode: "default", account }), /account folder/);
  }
  // Agents without accounts never take one.
  assert.equal(validAgentAccount(sessionAgent("codex"), "/Users/dev/.claude-pz"), false);
  assert.equal(sessionAgentResumeCommand("codex", { id: "codex", mode: "readOnly", account: "/Users/dev/.claude-pz" }), "codex resume --last --sandbox read-only --ask-for-approval on-request");
  assert.ok(sessionAgentResumeAllowlist().filter(entry => entry.agent === "claude").every(entry => entry.account?.env === "CLAUDE_CONFIG_DIR"));
});

test("an agent's mode is read back from the flags its process was started with", () => {
  const claude = agentModeRules().claude;
  assert.equal(matchAgentMode(["claude", "--dangerously-skip-permissions"], claude), "bypass");
  assert.equal(matchAgentMode(["claude", "--permission-mode", "bypassPermissions"], claude), "bypass");
  assert.equal(matchAgentMode(["claude", "--permission-mode=bypassPermissions"], claude), "bypass");
  assert.equal(matchAgentMode(["claude", "--permission-mode", "manual"], claude), "default");
  assert.equal(matchAgentMode(["claude", "-c", "--permission-mode", "plan"], claude), "plan");
  assert.equal(matchAgentMode(["claude", "--permission-mode=acceptEdits"], claude), "acceptEdits");
  assert.equal(matchAgentMode(["node", "/x/cli.js", "--permission-mode", "auto"], claude), "auto");
  assert.equal(matchAgentMode(["claude"], claude), null, "plain claude runs its own default");
  assert.equal(matchAgentMode(["claude", "--permission-mode"], claude), null);
  assert.equal(matchAgentMode(["claude", "plan", "--permission-mode"], claude), null, "flags count only in order");
  assert.equal(matchAgentMode(null, claude), null);
  assert.equal(matchAgentMode(["codex", "--sandbox", "read-only", "--ask-for-approval", "on-request"], agentModeRules().codex), "readOnly");
});

test("worktree sessions create a sibling worktree on a new branch and start there", { timeout: 20000 }, async () => {
  const exec = promisify(execFile);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pzza-worktree-")));
  const repo = path.join(root, "app");
  await fs.mkdir(path.join(repo, "src"), { recursive: true });
  await exec("git", ["init", "-q", repo]);
  await exec("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  let request;
  const run = (command, args, options, callback) => {
    if (command === "/bin/sh") return execFile(command, args, options, callback);
    return { stdin: { on() {}, end(data) { request = JSON.parse(data); callback(null, JSON.stringify({ ok: true })); } } };
  };
  try {
    const result = await createDeviceSession({ name: "Fix Login", cwd: path.join(repo, "src"), worktree: true }, run);
    const expected = path.join(root, "app.worktrees", "fix-login");
    assert.equal(result.cwd, expected);
    assert.equal(request.cwd, expected);
    assert.equal((await exec("git", ["-C", expected, "branch", "--show-current"])).stdout.trim(), "pzza/fix-login");
    await assert.rejects(createDeviceSession({ name: "Fix Login", cwd: repo, worktree: true }, run), { status: 400, message: /already exists/ });
    await assert.rejects(createDeviceSession({ name: "Elsewhere", cwd: root, worktree: true }, run), { status: 400, message: /not inside a git repository/ });
    await assert.rejects(createDeviceSession({ name: "No folder", worktree: true }, run), { status: 400 });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("remote worktrees pass the folder and slug as quoted positional arguments", async () => {
  const calls = [];
  const run = (command, args, options, callback) => {
    calls.push(args.at(-1));
    if (calls.length === 1) { callback(null, "/srv/app.worktrees/api"); return { stdin: null }; }
    return { stdin: { on() {}, end() { callback(null, JSON.stringify({ ok: true })); } } };
  };
  const result = await createDeviceSession({ name: "api", host: "devbox", cwd: "/srv/app 'x'", worktree: true }, run);
  assert.equal(result.cwd, "/srv/app.worktrees/api");
  assert.ok(remoteScript(calls[0]).startsWith("set -- '/srv/app '\\''x'\\''' 'api'\n"));
});

test("a new session can reopen a past conversation by id, checked against the agent's id shape", async () => {
  const id = "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a41";
  assert.equal(validateAppCommand("create_session", { name: "resume", deviceId: "this-mac", agent: { id: "claude", mode: "default", session: id } }).agent.session, id);
  assert.throws(() => validateAppCommand("create_session", { name: "resume", deviceId: "this-mac", agent: { id: "claude", mode: "default", session: "a\nb" } }));
  assert.throws(() => validateAppCommand("create_session", { name: "resume", deviceId: "this-mac", agent: { id: "claude", mode: "default", session: "x".repeat(129) } }));
  let called = false;
  const refuse = () => { called = true; throw new Error("Unexpected process"); };
  for (const agent of [{ id: "claude", mode: "default", session: "$(id)" }, { id: "claude", mode: "default", session: "-x" }, { id: "droid", mode: sessionAgent("droid").defaultMode, session: id },
    { id: "claude", mode: "default", session: id, prompt: "fix it" }]) {
    await assert.rejects(createDeviceSession({ name: "resume", cwd: "/tmp", agent }, refuse), { status: 400 });
  }
  await assert.rejects(createDeviceSession({ name: "resume", cwd: "/tmp", worktree: true, agent: { id: "claude", mode: "default", session: id } }, refuse), /own folder/);
  assert.equal(called, false);
  const prior = process.env.PZZA_TMUX_SOCKET;
  process.env.PZZA_TMUX_SOCKET = "/tmp/local-session-service";
  try {
    const calls = [];
    const run = (command, args, options, callback) => {
      calls.push({ command, args });
      if (calls.length === 1) return { stdin: { on() {}, end() { callback(null, JSON.stringify({ ok: true })); } } };
      callback(null, "");
      return { stdin: null };
    };
    const created = await createDeviceSession({ name: "resume", cwd: "/tmp", agent: { id: "claude", mode: "plan", session: id } }, run);
    assert.equal(created.agentStarted, true);
    assert.ok(calls[1].args.includes(`claude --resume ${id} --permission-mode plan`));
  } finally { if (prior === undefined) delete process.env.PZZA_TMUX_SOCKET; else process.env.PZZA_TMUX_SOCKET = prior; }
});

test("a device setup types only its fixed command into a plain new terminal", async () => {
  const reject = () => { throw new Error("Unexpected process"); };
  for (const body of [
    { name: "setup", deviceSetup: "rm -rf ~" },
    { name: "setup", deviceSetup: "__proto__" },
    { name: "setup", deviceSetup: ["github"] },
    { name: "setup", deviceSetup: "github", agent: { id: "claude", mode: "default" } },
    { name: "setup", deviceSetup: "git", worktree: true, cwd: "/tmp" },
  ]) await assert.rejects(createDeviceSession(body, reject), { status: 400 });
  const calls = [];
  const run = (command, args, options, callback) => {
    const call = { command, args };
    calls.push(call);
    return { stdin: { on() {}, end(text) { call.input = text; callback(null, JSON.stringify({ ok: true })); } } };
  };
  const created = await createDeviceSession({ name: "github-setup", host: "devbox", deviceSetup: "github" }, run);
  assert.deepEqual(created, { ok: true, host: "devbox", name: "github-setup", deviceSetupStarted: true });
  const typed = remoteScript(calls[1].args.at(-1));
  // Longer than a starting shell can be typed: it travels as a file's text, never on a command line.
  assert.ok(typed.includes("mktemp") && typed.startsWith(`set -- ${shQuote("=github-setup:")}\n`));
  assert.equal(calls[1].input, deviceSetupCommand("github"));
  assert.ok(!typed.includes(deviceSetupCommand("github").slice(0, 60)));
});

test("the agent install setup opens only on this device and reaches the new device over an interactive ssh", async () => {
  const reject = () => { throw new Error("Unexpected process"); };
  const result = "0123456789abcdef0123456789abcdef";
  const connection = { target: "dev@devbox", port: 2222, identity: "~/.ssh/devbox_ed25519", agentPort: 5191, serverHost: "source-box", result };
  const install = (extra) => ({ name: "setup", deviceSetup: "agent-install", deviceSetupConnection: { target: "devbox", result, ...extra } });
  for (const body of [
    // It uses this machine's ssh keys, so it never opens on another device.
    { name: "setup", host: "devbox", deviceSetup: "agent-install", deviceSetupConnection: connection },
    // A connection belongs to this setup only, and never comes alone.
    { name: "setup", deviceSetup: "git", deviceSetupConnection: connection },
    { name: "setup", deviceSetupConnection: connection },
    { name: "setup", deviceSetup: "agent-install" },
    install({ target: "-oProxyCommand=sh" }),
    install({ target: "devbox; rm -rf ~" }),
    install({ port: 0 }),
    install({ port: "22" }),
    install({ identity: "-oProxyCommand=sh" }),
    install({ identity: "/keys/it's" }),
    install({ identity: "/keys/a key" }),
    install({ agentPort: 70000 }),
    install({ serverHost: "" }),
    install({ serverHost: "box;id" }),
    // The run's id is what the dialog's install waits for: exactly 32 hex characters.
    install({ result: undefined }),
    install({ result: "ABCDEF" }),
    install({ result: `${result}"` }),
    install({ user: "root" }),
  ]) await assert.rejects(createDeviceSession(body, reject), { status: 400 });

  const line = deviceSetupCommand("agent-install", connection);
  assert.match(line, /^sh -c '[^'!\n]+'$/);
  await exec("sh", ["-n", "-c", line.slice("sh -c '".length, -1)]);
  assert.ok(line.includes(`ssh -t -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -p 2222 -i ~/.ssh/devbox_ed25519 -- dev@devbox "env PORT=5191 PZZA_SERVER_HOST=source-box PZZA_INSTALL_RESULT=${result} sh ~/pzzacode-agent/install.sh"`));
  const plain = deviceSetupCommand("agent-install", { target: "devbox", result });
  assert.ok(!plain.includes(" -p ") && plain.includes("env PORT=5190 PZZA_SERVER_HOST= PZZA_INSTALL_RESULT="));
  // An update names neither port nor role: the device keeps its own.
  const update = deviceSetupCommand("agent-install", { target: "devbox", result, update: true });
  assert.ok(update.includes(`"env PZZA_UPDATE=1 PZZA_INSTALL_RESULT=${result} sh ~/pzzacode-agent/install.sh"`) && !update.includes("PORT="));
  for (const extra of [{ update: "yes" }, { update: true, serverHost: "source-box" }, { update: true, agentPort: 5191 }]) {
    assert.throws(() => deviceSetupCommand("agent-install", { target: "devbox", result, ...extra }), /Invalid device connection/, JSON.stringify(extra));
  }

  const calls = [];
  const run = (command, args, options, callback) => {
    calls.push({ command, args });
    if (calls.length === 1) return { stdin: { on() {}, end() { callback(null, JSON.stringify({ ok: true })); } } };
    callback(null, "");
    return { stdin: null };
  };
  const created = await createDeviceSession({ name: "agent-install", deviceSetup: "agent-install", deviceSetupConnection: connection }, run);
  assert.deepEqual(created, { ok: true, host: "", name: "agent-install", deviceSetupStarted: true });
  // A local tile: tmux runs directly and gets the line as one literal argument.
  assert.equal(calls[1].command, "tmux");
  assert.deepEqual(calls[1].args.slice(calls[1].args.indexOf("send-keys")), ["send-keys", "-t", "=agent-install:", "-l", line, ";", "send-keys", "-t", "=agent-install:", "Enter"]);
});

test("the agent install setup runs the device installer through ssh and reports a failed install", async t => {
  const bin = await fs.mkdtemp(path.join(os.tmpdir(), "pzza-agent-setup-"));
  t.after(() => fs.rm(bin, { recursive: true, force: true }));
  const log = path.join(bin, "calls");
  const fakeSsh = code => fs.writeFile(path.join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${shQuote(log)}\nexit ${code}\n`, { mode: 0o755 });
  const result = "fedcba9876543210fedcba9876543210";
  const body = deviceSetupCommand("agent-install", { target: "devbox", result }).slice("sh -c '".length, -1);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };

  await fakeSsh(0);
  const { stdout } = await exec("sh", ["-c", body], { env });
  assert.match(stdout, /Type the device password when sudo asks/);
  assert.match(stdout, /The app adds devbox on its own/);
  assert.deepEqual((await fs.readFile(log, "utf8")).trim().split("\n"), [
    "-t", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8", "--", "devbox",
    `env PORT=5190 PZZA_SERVER_HOST= PZZA_INSTALL_RESULT=${result} sh ~/pzzacode-agent/install.sh`,
  ]);

  await fakeSsh(1);
  await assert.rejects(exec("sh", ["-c", body], { env }), error => /install did not finish/.test(error.stdout));
});

test("device setup commands are single safe lines that install gh, sign in and connect git", async t => {
  for (const id of DEVICE_SETUP_IDS) {
    const line = deviceSetupCommand(id);
    assert.match(line, /^sh -c '[^'!\n]+'$/);
    await exec("sh", ["-n", "-c", line.slice("sh -c '".length, -1)]);
  }
  assert.throws(() => deviceSetupCommand("other"));
  // Run the GitHub setup against a fake gh that is installed but signed out.
  const bin = await fs.mkdtemp(path.join(os.tmpdir(), "pzza-device-setup-"));
  t.after(() => fs.rm(bin, { recursive: true, force: true }));
  const log = path.join(bin, "calls");
  await fs.writeFile(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shQuote(log)}\ncase "$1 $2" in "auth status") exit 1;; esac\nexit 0\n`, { mode: 0o755 });
  const { stdout } = await exec("sh", ["-c", deviceSetupCommand("github").slice("sh -c '".length, -1)], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.match(stdout, /GitHub is ready on this device/);
  assert.deepEqual((await fs.readFile(log, "utf8")).trim().split("\n"), [
    "auth status --hostname github.com",
    "auth login --hostname github.com --git-protocol https --web",
    "auth setup-git --hostname github.com",
  ]);
});

test("a name that is taken on the device is the reason given, anything else is not blamed on it", async () => {
  const create = (runs) => {
    const asked = [];
    const run = (command, args, options, callback) => {
      asked.push([command, ...args].join(" "));
      if (asked.length === 1) return { stdin: { on() {}, end() { callback(null, JSON.stringify({ error: "Could not create the session.", status: 503 })); } } };
      callback(runs ? null : Object.assign(new Error("no session"), { code: 1 }), "");
      return {};
    };
    return createDeviceSession({ name: "New session", host: "devbox" }, run).then(() => assert.fail("created"), (error) => ({ error, asked }));
  };
  const taken = await create(true);
  assert.equal(taken.error.status, 409);
  assert.match(taken.error.message, /New session already runs/);
  assert.equal(taken.asked.length, 2);
  assert.match(remoteScript(taken.asked[1]), /has-session.*=New session/);
  const other = await create(false);
  assert.equal(other.error.status, 503);
  assert.doesNotMatch(other.error.message, /name/);
});
