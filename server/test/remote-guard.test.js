// The shell check every remote file request starts with, run by a real sh with
// this machine's own tools: GNU ones resolve a missing path, those of macOS do not.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { remoteGuard } from "../lib/paths.js";

const exec = promisify(execFile);

test("a path that does not exist is resolved through its nearest folder, and every rule still applies", { timeout: 20000 }, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pzza-guard-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), outside = path.join(root, "outside");
  for (const dir of [path.join(home, "code"), path.join(home, ".ssh"), outside]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(home, "notes.txt"), "x");
  await fs.symlink(path.join(home, "code"), path.join(home, "link"));
  await fs.symlink(outside, path.join(home, "out"));
  const resolve = async (p, options) => {
    const { stdout } = await exec("/bin/sh", ["-c", `${remoteGuard(p, options)}printf '%s' "$p"`], { env: { ...process.env, HOME: home } })
      .catch((error) => { assert.equal(error.code, 3, error.stderr); return error; });
    return stdout.trim();
  };
  assert.equal(await resolve("~/code"), path.join(home, "code"));
  assert.equal(await resolve("~/gone.txt"), path.join(home, "gone.txt"));
  assert.equal(await resolve("~/it's gone/a b/c.txt"), path.join(home, "it's gone/a b/c.txt"));
  assert.equal(await resolve(path.join(home, "gone", "deeper")), path.join(home, "gone/deeper"));
  assert.equal(await resolve("~/link/new.ts"), path.join(home, "code/new.ts"), "a link on the way is followed");

  const denied = "PZZA_DENIED";
  assert.equal(await resolve("/no/such/folder"), denied);
  assert.equal(await resolve("~/out/new.txt"), denied, "a link out of home stays out");
  assert.equal(await resolve(path.join(outside, "new.txt")), denied);
  assert.equal(await resolve("~/.ssh/new_key"), denied);
  assert.equal(await resolve("~/.aws/./credentials"), denied);
  assert.equal(await resolve("~/.config/.//pzzacode/agent-token"), denied, "empty and dot parts hide nothing");
  assert.equal(await resolve("~/.ssh/new_key", { listOnly: true }), path.join(home, ".ssh/new_key"));
  // Where .SSH is the same folder as .ssh, its own name counts.
  if (await fs.stat(path.join(home, ".SSH")).catch(() => null)) assert.equal(await resolve("~/.SSH/new_key"), denied);
});
