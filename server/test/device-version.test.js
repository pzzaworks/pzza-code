import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { deviceVersion, deviceVersionRouter, isBehind } from "../lib/device-version.js";
import { runDeviceShell } from "../lib/device-remote.js";

test("only an older version is behind, so two computers never replace each other's agent", () => {
  assert.equal(isBehind("0.3.9", "0.3.10"), true);
  assert.equal(isBehind("0.3.10", "0.3.10"), false);
  assert.equal(isBehind("0.4.0", "0.3.10"), false);
  assert.equal(isBehind("1.0.0", "0.9.9"), false);
  assert.equal(isBehind(null, "0.3.10"), true);
  // A server that runs on its own knows no version to bring anyone to.
  assert.equal(isBehind("0.3.9", ""), false);
  assert.equal(isBehind(null, ""), false);
});

test("a device tells its version, that it has none yet, or that PzzaCode is not there", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-version-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // The real script, run here with another home folder.
  const exec = (command, args, options, done) => execFile(command, args, { ...options, env: { ...process.env, HOME: home } }, done);
  const read = () => deviceVersion("", { own: "0.3.10", run: (host, script) => runDeviceShell(host, script, [], { exec }) });
  assert.deepEqual(await read(), { installed: false, version: null, current: "0.3.10", behind: false });
  const agent = path.join(home, "pzzacode-agent");
  fs.mkdirSync(path.join(agent, "server"), { recursive: true });
  fs.writeFileSync(path.join(agent, "server", "index.js"), "");
  assert.deepEqual(await read(), { installed: true, version: null, current: "0.3.10", behind: true });
  fs.writeFileSync(path.join(agent, "version"), "0.3.10\n");
  assert.deepEqual(await read(), { installed: true, version: "0.3.10", current: "0.3.10", behind: false });
  fs.writeFileSync(path.join(agent, "version"), "not a version\n");
  assert.deepEqual(await read(), { installed: true, version: null, current: "0.3.10", behind: true });
});

test("the route needs another device and passes nothing else on", async () => {
  const ask = async (query) => {
    let answer;
    const handled = await deviceVersionRouter({ method: "GET" }, {}, new URL(`http://localhost/agent/version${query}`), (_res, status, body) => { answer = { status, body }; }, async (host) => ({ host }));
    assert.equal(handled, true);
    return answer;
  };
  assert.deepEqual(await ask("?host=server"), { status: 200, body: { host: "server" } });
  assert.equal((await ask("")).status, 400);
  assert.equal((await ask("?host=")).status, 400);
  assert.equal((await ask("?host=-oProxyCommand%3Dx")).status, 400);
});

// The app's side, with its neighbours left out: the steps are given to it.
const bundled = await build({
  entryPoints: [new URL("../../src/deviceUpdates.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "node", define: { __APP_VERSION__: '"0.3.10"' },
  plugins: [{ name: "neighbours", setup(b) {
    b.onResolve({ filter: /^(\.\/(deviceAgentUpdate|devices|serverApi|state\/notifications|state\/store)|zustand)$/ }, ({ path: name }) => ({ path: name, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "const none = () => { throw new Error('not part of this test'); }; export const create = () => () => none; export { none as updateDeviceAgent, none as deviceHost, none as noticeDeviceFor, none as fetchDeviceVersion, none as notify, none as useStore }; export const THIS_MAC = {};" }));
  } }],
});
const { bringUp, isDue } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);

const at = (version, behind, installed = true) => ({ installed, version, current: "0.3.10", behind });
function steps(reads, result) {
  const phases = [], installs = [];
  return { phases, installs, steps: {
    read: async () => { const next = reads.shift(); if (next instanceof Error) throw next; return next; },
    install: async (host, options) => { installs.push([host, options]); return result; },
    set: ({ phase }) => phases.push(phase),
  } };
}

test("a device that is behind is updated, and only then", async () => {
  const old = steps([at("0.3.9", true), at("0.3.10", false)], { ok: true, terminal: false, error: null });
  assert.deepEqual(await bringUp("server", false, old.steps), { phase: "current", tried: true, version: "0.3.10", error: null });
  assert.deepEqual(old.phases, ["updating", "current"]);
  assert.deepEqual(old.installs, [["server", { ask: false }]]);
  for (const [found, phase] of [[at("0.3.10", false), "current"], [at("0.4.0", false), "current"], [at(null, false, false), "none"], [new Error("off"), "unreachable"]]) {
    const other = steps([found], null);
    const ended = await bringUp("server", false, other.steps);
    assert.equal(ended.phase, phase);
    assert.equal(ended.tried, false);
    assert.deepEqual(other.installs, []);
  }
});

test("a password, a failed install and a silent agent are told apart", async () => {
  const end = async (result, after) => (await bringUp("server", false, steps([at("0.3.9", true), after], result).steps));
  assert.equal((await end({ ok: false, terminal: true, error: null })).phase, "password");
  assert.deepEqual(await end({ ok: false, terminal: false, error: "npm failed" }), { phase: "failed", tried: true, version: "0.3.9", error: "npm failed" });
  assert.equal((await end({ ok: true, terminal: false, error: null }, at("0.3.9", true))).phase, "failed");
});

test("a device that was off is asked every round, one that is current never again", () => {
  const known = (phase, ago) => ({ phase, version: null, error: null, at: 10_000_000 - ago });
  assert.equal(isDue(undefined, 10_000_000), true);
  assert.equal(isDue(known("unreachable", 0), 10_000_000), true);
  for (const phase of ["checking", "current", "updating", "password"]) assert.equal(isDue(known(phase, 9_000_000), 10_000_000), false);
  assert.equal(isDue(known("failed", 60_000), 10_000_000), false);
  assert.equal(isDue(known("failed", 3_600_000), 10_000_000), true);
});

test("without asking, a password ends the update and opens nothing", async () => {
  const built = await build({
    entryPoints: [new URL("../../src/deviceAgentUpdate.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "node",
    plugins: [{ name: "neighbours", setup(b) {
      b.onResolve({ filter: /^\.\/(devices|serverApi|sessionActions)$/ }, ({ path: name }) => ({ path: name, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "const none = () => { throw new Error('a terminal opened'); }; export const THIS_MAC = {}; export const installAgent = (...args) => globalThis.pzzaInstall(...args); export { none as createSessionInApp, none as creationIdle, none as enqueueLaunch, none as takenSessionNames, none as uniqueSessionName };" }));
    } }],
  });
  const { updateDeviceAgent } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  const line = `==> NEEDS TERMINAL ${"a".repeat(32)} - type the device password\n`;
  const password = { ok: false, terminal: true, error: null };
  try {
    // The stream stays open until it is stopped, or ends right after the line.
    globalThis.pzzaInstall = (_opts, onLog, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))); onLog(line); });
    assert.deepEqual(await updateDeviceAgent("server", { ask: false }), password);
    globalThis.pzzaInstall = async (_opts, onLog) => onLog(line);
    assert.deepEqual(await updateDeviceAgent("server", { ask: false }), password);
    globalThis.pzzaInstall = async (_opts, onLog) => onLog("ERROR: npm failed\n");
    assert.deepEqual(await updateDeviceAgent("server", { ask: false }), { ok: false, terminal: false, error: "npm failed" });
  } finally { delete globalThis.pzzaInstall; }
});
