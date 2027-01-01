import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The restore runs its scripts locally here (no ssh), so the device must not
// be a client of another one when the module loads.
delete process.env.PZZA_SERVER_HOST;
const {
  RESTORE_LIMITS, SessionRestoreError, agentResumeLine, parseLayout, readSessionLayout, restorableName, restoreSessions,
} = await import("../lib/session-restore.js");
const { SESSION_AGENTS } = await import("../lib/session-agents.js");

const run = promisify(execFile);
const UUID = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
const RUNNING = "A session with this name is already running.";

// The tmux these tests drive, or a reason to skip them.
function findTmux() {
  try {
    const bin = execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8", timeout: 5000 }).trim();
    const version = execFileSync(bin, ["-V"], { encoding: "utf8", timeout: 5000 }).trim();
    return { bin, version };
  } catch {
    return null;
  }
}
const TMUX = findTmux();
const skip = TMUX ? false : "tmux is not installed";
test("the terminal server these tests drive", { skip }, (t) => t.diagnostic(`${TMUX.version} at ${TMUX.bin}`));

// A private terminal server for one test: its socket lives in a fresh
// TMUX_TMPDIR (TMUX unset, so no running server is ever reached), with its
// own HOME and a PATH of only system folders plus tmux and a `claude` that
// records how it was started (folder and arguments) and exits.
async function isolatedDevice(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pzza-rs-")));
  const home = path.join(root, "home");
  const sockets = path.join(root, "s");
  const bin = path.join(root, "bin");
  await Promise.all([home, sockets, bin].map((dir) => mkdir(dir, { recursive: true })));
  await symlink(TMUX.bin, path.join(bin, "tmux"));
  const claude = path.join(bin, "claude");
  await writeFile(claude, "#!/bin/sh\nprintf '%s|%s\\n' \"$(pwd -P)\" \"$*\" >> \"$HOME/claude.log\"\n");
  await chmod(claude, 0o755);
  const env = {
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMUX_TMPDIR: sockets, SHELL: "/bin/sh", TERM: "xterm-256color", LANG: "C",
  };
  const tmux = async (...args) => (await run(TMUX.bin, ["-u", ...args], { env, timeout: 10000 })).stdout.trimEnd();
  t.after(async () => {
    await run(TMUX.bin, ["kill-server"], { env, timeout: 10000 }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  // Stands in for execFile: only the local script runner is expected, and it
  // runs with the isolated environment.
  const calls = [];
  const exec = (cmd, args, options, callback) => {
    assert.equal(cmd, "/bin/sh");
    assert.equal(args[0], "-c");
    assert.equal(args[2], "pzza-restore");
    calls.push(args.slice(3));
    return execFile(cmd, args, { ...options, env }, callback);
  };
  const folder = async (name) => {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const claudeLog = () => readFile(path.join(home, "claude.log"), "utf8").then((text) => text.trim().split("\n"), () => []);
  return { root, home, env, tmux, exec, calls, folder, claudeLog };
}

async function waitFor(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The runs the recording `claude` logged, once there is one.
const claudeRuns = (device) => waitFor(async () => {
  const lines = await device.claudeLog();
  return lines.length > 0 && lines;
}, "claude to run");

const isShellName = (command) => /^-?(sh|bash|dash|zsh)$/.test(command);
const windowsOf = async (device, name) => (await device.tmux("list-windows", "-t", `=${name}`, "-F", "#{window_index}\t#{pane_current_path}"))
  .split("\n").map((line) => { const [index, folder] = line.split("\t"); return { index: Number(index), path: folder }; });

test("layout of an empty device names its boot and no terminal server", { skip }, async (t) => {
  const device = await isolatedDevice(t);
  const layout = await readSessionLayout("", { exec: device.exec });
  assert.ok(layout.boot.length > 0, "the boot id or boot time is read");
  assert.equal(layout.server, "");
  assert.deepEqual(layout.sessions, []);
  assert.equal(device.calls.length, 1);
});

test("layout lists every session's windows with folder, panes and program, without the app's own sessions", { skip }, async (t) => {
  const device = await isolatedDevice(t);
  const [one, two, three] = await Promise.all(["one", "two", "three"].map(device.folder));
  await device.tmux("new-session", "-d", "-s", "alpha", "-c", one);
  await device.tmux("new-window", "-d", "-t", "=alpha:3", "-c", two);
  await device.tmux("split-window", "-d", "-t", "=alpha:3", "-c", two);
  await device.tmux("new-session", "-d", "-s", "beta", "-c", three, "sleep 1000");
  await device.tmux("new-session", "-d", "-s", "pzza-v-x", "-c", one);
  await device.tmux("new-session", "-d", "-s", "pzza-quick-chat", "-c", one);
  await waitFor(async () => (await device.tmux("display-message", "-p", "-t", "=beta:", "#{pane_current_command}")) === "sleep", "sleep to start");

  const layout = await readSessionLayout("", { exec: device.exec });
  assert.ok(layout.boot.length > 0);
  assert.match(layout.server, /^\d+ \d+$/);
  const sessions = [...layout.sessions].sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(sessions.map((session) => session.name), ["alpha", "beta"]);
  const [alpha, beta] = sessions;
  assert.deepEqual(alpha.windows.map(({ index, panes, path: folder, history }) => ({ index, panes, path: folder, history })), [
    { index: 0, panes: 1, path: one, history: 0 },
    { index: 3, panes: 2, path: two, history: 0 },
  ]);
  for (const window of alpha.windows) assert.ok(isShellName(window.command), `${window.command} is a shell`);
  assert.deepEqual(beta.windows, [{ index: 0, panes: 1, command: "sleep", history: 0, path: three }]);
});

test("a lost session comes back with its windows at their indexes and folders, and its agent resumes", { skip }, async (t) => {
  const device = await isolatedDevice(t);
  const project = await device.folder("project");
  const other = await device.folder("other");
  const gone = path.join(device.root, "gone");
  const result = await restoreSessions({
    host: "",
    sessions: [
      { name: "work", windows: [
        { index: 3, path: gone, agent: { id: "codex", mode: null, account: null } },
        { index: 0, path: project, agent: { id: "claude", mode: "plan", account: null, conversation: UUID } },
      ] },
      { name: "later one", windows: [{ index: 2, path: other }, { index: 5, path: "relative/folder" }] },
    ],
  }, { exec: device.exec });
  assert.deepEqual(result, { restored: ["work", "later one"], resumed: ["work"], failed: [] });

  // Arguments: name, then index, folder and line per window, lowest index first.
  assert.deepEqual(device.calls[0], ["work", "0", project, `claude --resume ${UUID} --permission-mode plan`, "3", gone, "codex resume --last --sandbox read-only --ask-for-approval on-request"]);
  assert.deepEqual(device.calls[1], ["later one", "2", other, "", "5", "", ""]);

  assert.deepEqual(await windowsOf(device, "work"), [{ index: 0, path: project }, { index: 3, path: device.home }]);
  assert.deepEqual(await windowsOf(device, "later one"), [{ index: 2, path: other }, { index: 5, path: device.home }]);

  // The line is typed into the shell and runs there, in the window's folder.
  const screen = await waitFor(async () => {
    const text = await device.tmux("capture-pane", "-p", "-J", "-t", "=work:0");
    return text.includes(`claude --resume ${UUID} --permission-mode plan`) && text;
  }, "the resume line on screen");
  assert.ok(screen);
  assert.deepEqual(await claudeRuns(device), [`${project}|--resume ${UUID} --permission-mode plan`]);
  await waitFor(async () => (await device.tmux("capture-pane", "-p", "-J", "-t", "=work:3")).includes("codex resume --last"), "the codex line on screen");
  const passthrough = await device.tmux("show-options", "-w", "-v", "-t", "=work:0", "allow-passthrough");
  assert.equal(passthrough, "on");
});

test("a session in use is left alone and reported as running", { skip }, async (t) => {
  const device = await isolatedDevice(t);
  const project = await device.folder("project");
  await device.tmux("new-session", "-d", "-s", "busy", "-c", device.home);
  await device.tmux("new-window", "-d", "-t", "=busy:1", "-c", device.home);
  await device.tmux("new-session", "-d", "-s", "sleeper", "-c", device.home, "sleep 1000");
  await device.tmux("new-session", "-d", "-s", "chatty", "-x", "80", "-y", "24", "-c", device.home);
  await device.tmux("send-keys", "-t", "=chatty:", "seq 1 400", "Enter");
  await waitFor(async () => Number(await device.tmux("display-message", "-p", "-t", "=chatty:", "#{history_size}")) > 100, "output to scroll");
  await waitFor(async () => (await device.tmux("display-message", "-p", "-t", "=sleeper:", "#{pane_current_command}")) === "sleep", "sleep to start");
  const state = () => device.tmux("list-windows", "-a", "-F", "#{session_id} #{session_name} #{window_id} #{window_index} #{pane_id} #{pane_pid} #{pane_current_path}");
  const before = await state();

  const windows = [{ index: 0, path: project, agent: { id: "claude", mode: null, account: null, conversation: UUID } }, { index: 4, path: project }];
  const result = await restoreSessions({ sessions: ["busy", "sleeper", "chatty"].map((name) => ({ name, windows })) }, { exec: device.exec });
  assert.deepEqual(result, {
    restored: [], resumed: [],
    failed: ["busy", "sleeper", "chatty"].map((session) => ({ session, error: RUNNING })),
  });
  assert.equal(await state(), before);
  assert.equal(await device.tmux("display-message", "-p", "-t", "=sleeper:", "#{pane_current_command}"), "sleep");
  assert.deepEqual(await device.claudeLog(), []);
});

test("an empty session a tile recreated is restored into, keeping the session", { skip }, async (t) => {
  const device = await isolatedDevice(t);
  const project = await device.folder("project");
  const other = await device.folder("other");
  await device.tmux("new-session", "-d", "-s", "keep", "-c", device.home);
  const id = await device.tmux("display-message", "-p", "-t", "=keep:", "#{session_id}");

  const result = await restoreSessions({ host: "", sessions: [{ name: "keep", windows: [
    { index: 1, path: project, agent: { id: "claude", mode: "acceptEdits", account: "/Users/dev/.claude-work", conversation: UUID } },
    { index: 4, path: other },
  ] }] }, { exec: device.exec });
  assert.deepEqual(result, { restored: ["keep"], resumed: ["keep"], failed: [] });
  assert.equal(await device.tmux("display-message", "-p", "-t", "=keep:", "#{session_id}"), id);
  assert.deepEqual(await windowsOf(device, "keep"), [{ index: 1, path: project }, { index: 4, path: other }]);
  assert.deepEqual(await claudeRuns(device), [`${project}|--resume ${UUID} --permission-mode acceptEdits`]);
  const screen = await device.tmux("capture-pane", "-p", "-J", "-t", "=keep:1");
  assert.ok(screen.includes(`env CLAUDE_CONFIG_DIR=/Users/dev/.claude-work claude --resume ${UUID} --permission-mode acceptEdits`), screen);
});

test("a malformed restore request is refused before anything runs", async () => {
  const exec = () => assert.fail("nothing runs for a refused request");
  const window = { index: 0, path: "/tmp" };
  const refused = async (body, message) => {
    await assert.rejects(restoreSessions(body, { exec }), (error) => {
      assert.ok(error instanceof SessionRestoreError, String(error));
      assert.equal(error.status, 400);
      if (message) assert.equal(error.message, message);
      return true;
    });
  };
  await refused(null, "Invalid restore request.");
  await refused([], "Invalid restore request.");
  await refused({ sessions: [] }, "Choose the sessions to restore.");
  await refused({ sessions: Array.from({ length: RESTORE_LIMITS.sessions + 1 }, (_, i) => ({ name: `s${i}`, windows: [window] })) }, "Choose the sessions to restore.");
  for (const host of ["bad host", "-oProxyCommand=x", "a;b", 7]) await refused({ host, sessions: [{ name: "ok", windows: [window] }] }, "Invalid device host.");
  for (const name of ["pzza-v-x", "pzza-quick-chat", "bad;name", "dots.no", "quote'd", " padded", "", "x".repeat(129), 5]) {
    await refused({ sessions: [{ name, windows: [window] }] }, "Invalid session name.");
  }
  await refused({ sessions: [{ name: "ok", windows: [] }] }, "Invalid session windows.");
  await refused({ sessions: [{ name: "ok", windows: Array.from({ length: RESTORE_LIMITS.windows + 1 }, (_, index) => ({ index, path: "/tmp" })) }] }, "Invalid session windows.");
  await refused({ sessions: [{ name: "ok", windows: [{ index: 2, path: "/a" }, { index: 2, path: "/b" }] }] }, "Invalid session windows.");
  for (const index of [-1, 1.5, "0", 10000]) await refused({ sessions: [{ name: "ok", windows: [{ index, path: "/tmp" }] }] }, "Invalid window.");
  await refused({ sessions: [null] }, "Invalid session.");
  // One bad session refuses the whole request, valid ones included.
  await refused({ sessions: [{ name: "ok", windows: [window] }, { name: "no!", windows: [window] }] }, "Invalid session name.");
});

test("folders that cannot be passed safely are sent empty, so the device uses its home folder", async () => {
  const calls = [];
  const exec = (cmd, args, options, callback) => { calls.push(args.slice(3)); callback(null, Buffer.from("\u001ewindow\n0\n")); };
  const result = await restoreSessions({ sessions: [{ name: "ok", windows: [
    { index: 0, path: "/a\nb" }, { index: 1, path: "relative" }, { index: 2, path: `/${"x".repeat(RESTORE_LIMITS.folder)}` }, { index: 3, path: 7 },
  ] }] }, { exec });
  assert.deepEqual(result, { restored: ["ok"], resumed: [], failed: [] });
  assert.deepEqual(calls[0], ["ok", "0", "", "", "1", "", "", "2", "", "", "3", "", ""]);
});

test("the device's exit codes and failures are reported per session", async () => {
  const outcomes = { taken: { code: 22 }, broken: { code: 23 }, gone: { code: "ENOENT" } };
  const exec = (cmd, args, options, callback) => {
    const outcome = outcomes[args[3]];
    if (!outcome) { callback(null, Buffer.from("\u001ewindow\n0\n\u001eresumed\n0\n")); return; }
    const error = Object.assign(new Error("failed"), { code: outcome.code });
    callback(error, Buffer.from(""));
  };
  const window = { index: 0, path: "/tmp" };
  const result = await restoreSessions({ sessions: ["taken", "fine", "broken", "gone"].map((name) => ({ name, windows: [window] })) }, { exec });
  assert.deepEqual(result, {
    restored: ["fine"], resumed: ["fine"],
    failed: [
      { session: "taken", error: RUNNING },
      { session: "broken", error: "The terminal service could not create it." },
      { session: "gone", error: "Could not reach the device.", unreachable: true },
    ],
  });
});

test("parseLayout keeps folders with tabs whole and drops relative folders and the app's sessions", () => {
  const text = "\u001eboot\nabc\n\u001eserver\n42 1700000000\n\u001ewindows\n"
    + "main\t0\t1\tzsh\t3\t/home/dev/a\tb\n"
    + "main\t2\t2\tnode\tx\trelative\n"
    + "pzza-v-1\t0\t1\tzsh\t0\t/x\n"
    + "pzza-quick-chat\t0\t1\tzsh\t0\t/x\n"
    + "bad\t-1\t1\tzsh\t0\t/x\n"
    + "short\t0\t1\n";
  assert.deepEqual(parseLayout(text), {
    boot: "abc", server: "42 1700000000",
    sessions: [{ name: "main", windows: [
      { index: 0, panes: 1, command: "zsh", history: 3, path: "/home/dev/a\tb" },
      { index: 2, panes: 2, command: "node", history: 0, path: "" },
    ] }],
  });
  assert.deepEqual(parseLayout(""), { boot: "", server: "", sessions: [] });
});

test("restorableName accepts only names the app can create", () => {
  for (const name of ["work", "my project", "a_b-c", "x".repeat(128)]) assert.equal(restorableName(name), true, name);
  for (const name of ["pzza-v-1", "pzza-quick-chat", "a.b", "a:b", " lead", "trail ", "", "x".repeat(129), null, 3]) assert.equal(restorableName(name), false, String(name));
});

test("agentResumeLine reopens the recorded conversation, in its mode and account", () => {
  assert.equal(agentResumeLine({ id: "claude", mode: "plan", account: null, conversation: UUID }), `claude --resume ${UUID} --permission-mode plan`);
  // An unknown or missing mode falls back to the agent's asking default.
  assert.equal(agentResumeLine({ id: "claude", mode: "yolo", account: null, conversation: UUID }), `claude --resume ${UUID} --permission-mode manual`);
  assert.equal(agentResumeLine({ id: "claude", mode: null, account: "/home/dev/.claude-work", conversation: UUID }),
    `env CLAUDE_CONFIG_DIR=/home/dev/.claude-work claude --resume ${UUID} --permission-mode manual`);
  // A conversation id that is not one falls back to the folder's last conversation.
  assert.equal(agentResumeLine({ id: "claude", mode: "plan", account: null, conversation: "x; rm -rf ~" }), "claude -c --permission-mode plan");
  assert.equal(agentResumeLine({ id: "claude", mode: "plan", account: null }), "claude -c --permission-mode plan");
});

test("agentResumeLine types nothing it cannot type safely", () => {
  // An account folder that cannot be typed back is never swapped for the default.
  assert.equal(agentResumeLine({ id: "claude", mode: null, account: "/home/dev/other", conversation: UUID }), "");
  assert.equal(agentResumeLine({ id: "claude", mode: null, account: "/home/dev/.claude-x;rm", conversation: UUID }), "");
  assert.equal(agentResumeLine({ id: "claude", mode: null, account: 5 }), "");
  for (const agent of [{ id: "nope", mode: null, account: null }, { id: "__proto__" }, {}, null, undefined, "claude", 3]) {
    assert.equal(agentResumeLine(agent), "", JSON.stringify(agent));
  }
});

test("agentResumeLine continues an agent's last conversation in the folder when none was recorded", () => {
  assert.equal(agentResumeLine({ id: "codex", mode: null, account: null }), "codex resume --last --sandbox read-only --ask-for-approval on-request");
  assert.equal(agentResumeLine({ id: "codex", mode: "bypass", account: null, conversation: UUID }), `codex resume ${UUID} --dangerously-bypass-approvals-and-sandbox`);
  // Cline continues only through the native lookup (its line holds the id placeholder).
  assert.equal(agentResumeLine({ id: "cline", mode: null, account: null }), "");
});

test("agentResumeLine never types the id placeholder, for any agent, mode or account", () => {
  for (const agent of SESSION_AGENTS) {
    const accounts = [null, agent.account ? `/home/dev/${agent.account.folder}-two` : "/home/dev/.x"];
    for (const mode of [null, ...agent.modes.map((item) => item.id)]) {
      for (const account of accounts) {
        for (const conversation of [undefined, UUID, "123", "20250101_12"]) {
          const line = agentResumeLine({ id: agent.id, mode, account, ...(conversation ? { conversation } : {}) });
          assert.equal(typeof line, "string");
          assert.ok(!line.includes("@SESSION@"), `${agent.id} ${mode} ${account} ${conversation}: ${line}`);
          assert.ok(!/[\n\r]/.test(line), `${agent.id}: one line`);
        }
      }
    }
  }
});
