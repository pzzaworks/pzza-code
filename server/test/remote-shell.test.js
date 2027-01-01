// Commands for another device, run here by the shells its user may have.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { remoteShell } from "../lib/remote-shell.js";
import { remoteNodeCommand } from "../lib/shell.js";

const skip = os.platform() === "win32";
const run = (shell, command) => execFileSync(shell, ["-c", command], { encoding: "utf8", env: { HOME: os.tmpdir(), PATH: "/usr/bin:/bin" } });

test("a script and its arguments arrive unchanged under any login shell", { skip }, () => {
  const command = remoteShell(`printf '%s|' "$@"\nprintf '%s' "it's \\\\ here!"`, ["a b", "it's", "c!d", "line\nbreak"]);
  for (const shell of ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/csh", "/bin/tcsh"].filter((path) => existsSync(path))) {
    assert.equal(run(shell, command), "a b|it's|c!d|line\nbreak|it's \\ here!", shell);
  }
});

test("programs from Homebrew and Docker are found although ssh reads no login profile", { skip }, () => {
  assert.equal(run("/bin/sh", remoteShell(`sh -c 'printf %s "$PATH"'`)), "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin");
});

test("a probe keeps the device's own Node.js and still finds those programs", { skip }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pzza-remote-shell-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".local/bin"), { recursive: true });
  await symlink(process.execPath, path.join(home, ".local/bin/node"));
  const out = execFileSync("/bin/sh", ["-c", remoteNodeCommand("console.log(process.argv0 + ' ' + process.env.PATH)", "echo missing")], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
  assert.equal(out, `${home}/.local/bin/node /usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin\n`);
});
