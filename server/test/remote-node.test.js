// Scripts for another device run in its login shell without a profile: Node.js
// is often not on that PATH, and zsh stops at a pattern that matches nothing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { deviceInfo } from "../lib/device-info.js";
import { runDeviceProbe } from "../lib/device-remote.js";
import { listPortDetails, terminateListener } from "../lib/ports.js";
import { remoteNodeCommand } from "../lib/shell.js";
import { writeIsolatedSh } from "./fixtures/remote-script.js";

const execute = promisify(execFile);
const SHELLS = ["/bin/sh", "/bin/zsh", "/bin/csh", "/bin/tcsh"].filter((shell) => existsSync(shell));

async function deviceHome(t, node) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-remote-node-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home with 'quotes'");
  await mkdir(path.join(home, path.dirname(node)), { recursive: true });
  await symlink(process.execPath, path.join(home, node));
  return { root, home };
}

for (const shell of SHELLS) {
  for (const node of [".local/bin/node", ".nvm/versions/node/v24.15.0/bin/node"]) {
    test(`${shell} finds ${node} on a device without node on its PATH`, async (t) => {
      const { root, home } = await deviceHome(t, node);
      // The only program on PATH is sh, and system-wide runtimes of the test machine stay out of the search.
      const bin = path.join(root, "bin");
      await mkdir(bin);
      await writeIsolatedSh(bin);
      const env = { HOME: home, PATH: bin };
      const { stdout } = await execute(shell, ["-c", remoteNodeCommand("console.log('it\\'s ' +\n (40 + 2) + !1)", "echo missing")], { env });
      assert.equal(stdout, "it's 42false\n");
      const without = await execute(shell, ["-c", remoteNodeCommand("console.log(1)", "echo missing")], { env: { ...env, HOME: "/nonexistent" } });
      assert.equal(without.stdout, "missing\n");
    });
  }

  test(`device details, probes and ports work through ${shell} with the agent's own Node.js`, async (t) => {
    const { root, home } = await deviceHome(t, ".local/bin/node");
    const bin = path.join(root, "bin");
    await mkdir(bin);
    // Stands in for ssh: runs the command as the device's shell would, and notes the options.
    await writeFile(path.join(bin, "ssh"), `#!/bin/sh
printf '%s\\n' "$*" | head -n 1 >> "$FAKE_HOME/calls"
for last; do :; done
HOME="$FAKE_HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin exec ${shell} -c "$last"
`, { mode: 0o700 });
    const original = { PATH: process.env.PATH, FAKE_HOME: process.env.FAKE_HOME };
    Object.assign(process.env, { PATH: `${bin}:${original.PATH}`, FAKE_HOME: home });
    t.after(() => {
      process.env.PATH = original.PATH;
      if (original.FAKE_HOME === undefined) delete process.env.FAKE_HOME;
      else process.env.FAKE_HOME = original.FAKE_HOME;
    });
    const host = `remote-node-${path.basename(shell)}`;
    assert.equal(await runDeviceProbe(host, async (options) => options.value, { value: "ok" }, {}), "ok");
    const info = await deviceInfo(host);
    assert.equal(info.error, null);
    assert.equal(info.info.hostname, os.hostname());
    if (["linux", "darwin"].includes(os.platform())) {
      assert.ok(Array.isArray(await listPortDetails(host)));
      // The Ports menu asks every few seconds: on the shared connection, not a new one each time.
      assert.match((await readFile(path.join(home, "calls"), "utf8")).trim().split("\n").at(-1), /ControlPath=~\/\.ssh\/pzza-mux-%C/);
      // The device's own reason, not "could not reach the device".
      await assert.rejects(terminateListener({ host, pid: 2147483647 }), /not listening on any port|Could not list listening ports/);
    }
  });
}
