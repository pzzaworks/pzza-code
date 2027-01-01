// The Add a device install hands a password-protected sudo to a terminal and
// waits for that run's result file on the device: only this run's result counts.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installAgent, needsTerminalLine, parseInstallResult } from "../lib/install.js";

const id = "0123456789abcdef0123456789abcdef";

test("only the waiting run's own result ends the wait", () => {
  assert.equal(parseInstallResult(`ok ${id}\n`, id), "ok");
  assert.equal(parseInstallResult(`failed ${id}`, id), "failed");
  // Nothing yet, or a result an earlier run left behind.
  assert.equal(parseInstallResult("", id), null);
  assert.equal(parseInstallResult("ok fedcba9876543210fedcba9876543210", id), null);
  assert.equal(parseInstallResult(`running ${id}`, id), null);
  assert.equal(parseInstallResult(`ok ${id.slice(1)}`, id), null);
});

test("the hand-off line carries the run id the dialog opens its terminal with", () => {
  assert.match(needsTerminalLine(id), new RegExp(`^==> NEEDS TERMINAL ${id}\\b`));
});

// Runs an install with a stand-in ssh on PATH; the transfer and the installer do what `cases` says.
async function install(t, cases, opts = {}, deps = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "ssh"), `#!/bin/sh
for last; do :; done
case "$last" in
  *pzza-ok) exit 0 ;;
  *"tar xzf"*) ${cases.transfer ?? "cat >/dev/null"} ;;
  *install.sh) ${cases.installer ?? "exit 0"} ;;
esac
`, { mode: 0o700 });
  const original = process.env.PATH;
  process.env.PATH = `${root}:${original}`;
  t.after(() => { process.env.PATH = original; });
  const server = createServer((_req, res) => installAgent({ target: "install-fixture", ...opts }, res, deps));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return (await fetch(`http://127.0.0.1:${server.address().port}`)).text();
}

test("a device that drops the transfer fails the install, not the server", { timeout: 20_000 }, async (t) => {
  assert.match(await install(t, { transfer: "exec 0<&-; exit 1" }), /ERROR: file transfer failed/);
});

test("an installer whose connection was killed is not reported as done", { timeout: 20_000 }, async (t) => {
  const output = await install(t, { installer: "kill -9 $$" });
  assert.match(output, /ERROR: installer exited/);
  assert.doesNotMatch(output, /DONE/);
});

test("installer output keeps a character that arrives in two parts", { timeout: 20_000 }, async (t) => {
  assert.match(await install(t, { installer: "printf 'kurulum t\\303'; sleep 0.3; printf '\\274m\\n'" }), /kurulum t\u00fcm\n/);
});

test("the port and key file of a new device are kept for every later connection", { timeout: 20_000 }, async (t) => {
  const asked = [];
  const remember = async (target, how) => { asked.push([target, how]); return "pzza-install-fixture-2222"; };
  const output = await install(t, {}, { port: 2222, identity: "/keys/device" }, { remember });
  assert.deepEqual(asked, [["install-fixture", { port: 2222, identity: "/keys/device" }]]);
  assert.match(output, /^==> DEVICE HOST pzza-install-fixture-2222$/m);
  assert.match(output, /DONE - agent installed/);
});

test("nothing is kept without a port or key, and a target that needs no name of its own gets none", { timeout: 20_000 }, async (t) => {
  let asked = 0;
  const remember = async (target) => { asked++; return target; };
  assert.doesNotMatch(await install(t, {}, {}, { remember }), /DEVICE HOST/);
  assert.equal(asked, 0);
  assert.doesNotMatch(await install(t, {}, { port: 22 }, { remember }), /DEVICE HOST/);
  assert.equal(asked, 1);
});

test("an install whose port could not be kept is not reported as done", { timeout: 20_000 }, async (t) => {
  const output = await install(t, {}, { port: 2222 }, { remember: async () => { throw new Error("read-only file system"); } });
  assert.match(output, /ERROR: the agent is installed, but .*read-only file system/);
  assert.doesNotMatch(output, /DONE/);
});
