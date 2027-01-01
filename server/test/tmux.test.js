import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { ACTIVITY_PROBE_SCRIPT, configuredModelSelection, detectSessionActivity, foregroundModelSelection, interpreterEntrypoint, normalizeEffectiveModel, processModelSelectors } from "../lib/session-activity.js";
import { sessionActivity } from "../lib/tmux.js";
import { remoteScript } from "./fixtures/remote-script.js";
import { shQuote } from "../lib/shell.js";
import { SESSION_AGENTS, agentForProgram } from "../lib/session-agents.js";

const pane = (overrides = {}) => ({ session: "renamed session", window: 0, active: true, paneActive: true, pid: 10, tty: "/dev/pts/1", command: "bash", ...overrides });
const processRow = (overrides = {}) => ({ pid: 10, ppid: 1, pgid: 10, tpgid: 20, tty: "pts/1", command: "bash", executable: "/bin/bash", ...overrides });

test("foreground nested agent detection ignores background jobs, shell text and session names", () => {
  const processes = [processRow(), processRow({ pid: 20, ppid: 10, pgid: 20 }),
    processRow({ pid: 21, ppid: 20, pgid: 20, command: "node", executable: "/usr/bin/node", entrypoint: "/opt/node_modules/@anthropic-ai/claude-code/cli.js" }),
    processRow({ pid: 30, ppid: 10, pgid: 30, command: "codex", executable: "/bin/codex" })];
  assert.equal(detectSessionActivity([pane()], processes)[0].command, "claude");
  processes.pop();
  processes[2].entrypoint = "/project/server.js";
  processes[2].argv = ["node", "/project/server.js", "codex", "/opt/node_modules/@anthropic-ai/claude-code/cli.js"];
  assert.equal(detectSessionActivity([pane({ session: "claude codex", command: "bash -c codex" })], processes)[0].command, "");
  processes[2].entrypoint = "/tmp/@openai/codex/bin/codex.js";
  assert.equal(detectSessionActivity([pane()], processes)[0].command, "bash");
});

test("opencode pane labels resolve like the other agents, stale or not", () => {
  // A live shell with no agent process behind an opencode label: stale, hide it.
  assert.equal(detectSessionActivity([pane({ command: "opencode" })], [processRow()])[0].command, "");
  // No process snapshot at all: trust the pane label so old terminals brand up.
  assert.equal(detectSessionActivity([pane({ command: "/Users/berke/.opencode/bin/opencode" })], [])[0].command, "opencode");
});

test("foreground detection is scoped to active pane, window, tty and ancestry", () => {
  const panes = [pane(), pane({ window: 1, active: false, pid: 40, tty: "/dev/ttys001", command: "zsh" }), pane({ paneActive: false, pid: 70, tty: "/dev/pts/7" })];
  const processes = [processRow(), processRow({ pid: 20, ppid: 999, pgid: 20, executable: "/bin/claude" }),
    processRow({ pid: 40, pgid: 40, tpgid: 50, tty: "s001" }),
    processRow({ pid: 50, ppid: 40, pgid: 50, tty: "ttys001", executable: "/bin/codex" }),
    processRow({ pid: 22, ppid: 10, pgid: 20, tty: "pts/other", executable: "/bin/claude" })];
  assert.deepEqual(detectSessionActivity(panes, processes), [
    { session: "renamed session", window: 0, active: true, panes: 2, command: "bash", effectiveModel: null, effectiveProvider: null, effectiveModelEvidence: null },
    { session: "renamed session", window: 1, active: false, panes: 1, command: "codex", effectiveModel: null, effectiveProvider: null, effectiveModelEvidence: null },
  ]);
});

test("native installations and exact wrapper entrypoints work without exposing arguments", () => {
  const native = processRow({ pid: 20, ppid: 10, pgid: 20, executable: "/home/user/.local/share/claude/versions/2.1.10" });
  assert.equal(detectSessionActivity([pane()], [processRow(), native])[0].command, "claude");
  native.executable = "/usr/bin/node";
  native.entrypoint = "/opt/node_modules/@openai/codex/bin/codex.js";
  native.argv = ["node", native.entrypoint, "private prompt"];
  const result = detectSessionActivity([pane()], [processRow(), native]);
  assert.equal(result[0].command, "codex");
  assert.ok(!JSON.stringify(result).includes("private prompt"));
  assert.equal(interpreterEntrypoint(["node", "--require", "loader", "--max-old-space-size=8192", native.entrypoint]), native.entrypoint);
  for (const argv of [["node", "-e", "codex"], ["node", "--eval=code", native.entrypoint], ["node", "-pcode", native.entrypoint]]) {
    assert.equal(interpreterEntrypoint(argv), "");
  }
});

test("a retitled interpreter on Linux resolves by its process title, an untitled one does not", () => {
  // /proc/<pid>/exe names node while process.title replaced the wiped argv.
  const retitled = processRow({ pid: 20, ppid: 10, pgid: 20, command: "claude", executable: "/usr/bin/node", title: "claude" });
  assert.equal(detectSessionActivity([pane()], [processRow(), retitled])[0].command, "claude");
  retitled.title = "my-server";
  assert.equal(detectSessionActivity([pane()], [processRow(), retitled])[0].command, "bash");
  // Titles never promote a non-interpreter executable.
  const binary = processRow({ pid: 20, ppid: 10, pgid: 20, executable: "/usr/bin/python3", title: "codex" });
  assert.equal(detectSessionActivity([pane()], [processRow(), binary])[0].command, "bash");
});

test("effective model metadata uses exact foreground selectors and selected-account settings", async () => {
  const direct = processRow({
    pid: 20,
    ppid: 10,
    pgid: 20,
    command: "claude",
    executable: "/usr/local/bin/claude",
    argv: ["claude", "--model", "gpt-5.1", "private prompt"],
  });
  assert.deepEqual(detectSessionActivity([pane()], [processRow(), direct])[0], {
    session: "renamed session",
    window: 0,
    active: true,
    panes: 1,
    command: "claude",
    effectiveModel: "gpt-5.1",
    effectiveProvider: "codex",
    effectiveModelEvidence: "configured",
  });
  assert.equal(JSON.stringify(detectSessionActivity([pane()], [processRow(), direct])).includes("private prompt"), false);
  assert.equal(foregroundModelSelection(["claude", "--prompt", "please use --model=gpt-5.1"]).declared, false);

  const files = new Map([
    ["/home/pzza/.claude-work/settings.json", JSON.stringify({ env: { ANTHROPIC_MODEL: "claude-sonnet-5" } })],
    ["/home/pzza/.claude-proxy/settings.json", JSON.stringify({ env: { ANTHROPIC_MODEL: "gpt-5.2" } })],
    ["/home/pzza/.claude/settings.json", JSON.stringify({ env: { ANTHROPIC_MODEL: "claude-mythos-5-1" } })],
  ]);
  const reads = [];
  const fs = {
    realpath: async (file) => file,
    lstat: async (file) => {
      const content = files.get(file);
      if (content === undefined) throw new Error("not found");
      return { isFile: () => true, isSymbolicLink: () => false, size: content.length };
    },
    readFile: async (file) => {
      reads.push(file);
      return files.get(file);
    },
  };
  const modelPath = {
    join: (...parts) => parts.join("/"),
    dirname: (value) => value.slice(0, value.lastIndexOf("/")) || "/",
    basename: (value) => value.slice(value.lastIndexOf("/") + 1),
  };
  const proxyModel = await configuredModelSelection({}, "/home/pzza/.claude-proxy", fs, { homedir: () => "/home/pzza" }, modelPath);
  assert.deepEqual(proxyModel, { effectiveModel: "gpt-5.2", effectiveProvider: "codex", effectiveModelEvidence: "configured" });
  assert.deepEqual(reads, ["/home/pzza/.claude-proxy/settings.json"]);
  reads.length = 0;
  assert.deepEqual(
    await configuredModelSelection({}, "", fs, { homedir: () => "/home/pzza" }, modelPath),
    { effectiveModel: "claude-mythos-5-1", effectiveProvider: "claude", effectiveModelEvidence: "configured" },
  );
  assert.deepEqual(reads, ["/home/pzza/.claude/settings.json"]);

  const selectors = processModelSelectors(["claude"], "OTHER=not-returned\0ANTHROPIC_MODEL=gpt-5.2\0CLAUDE_CONFIG_DIR=/home/pzza/.claude-proxy\0");
  assert.deepEqual(selectors, {
    modelDeclared: true,
    metadata: { effectiveModel: "gpt-5.2", effectiveProvider: "codex", effectiveModelEvidence: "configured" },
    accountVariables: { CLAUDE_CONFIG_DIR: "/home/pzza/.claude-proxy" },
  });
  // Each agent's account variable is read, and nothing else from the environment.
  assert.deepEqual(processModelSelectors(["codex"], "CODEX_HOME=/home/pzza/.codex-work\0CLAUDE_CONFIG_DIR=/home/pzza/.claude-proxy\0SECRET=x\0").accountVariables,
    { CLAUDE_CONFIG_DIR: "/home/pzza/.claude-proxy", CODEX_HOME: "/home/pzza/.codex-work" });
  const configured = processRow({ pid: 20, ppid: 10, pgid: 20, command: "claude", executable: "/usr/local/bin/claude", ...selectors.metadata });
  assert.equal(detectSessionActivity([pane({ effectiveModel: "claude-opus-5", effectiveProvider: "claude", effectiveModelEvidence: "reported" })], [processRow(), configured])[0].effectiveProvider, "codex");
  const flagPrecedence = processRow({
    pid: 20,
    ppid: 10,
    pgid: 20,
    command: "claude",
    executable: "/usr/local/bin/claude",
    argv: ["claude", "--model", "claude-opus-5"],
    ...selectors.metadata,
  });
  assert.equal(detectSessionActivity([pane()], [processRow(), flagPrecedence])[0].effectiveProvider, "claude");
  const unknown = processRow({ pid: 20, ppid: 10, pgid: 20, command: "claude", executable: "/usr/local/bin/claude", argv: ["claude", "--model", "proxy-codex"], ...selectors.metadata });
  assert.equal(detectSessionActivity([pane()], [processRow(), unknown])[0].effectiveProvider, null);

  const foregroundWithoutModel = processRow({ pid: 20, ppid: 10, pgid: 20, command: "claude", executable: "/usr/local/bin/claude" });
  const backgroundCodexModel = processRow({ pid: 30, ppid: 10, pgid: 30, command: "claude", executable: "/usr/local/bin/claude", argv: ["claude", "--model", "gpt-5-codex"] });
  assert.equal(detectSessionActivity([pane()], [processRow(), foregroundWithoutModel, backgroundCodexModel])[0].effectiveProvider, null);
  for (const model of ["gpt-5", "gpt-5.1", "gpt-5.2-codex-max", "gpt-4o-mini"]) assert.equal(normalizeEffectiveModel(model)?.provider, "codex");
  for (const model of ["claude-fable-5-1", "claude-mythos-5-1"]) assert.equal(normalizeEffectiveModel(model)?.provider, "claude");
  assert.equal(normalizeEffectiveModel("proxy-codex"), null);
  // Settings aliases name a Claude family; "default" names nothing.
  for (const alias of ["opus", "Sonnet", "opus[1m]", "opusplan"]) assert.equal(normalizeEffectiveModel(alias)?.provider, "claude", alias);
  assert.equal(normalizeEffectiveModel("default"), null);

  const remote = detectSessionActivity([{ ...pane(), command: "claude", effectiveModel: "GPT-5-CODEX", effectiveProvider: "codex", effectiveModelEvidence: "reported" }], []);
  assert.equal(remote[0].effectiveModelEvidence, "reported");
  const stale = detectSessionActivity([{ ...pane(), command: "claude", effectiveModel: "gpt-5-codex", effectiveProvider: "codex", effectiveModelEvidence: "reported" }], [processRow()]);
  assert.equal(stale[0].effectiveProvider, null);
});

test("fallback accepts only known executable labels and preserves existing tool icons", () => {
  for (const command of ["btop", "htop", "top", "yazi", "ranger", "nnn", "lf", "docker", "lazydocker", "claude", "codex"]) {
    assert.equal(detectSessionActivity([pane({ command })], [])[0].command, command);
  }
  assert.equal(detectSessionActivity([pane({ command: "arbitrary private command" })], [])[0].command, "");
  assert.equal(detectSessionActivity([pane({ command: "claude" })], [processRow()])[0].command, "");
});

test("activity requests deduplicate in flight, cache briefly, refresh after expiry, reject invalid hosts and sanitize output", async (t) => {
  let calls = 0;
  const callbacks = [];
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls++;
    assert.equal(command, "ssh");
    assert.ok(args.includes("ControlPath=~/.ssh/pzza-mux-%C"));
    // The node-less fallback must keep tabs intact and know every agent label.
    assert.match(args.at(-1), /else PATH="[^"]*:\/opt\/homebrew\/bin[^"]*"; tmux -u list-panes .*\bin claude\) command=claude ;; codex\) command=codex ;; opencode\) command=opencode ;; /);
    assert.ok(options.timeout <= 10_000);
    callbacks.push(callback);
  });
  syncBuiltinESMExports();
  try {
    const first = sessionActivity("fixture-device");
    const same = sessionActivity("fixture-device");
    assert.equal(first, same);
    callbacks[0](null, JSON.stringify([{
      session: "one",
      window: 2,
      active: false,
      command: "claude",
      effectiveModel: "gpt-5-codex",
      effectiveProvider: "codex",
      effectiveModelEvidence: "reported",
    }]));
    assert.deepEqual(await first, [{
      session: "one",
      window: 2,
      active: false,
      command: "claude",
      effectiveModel: "gpt-5-codex",
      effectiveProvider: "codex",
      effectiveModelEvidence: "reported",
    }]);
    assert.deepEqual(await sessionActivity("fixture-device"), await first);
    assert.equal(calls, 1);
    const clock = t.mock.method(Date, "now", () =>  Date.prototype.getTime.call(new Date()) + 1001);
    const next = sessionActivity("fixture-device");
    callbacks[1](null, "one\t2\t0\tcodex\n");
    assert.equal((await next)[0].command, "codex");
    clock.mock.restore();
    assert.equal(calls, 2);
    await assert.rejects(sessionActivity("-bad host"), /invalid host/);
    assert.equal(calls, 2);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a device that cannot be reached is an error, not a device without sessions", async (t) => {
  const answers = [];
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => callback(...answers.shift()));
  syncBuiltinESMExports();
  try {
    answers.push([Object.assign(new Error("ssh"), { code: 255 }), ""], [null, "{}"], [null, "[]"]);
    await assert.rejects(sessionActivity("away-device"), /Could not read/);
    await assert.rejects(sessionActivity("away-device"), /Could not read/, "an answer that is no list is a failure too");
    assert.deepEqual(await sessionActivity("away-device"), [], "a failure is not kept, and a device may have no sessions");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

const execute = promisify(childProcess.execFile);
const run = (command, args, options = {}) => execute(command, args, { timeout: 5_000, ...options });

test("the node-less activity fallback maps every catalog program name to its agent id", async (t) => {
  for (const agent of SESSION_AGENTS) {
    for (const name of agent.detect.programs) assert.match(name, /^[A-Za-z0-9._-]+$/, `${agent.id}: ${name}`);
  }
  let script = "";
  const mock = t.mock.method(childProcess, "execFile", (command, args) => { script = remoteScript(args.at(-1)); });
  syncBuiltinESMExports();
  try { void sessionActivity("fallback-device"); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  const fallback = script.slice(script.indexOf("; else ") + "; else ".length, script.lastIndexOf("; fi"));
  // A stand-in tmux prints one active pane per program name.
  const root = await mkdtemp("/tmp/pzza-fallback-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const programs = [...SESSION_AGENTS.flatMap(agent => agent.detect.programs), "zsh", "secret-tool"];
  const listing = programs.map((name, index) => `work\t${index}\t1\t1\t${name}`).join("\n");
  await writeFile(path.join(root, "tmux"), `#!/bin/sh\nprintf '%s\\n' ${shQuote(listing)}\n`, { mode: 0o700 });
  const { stdout } = await run("sh", ["-c", fallback], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  const labels = stdout.trim().split("\n").map(line => line.split("\t")[3]);
  programs.forEach((name, index) => {
    const expected = name === "zsh" ? "zsh" : name === "secret-tool" ? "" : agentForProgram(name) ?? (["python", "python3"].includes(name) ? name : "");
    assert.equal(labels[index] ?? "", expected, name);
  });
});

test("real isolated tmux probe tracks foreground wrapper, background exclusion and return to shell", async (t) => {
  const root = await mkdtemp("/tmp/pzza-activity-");
  const socket = path.join(root, "socket");
  const realTmux = (await run("sh", ["-c", "command -v tmux"])).stdout.trim();
  const tmux = (...args) => run(realTmux, ["-S", socket, ...args]);
  t.after(async () => {
    await tmux("kill-server").catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "tmux"), `#!/bin/sh\nexec ${shQuote(realTmux)} -S ${shQuote(socket)} "$@"\n`, { mode: 0o700 });
  const environment = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const scripts = [];
  for (const [packageName, filename, signal] of [["@anthropic-ai/claude-code", "cli.js", "foreground-ready"], ["@openai/codex", "bin/codex.js", "background-ready"]]) {
    const script = path.join(root, "node_modules", packageName, filename);
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, `require("node:child_process").execFileSync(${JSON.stringify(realTmux)}, ["-S", ${JSON.stringify(socket)}, "wait-for", "-S", ${JSON.stringify(signal)}]); setInterval(() => {}, 1000);\n`);
    scripts.push(script);
  }
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "renamed-session", "bash --noprofile --norc");
  await tmux("send-keys", "-t", "renamed-session:0", `${shQuote(process.execPath)} ${shQuote(scripts[0])}`, "Enter");
  await tmux("wait-for", "foreground-ready");
  await tmux("new-window", "-t", "renamed-session", "bash --noprofile --norc");
  await tmux("send-keys", "-t", "renamed-session:1", `${shQuote(process.execPath)} ${shQuote(scripts[1])} &`, "Enter");
  await tmux("wait-for", "background-ready");
  const snapshot = async () => JSON.parse((await run(process.execPath, ["-e", ACTIVITY_PROBE_SCRIPT], { env: environment })).stdout);
  const rows = await snapshot();
  assert.equal(rows.find((row) => row.window === 0).command, "claude");
  assert.equal(rows.find((row) => row.window === 1).command, "bash");
  assert.deepEqual(rows.map((row) => row.session), ["renamed-session", "renamed-session"]);
  await tmux("send-keys", "-t", "renamed-session:0", "C-c");
  await tmux("send-keys", "-t", "renamed-session:0", `${shQuote(realTmux)} -S ${shQuote(socket)} wait-for -S returned`, "Enter");
  await tmux("wait-for", "returned");
  assert.equal((await snapshot()).find((row) => row.window === 0).command, "bash");
});

test("termination closes grouped internal views and preserves unrelated sessions", async () => {
  const { terminationCommand } = await import("../lib/tmux.js");
  const socket = `pzza-termination-${process.pid}-${Date.now()}`;
  const exec = promisify(childProcess.execFile);
  const tmux = (...args) => exec("tmux", ["-L", socket, ...args]);
  const terminate = (name, window) => exec("sh", ["-c", terminationCommand(name, window).replaceAll("tmux ", `tmux -L ${socket} `)]);
  try {
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "sleep 120");
    await tmux("new-window", "-t", "=work:", "sleep 120");
    await tmux("new-session", "-d", "-t", "=work", "-s", "pzza-v-test");
    await tmux("new-session", "-d", "-s", "work-extra", "sleep 120");
    await tmux("new-session", "-d", "-t", "=work-extra", "-s", "pzza-v-unrelated");
    await terminate("work", 1);
    assert.equal((await tmux("list-windows", "-t", "=work", "-F", "#{window_index}")).stdout.trim(), "0");
    await assert.rejects(terminate("wor"));
    await tmux("has-session", "-t", "=work");
    const terminatedWindow = (await tmux("display-message", "-p", "-t", "=work:", "#{window_id}")).stdout.trim();
    await terminate("work");
    assert.ok(!(await tmux("list-windows", "-a", "-F", "#{window_id}")).stdout.trim().split("\n").includes(terminatedWindow));
    await assert.rejects(tmux("has-session", "-t", "=work"));
    await assert.rejects(tmux("has-session", "-t", "=pzza-v-test"));
    await tmux("has-session", "-t", "=work-extra");
    await tmux("has-session", "-t", "=pzza-v-unrelated");
    await assert.rejects(terminate("work"));
  } finally {
    await tmux("kill-server").catch(() => {});
  }
});

test("rename renames the real session or window, frees the old name and refuses a taken one", async () => {
  const { renameCommand, RENAME_TAKEN_EXIT, RENAME_GONE_EXIT } = await import("../lib/tmux.js");
  const socket = `pzza-rename-${process.pid}-${Date.now()}`;
  const exec = promisify(childProcess.execFile);
  const tmux = (...args) => exec("tmux", ["-L", socket, ...args]);
  const rename = (name, newName, window, windowId) =>
    exec("sh", ["-c", renameCommand(name, newName, window, "", windowId).replaceAll("tmux ", `tmux -L ${socket} `)]);
  const exitOf = (promise) => promise.then(() => 0, (error) => error.code);
  try {
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "sleep 120");
    await tmux("new-window", "-t", "=work:", "sleep 120");
    await tmux("new-session", "-d", "-t", "=work", "-s", "pzza-v-test");
    await tmux("new-session", "-d", "-s", "other", "sleep 120");
    const sessionId = (await tmux("display-message", "-p", "-t", "=work:", "#{session_id}")).stdout.trim();

    await rename("work", "api server");
    assert.equal((await tmux("display-message", "-p", "-t", "=api server:", "#{session_id}")).stdout.trim(), sessionId);
    await assert.rejects(tmux("has-session", "-t", "=work"), "the old name is free");
    // A grouped view keeps showing the renamed session's windows.
    assert.equal((await tmux("list-windows", "-t", "=pzza-v-test", "-F", "#{window_index}")).stdout.trim(), "0\n1");
    // The old name can be used for a new session right away.
    await tmux("new-session", "-d", "-s", "work", "sleep 120");
    await tmux("kill-session", "-t", "=work");

    assert.equal(await exitOf(rename("api server", "other")), RENAME_TAKEN_EXIT);
    await tmux("has-session", "-t", "=api server");
    assert.equal(await exitOf(rename("missing", "anything")), RENAME_GONE_EXIT);
    // A prefix never matches another session.
    assert.equal(await exitOf(rename("api", "anything")), RENAME_GONE_EXIT);
    await assert.rejects(tmux("has-session", "-t", "=anything"));

    const windowId = (await tmux("display-message", "-p", "-t", "=api server:1", "#{window_id}")).stdout.trim();
    await rename("api server", "logs", 1, windowId);
    assert.equal((await tmux("display-message", "-p", "-t", windowId, "#{window_name}\t#{automatic-rename}")).stdout.trim(), "logs\t0");
    assert.equal(await exitOf(rename("other", "nope", 0, windowId)), RENAME_GONE_EXIT, "the window id must belong to the session");
    // A name that starts like a flag is still a name.
    await rename("api server", "-dash", 0);
    assert.equal((await tmux("display-message", "-p", "-t", "=api server:0", "#{window_name}")).stdout.trim(), "-dash");
    await rename("api server", "main", 0);
    assert.equal((await tmux("display-message", "-p", "-t", "=api server:0", "#{window_name}")).stdout.trim(), "main");
    assert.equal(await exitOf(rename("missing", "main", 0)), RENAME_GONE_EXIT);

    await rename("api server", "-flag like");
    await tmux("has-session", "-t", "=-flag like");

    for (const [name, newName, window, id] of [["work\nx", "a"], ["work", "a\nb"], ["work", "", undefined], ["work", "a", -1], ["work", "a", 1, "@1;x"]]) {
      assert.throws(() => renameCommand(name, newName, window, "", id), /invalid/);
    }
  } finally {
    await tmux("kill-server").catch(() => {});
  }
});

test("a tile that still knows a renamed session by an old name follows it instead of creating an empty one", async () => {
  const { renameCommand } = await import("../lib/tmux.js");
  const { followRenamedScript, parsePreviousNames, followedNames, PREVIOUS_NAMES_OPTION, RENAMED_OSC } = await import("../lib/session-follow.js");
  const socket = `pzza-follow-${process.pid}-${Date.now()}`;
  const exec = promisify(childProcess.execFile);
  const tmux = (...args) => exec("tmux", ["-L", socket, ...args]);
  const local = (script) => script.replaceAll("tmux ", `tmux -L ${socket} `);
  const rename = (name, newName) => exec("sh", ["-c", local(renameCommand(name, newName, undefined, ""))]);
  // What an attach resolves: the id it follows (and the hint it prints), or nothing.
  const follow = async (name) => {
    const { stdout } = await exec("sh", ["-c", `${followRenamedScript(`tmux -L ${socket}`, name)}printf '|%s' "$pzza_follow"`]);
    const [hint, id] = stdout.split("|");
    return { hint, id };
  };
  const previous = async () => parsePreviousNames((await tmux("-u", "list-sessions", "-F", `#{session_name}\t#{${PREVIOUS_NAMES_OPTION}}`)).stdout);
  try {
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "sleep 120");
    await tmux("new-session", "-d", "-s", "other", "sleep 120");
    const id = (await tmux("display-message", "-p", "-t", "=work:", "#{session_id}")).stdout.trim();
    assert.deepEqual(await follow("work"), { hint: "", id: "" }, "a live name is attached as it is");

    await rename("work", "api server");
    await rename("api server", "it's -third");
    assert.deepEqual(await previous(), [{ name: "it's -third", previous: ["work", "api server"] }, { name: "other", previous: [] }]);
    for (const name of ["work", "api server"]) {
      assert.deepEqual(await follow(name), { hint: `\x1b]${RENAMED_OSC};renamed\x07`, id }, name);
    }
    assert.deepEqual(await follow("never existed"), { hint: "", id: "" });
    assert.deepEqual(followedNames(await previous(), ["work", "other", "gone"]), [["work", "it's -third"]]);

    // A name taken again belongs to its new session: no tile follows the old one there.
    await tmux("new-session", "-d", "-s", "work", "sleep 120");
    assert.deepEqual(await follow("work"), { hint: "", id: "" });
    // Renaming another session to an old name marks it as taken in every list.
    await tmux("kill-session", "-t", "=work");
    await rename("other", "api server");
    assert.deepEqual(await previous(), [{ name: "api server", previous: ["other"] }, { name: "it's -third", previous: ["work"], taken: ["api server"] }]);
    assert.deepEqual(await follow("api server"), { hint: "", id: "" });
    // A tile that missed both renames still finds its own session, and moves out of the way first.
    assert.deepEqual(followedNames(await previous(), ["other", "api server"]), [["api server", "it's -third"], ["other", "api server"]]);
    assert.deepEqual(followedNames(await previous(), ["api server"]), []);
    await rename("api server", "last");
    assert.deepEqual(followedNames(await previous(), ["other", "api server"]), [["other", "last"], ["api server", "it's -third"]]);
    await rename("last", "api server");
    // Three in a row, then two that swapped names: nobody is left without a session.
    assert.deepEqual(followedNames([{ name: "d", previous: [], taken: ["c"] }, { name: "c", previous: [], taken: ["b"] }, { name: "b", previous: ["a"] }], ["a", "b", "c"]), [["c", "d"], ["b", "c"], ["a", "b"]]);
    assert.deepEqual(followedNames([{ name: "a", previous: [], taken: ["b"] }, { name: "b", previous: ["t"], taken: ["a"] }], ["a", "b"]), []);

    // A real attach under the old name joins the renamed session, and nothing named "work" appears.
    const script = `${followRenamedScript(`tmux -L ${socket}`, "work")}[ -n "$pzza_follow" ] && tmux -L ${socket} new-session -d -t "$pzza_follow" -s pzza-v-follow-test`;
    await exec("sh", ["-c", script]);
    assert.equal((await tmux("display-message", "-p", "-t", "=pzza-v-follow-test:", "#{session_group}")).stdout.trim(), "it's -third");
    await assert.rejects(tmux("has-session", "-t", "=work"));
  } finally {
    await tmux("kill-server").catch(() => {});
  }
});

test("termination preserves device scope and propagates remote failure", async (t) => {
  const { terminationCommand, terminateSession } = await import("../lib/tmux.js");
  const requests = [];
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    assert.equal(options.timeout, 15_000);
    requests.push({ command, args });
    callback(args.includes("offline-device") ? new Error("unreachable") : null);
  });
  syncBuiltinESMExports();
  try {
    await terminateSession("same-name", undefined, "fixture-device");
    assert.equal(requests[0].command, "ssh");
    assert.equal(requests[0].args.at(-2), "fixture-device");
    await assert.rejects(terminateSession("same-name", undefined, "offline-device"), /Could not close/);
    await assert.rejects(terminateSession("same-name", undefined, "-bad-host"), /invalid host/);
    assert.equal(requests.length, 2);
    assert.throws(() => terminationCommand("bad\nname"), /invalid session/);
    assert.throws(() => terminationCommand("valid", -1), /invalid window/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("receiver scans, icons and termination distinguish explicit local from default and named remote targets", async () => {
  const exec = promisify(childProcess.execFile);
  const script = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const calls = [];
    childProcess.execFile = (command, args, options, callback) => {
      calls.push({ command, host: command === 'ssh' ? args.at(-2) : '', timeout: options.timeout });
      if (command === 'ssh') shared.push(args.includes('ControlPath=~/.ssh/pzza-mux-%C'));
      callback(null);
    };
    const shared = [];
    syncBuiltinESMExports();
    const { terminateSession, scanSessions, sessionActivity, listWindows, listPreviousNames } = await import('./server/lib/tmux.js');
    await terminateSession('same-name', undefined, '');
    await terminateSession('same-name');
    await terminateSession('same-name', undefined, 'other-device');
    await scanSessions('');
    await scanSessions();
    await scanSessions('other-device');
    await sessionActivity('');
    await sessionActivity();
    await sessionActivity('other-device');
    process.stdout.write(JSON.stringify(calls));
    // What a refresh asks again and again opens no connection of its own.
    shared.length = 0;
    for (const list of [scanSessions, listWindows, listPreviousNames, sessionActivity]) await list('polled-device');
    if (shared.join() !== 'true,true,true,true') throw new Error('not shared: ' + shared);
  `;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, PZZA_SERVER_HOST: "default-device" }, timeout: 5000,
  });
  assert.deepEqual(JSON.parse(stdout), [
    { command: "sh", host: "", timeout: 15_000 },
    { command: "ssh", host: "default-device", timeout: 15_000 },
    { command: "ssh", host: "other-device", timeout: 15_000 },
    { command: "sh", host: "", timeout: 15_000 },
    { command: "ssh", host: "default-device", timeout: 15_000 },
    { command: "ssh", host: "other-device", timeout: 15_000 },
    // No panes listed: there is no terminal whose processes need reading.
    { command: "tmux", host: "", timeout: 3_000 },
    { command: "ssh", host: "default-device", timeout: 9_000 },
    { command: "ssh", host: "other-device", timeout: 9_000 },
  ]);
});

test("duplicate starts an independent shell in the selected window's live folder", async (t) => {
  const { duplicationCommand } = await import("../lib/tmux.js");
  const root = await realpath(await mkdtemp("/tmp/pzza-duplicate-"));
  const socket = path.join(root, "socket");
  const realTmux = (await run("sh", ["-c", "command -v tmux"])).stdout.trim();
  const tmux = (...args) => run(realTmux, ["-S", socket, ...args]);
  t.after(async () => {
    await tmux("kill-server").catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "bin");
  const cwd = path.join(root, "folder with 'quotes' and $(literal)");
  await mkdir(bin);
  await mkdir(cwd);
  await writeFile(path.join(bin, "tmux"), `#!/bin/sh\nexec ${shQuote(realTmux)} -S ${shQuote(socket)} "$@"\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "source", "-c", root, "exec /bin/sh");
  await tmux("set-option", "-g", "default-shell", "/bin/sh");
  await tmux("new-window", "-d", "-t", "source:1", "-c", cwd);
  await tmux("send-keys", "-t", "=source:1", `${shQuote(realTmux)} -S ${shQuote(socket)} wait-for -S source-ready`, "Enter");
  await tmux("wait-for", "source-ready");
  const sourcePane = (await tmux("display-message", "-p", "-t", "=source:1", "#{pane_id}")).stdout.trim();
  const result = await run("sh", ["-c", duplicationCommand("source", 1, "source Copy")], { env });
  assert.equal(result.stdout, `source Copy\n${cwd}`, "the readable name first, then the folder");
  // A second copy takes the next free readable name.
  assert.equal((await run("sh", ["-c", duplicationCommand("source", 1, "source Copy")], { env })).stdout, `source Copy 2\n${cwd}`);
  await tmux("kill-session", "-t", "=source Copy 2");
  await tmux("send-keys", "-t", "=source Copy:", `${shQuote(realTmux)} -S ${shQuote(socket)} wait-for -S copy-ready`, "Enter");
  await tmux("wait-for", "copy-ready");
  assert.equal((await tmux("display-message", "-p", "-t", "=source Copy:", "#{pane_current_path}")).stdout.trim(), cwd);
  assert.notEqual((await tmux("display-message", "-p", "-t", "=source Copy:", "#{pane_id}")).stdout.trim(), sourcePane);
  assert.equal((await tmux("display-message", "-p", "-t", "=source Copy:", "#{session_group}")).stdout.trim(), "");
  await tmux("kill-session", "-t", "=source Copy");
  assert.equal((await tmux("display-message", "-p", "-t", "=source:1", "#{pane_id}")).stdout.trim(), sourcePane);
  await assert.rejects(run("sh", ["-c", duplicationCommand("missing", undefined, "missing-copy")], { env }));
  await assert.rejects(tmux("has-session", "-t", "=missing-copy"));
  for (const [name, window, copy] of [["source\nother", 1, "copy"], ["source", -1, "copy"], ["source", 1, "-bad;copy"]]) {
    assert.throws(() => duplicationCommand(name, window, copy), /invalid/);
  }
});

test("duplicate routes to the source host, names the copy readably and reports failures", async (t) => {
  const { duplicateSession } = await import("../lib/tmux.js");
  const calls = [];
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push({ command, args });
    assert.ok(options.timeout <= 15000);
    callback(args.includes("offline-device") ? new Error("failed") : null, "source Copy 2\n/projects/live");
  });
  syncBuiltinESMExports();
  try {
    const first = await duplicateSession("source", 3, "fixture-device");
    await duplicateSession("source", 3, "fixture-device");
    // The device picks the free name; the result carries it, never a random id.
    assert.equal(first.name, "source Copy 2");
    assert.equal(first.cwd, "/projects/live");
    assert.match(calls[0].args.at(-1), /copy=\\0047source Copy\\0047/);
    assert.equal(calls[0].command, "ssh");
    assert.ok(calls[0].args.includes("fixture-device"));
    assert.match(calls[0].args.at(-1), /=source:3/);
    await duplicateSession("source", undefined, "");
    assert.equal(calls[2].command, "sh");
    await assert.rejects(duplicateSession("source", undefined, "offline-device"), /Could not duplicate/);
    await assert.rejects(duplicateSession("source", undefined, "-bad-host"), /invalid host/);
    assert.equal(calls.length, 4);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

const scopedProcessLine = (pid, ppid, pgid, tpgid, tty, command) =>
  `${pid} ${ppid} ${pgid} ${tpgid} ${tty} ${process.platform === "darwin" ? "Tue Nov 10 16:07:42 2026 " : ""}${command}\n`;

test("activity probe reads only pane terminals and falls back to every process when a chain leaves them", async (t) => {
  const { probeSessionSnapshot, processSnapshotComplete } = await import("../lib/session-activity.js");
  const calls = [];
  let scoped = "";
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls.push(command === "ps" ? `ps ${args[0]}` : command);
    if (command === "tmux") return callback(null, "work\t0\t1\t1\t500\t/dev/ttys009\tzsh\t1700000000\t1\t/tmp\n");
    if (command === "ps" && args[0] === "-t") {
      assert.equal(args[1], "/dev/ttys009");
      return callback(null, scoped);
    }
    if (command === "ps" && args[0] === "-ax") return callback(null, scopedProcessLine(500, 400, 500, 500, "ttys009", "-zsh"));
    callback(new Error("unexpected"));
  });
  syncBuiltinESMExports();
  try {
    // The pane root is missing from its own terminal: read every process.
    const fallback = await probeSessionSnapshot([], undefined);
    assert.deepEqual(calls.splice(0), ["tmux", "ps -t", "ps -ax"]);
    assert.equal(fallback.rows[0].command, "zsh");
    assert.deepEqual(fallback.panes.map((pane) => [pane.cwd, pane.created]), [["/tmp", 1700000000]]);
    scoped = scopedProcessLine(500, 400, 500, 500, "ttys009", "-zsh");
    assert.deepEqual((await probeSessionSnapshot([], undefined)).rows, fallback.rows);
    assert.deepEqual(calls.splice(0), ["tmux", "ps -t"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  const panes = [pane({ pid: 10, tty: "/dev/pts/1" })];
  const shell = processRow();
  assert.equal(processSnapshotComplete(panes, [shell, processRow({ pid: 20, ppid: 10, pgid: 20 })]), true);
  // An orphan reparented to init ends its chain the same way in both snapshots.
  assert.equal(processSnapshotComplete(panes, [shell, processRow({ pid: 20, ppid: 1, pgid: 20 })]), true);
  assert.equal(processSnapshotComplete(panes, [shell, processRow({ pid: 20, ppid: 77, pgid: 20 })]), false);
  assert.equal(processSnapshotComplete(panes, [processRow({ pid: 20, ppid: 10, pgid: 20 })]), false);
});

test("a scoped activity probe detects the agent of every pane in one session, not only active ones", async (t) => {
  const { probeSessionSnapshot } = await import("../lib/session-activity.js");
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    if (command === "tmux") {
      return callback(null, [
        "work\t0\t1\t1\t500\t/dev/ttys009\tzsh\t1700000000\t1\t/tmp/a",
        "work\t0\t1\t0\t600\t/dev/ttys010\tclaude\t1700000000\t1\t/tmp/b",
        "other\t0\t1\t1\t700\t/dev/ttys011\tclaude\t1700000000\t1\t/tmp/c",
      ].join("\n") + "\n");
    }
    if (command === "ps" && args[0] === "-t") {
      assert.equal(args[1], "/dev/ttys009,/dev/ttys010", "only the session's own terminals are read");
      return callback(null, scopedProcessLine(500, 400, 500, 500, "ttys009", "-zsh") + scopedProcessLine(600, 400, 600, 610, "ttys010", "-zsh") + scopedProcessLine(610, 600, 610, 610, "ttys010", "claude"));
    }
    callback(new Error("unexpected"));
  });
  syncBuiltinESMExports();
  try {
    const scoped = await probeSessionSnapshot([], undefined, { session: "work" });
    assert.deepEqual(scoped.rows.map((row) => [row.session, row.window, row.command]), [["work", 0, "zsh"], ["work", 0, "claude"]]);
    assert.deepEqual(scoped.panes.map((pane) => [pane.pid, pane.cwd]), [[500, "/tmp/a"], [600, "/tmp/b"]]);
    const windowOnly = await probeSessionSnapshot([], undefined, { session: "work", window: 1 });
    assert.deepEqual(windowOnly.rows, []);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("real activity probe matches a full process snapshot and reads each agent process once", { skip: process.platform !== "darwin", timeout: 20_000 }, async (t) => {
  const { probeSessionSnapshot } = await import("../lib/session-activity.js");
  const root = await mkdtemp("/tmp/pzza-scoped-");
  const socket = path.join(root, "socket");
  const realTmux = (await run("sh", ["-c", "command -v tmux"])).stdout.trim();
  const realPs = (await run("sh", ["-c", "command -v ps"])).stdout.trim();
  const tmux = (...args) => run(realTmux, ["-S", socket, ...args]);
  t.after(async () => {
    await tmux("kill-server").catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "tmux"), `#!/bin/sh\nexec ${shQuote(realTmux)} -S ${shQuote(socket)} "$@"\n`, { mode: 0o700 });
  // The baseline reads every process on the device, as the probe used to.
  await writeFile(path.join(bin, "ps"), `#!/bin/sh\nif [ "$1" = "-t" ]; then shift 2; exec ${shQuote(realPs)} -ax "$@"; fi\nexec ${shQuote(realPs)} "$@"\n`, { mode: 0o700 });
  const scripts = [];
  for (const [packageName, filename, signal] of [["@anthropic-ai/claude-code", "cli.js", "claude-ready"], ["@openai/codex", "bin/codex.js", "codex-ready"]]) {
    const script = path.join(root, "node_modules", packageName, filename);
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, `require("node:child_process").execFileSync(${JSON.stringify(realTmux)}, ["-S", ${JSON.stringify(socket)}, "wait-for", "-S", ${JSON.stringify(signal)}]); setInterval(() => {}, 1000);\n`);
    scripts.push(script);
  }
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "agents", "bash --noprofile --norc");
  await tmux("send-keys", "-t", "agents:0", `${shQuote(process.execPath)} ${shQuote(scripts[0])} --model claude-sonnet-4-5`, "Enter");
  await tmux("wait-for", "claude-ready");
  await tmux("new-window", "-t", "agents", "bash --noprofile --norc");
  await tmux("send-keys", "-t", "agents:1", `${shQuote(process.execPath)} ${shQuote(scripts[1])}`, "Enter");
  await tmux("wait-for", "codex-ready");
  await tmux("new-window", "-t", "agents", "bash --noprofile --norc");
  const baseline = JSON.parse((await run(process.execPath, ["-e", ACTIVITY_PROBE_SCRIPT], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })).stdout);
  assert.deepEqual(baseline.map((row) => [row.window, row.command, row.effectiveModel]), [[0, "claude", "claude-sonnet-4-5"], [1, "codex", null], [2, "bash", null]]);

  const original = childProcess.execFile;
  const spawned = [];
  const mock = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    spawned.push(command === "ps" ? `ps ${args[0]}` : command);
    return original(command, args, options, callback);
  });
  // Both agent processes count as settled, so their reads are remembered.
  const clock = t.mock.method(Date, "now", () => Date.prototype.getTime.call(new Date()) + 11_000);
  syncBuiltinESMExports();
  try {
    const cache = new Map();
    const first = await probeSessionSnapshot(["-S", socket], cache);
    assert.deepEqual(spawned.splice(0), ["tmux", "ps -t", "python3", "ps -ww"]);
    const second = await probeSessionSnapshot(["-S", socket], cache);
    assert.deepEqual(spawned.splice(0), ["tmux", "ps -t"]);
    assert.deepEqual(first.rows, baseline);
    assert.deepEqual(second.rows, baseline);
    assert.equal(cache.size, 2);
  } finally {
    clock.mock.restore();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("the activity probe tells which program takes several pasted lines as one message", { timeout: 20_000 }, async (t) => {
  const root = await realpath(await mkdtemp("/tmp/pzza-paste-"));
  const socket = path.join(root, "socket");
  const tmux = (...args) => run("tmux", ["-S", socket, ...args]);
  t.after(async () => {
    await tmux("kill-server").catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "takes", "printf '\\033[?2004h'; tmux wait-for -S ready; exec cat");
  await tmux("wait-for", "ready");
  await tmux("new-session", "-d", "-s", "plain", "exec cat");
  // An older tmux does not know: then nothing is claimed.
  const known = (await tmux("display-message", "-p", "-t", "=plain:", "#{bracket_paste_flag}")).stdout.trim() === "0";
  const { probeSessionSnapshot } = await import("../lib/session-activity.js");
  const { rows } = await probeSessionSnapshot(["-S", socket], undefined);
  assert.deepEqual(rows.map((row) => [row.session, row.paste]).sort(), known ? [["plain", false], ["takes", true]] : [["plain", undefined], ["takes", undefined]]);
  // Another device's answer keeps it, and nothing but a yes or no.
  const remote = (paste) => detectSessionActivity([{ session: "api", window: 0, active: true, paneActive: true, paneCount: 1, command: "node", paste }], [])[0].paste;
  assert.deepEqual([true, false, "1", undefined].map(remote), [true, false, undefined, undefined]);
});

test("real activity probe reports the conversation of each Claude Code process from its own session file", { skip: process.platform !== "darwin", timeout: 20_000 }, async (t) => {
  const root = await realpath(await mkdtemp("/tmp/pzza-claude-session-"));
  const socket = path.join(root, "socket");
  const home = path.join(root, "home");
  const realTmux = (await run("sh", ["-c", "command -v tmux"])).stdout.trim();
  const tmux = (...args) => run(realTmux, ["-S", socket, ...args]);
  t.after(async () => {
    await tmux("kill-server").catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  for (const folder of [".claude", ".claude-alt"]) await mkdir(path.join(home, folder, "sessions"), { recursive: true });
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "tmux"), `#!/bin/sh\nexec ${shQuote(realTmux)} -S ${shQuote(socket)} "$@"\n`, { mode: 0o700 });
  // A stand-in for Claude Code that records itself the way Claude Code does:
  // `ps lstart` in the C locale and UTC, in its config folder's sessions/<pid>.json.
  const script = path.join(root, "node_modules", "@anthropic-ai/claude-code", "cli.js");
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, `const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const folder = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude");
const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8" }).trim();
const procStart = process.env.FAKE_STALE ? "Thu Jan  1 00:00:00 1970" : started;
fs.writeFileSync(path.join(folder, "sessions", process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId: process.env.FAKE_SESSION, cwd: "/Users/me/app", procStart, kind: "interactive", status: "idle", tmux: process.env.TMUX_PANE }));
execFileSync(${JSON.stringify(realTmux)}, ["-S", ${JSON.stringify(socket)}, "wait-for", "-S", process.env.FAKE_SIGNAL]);
setInterval(() => {}, 1000);
`);
  const conversations = ["11111111-2222-4333-8444-555555555555", "66666666-7777-4888-9999-aaaaaaaaaaaa", "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"];
  const start = async (window, environment, signal) => {
    if (window > 0) await tmux("new-window", "-t", "agents", "bash --noprofile --norc");
    await tmux("send-keys", "-t", `agents:${window}`, `env -u CLAUDE_CONFIG_DIR HOME=${shQuote(home)} FAKE_SIGNAL=${signal} ${environment} ${shQuote(process.execPath)} ${shQuote(script)}`, "Enter");
    await tmux("wait-for", signal);
  };
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "agents", "bash --noprofile --norc");
  await start(0, `FAKE_SESSION=${conversations[0]}`, "default-ready");
  await start(1, `CLAUDE_CONFIG_DIR=${shQuote(path.join(home, ".claude-alt"))} FAKE_SESSION=${conversations[1]}`, "account-ready");
  // A file whose start time is not this process's: a reused pid.
  await start(2, `FAKE_STALE=1 FAKE_SESSION=${conversations[2]}`, "stale-ready");
  const rows = JSON.parse((await run(process.execPath, ["-e", ACTIVITY_PROBE_SCRIPT], { timeout: 10_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } })).stdout);
  assert.deepEqual(rows.map((row) => [row.window, row.command, row.launch]), [
    [0, "claude", { mode: null, account: null, conversation: conversations[0], status: "idle" }],
    [1, "claude", { mode: null, account: path.join(home, ".claude-alt"), conversation: conversations[1], status: "idle" }],
    [2, "claude", undefined],
  ]);
});
