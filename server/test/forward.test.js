// A receiver keeps the source device's ports forwarded over one ssh master.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = await mkdtemp(path.join(os.tmpdir(), "pzza-forward-"));
process.env.PZZA_SERVER_HOST = "source-fixture";
process.env.XDG_CONFIG_HOME = root;
process.env.PATH = `${root}:${process.env.PATH}`;
// Stands in for ssh: `master` exists while a master runs, and every forward is noted.
await writeFile(path.join(root, "ssh"), `#!/bin/sh
cd '${root}'
case "$*" in
  "-O check"*) [ -e master ] ;;
  *"-N -f"*) : > master ;;
  "-O forward"*) echo "$4" >> forwards; [ ! -e refuse ] ;;
  "-O cancel"*) ;;
  *) [ ! -e unreadable ] && echo 127.0.0.1:43117 ;;
esac
`);
await chmod(path.join(root, "ssh"), 0o700);
const { forwardStatus, reconcile, setForwardEnabled } = await import("../lib/forward.js");
test.after(() => rm(root, { recursive: true, force: true }));

const forwards = async () => (await readFile(path.join(root, "forwards"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
async function round(expected) {
  await reconcile();
  for (let attempt = 0; attempt < 50 && await forwards() < expected; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 100));
  return forwards();
}

test("ports are forwarded once, and again after the ssh master was replaced", async () => {
  assert.equal(await round(1), 1);
  assert.deepEqual(forwardStatus().active, [43117]);
  assert.equal(await round(1), 1, "a running master keeps its forwards");
  await rm(path.join(root, "master"));
  assert.equal(await round(2), 2);
});

test("forwards stay while the source device's ports cannot be read", async () => {
  await writeFile(path.join(root, "unreadable"), "");
  assert.equal(await round(2), 2);
  assert.deepEqual(forwardStatus().active, [43117]);
  await rm(path.join(root, "unreadable"));
  assert.equal(await round(2), 2, "nothing was forwarded again");
});

test("a forward ssh refused is not listed as active and is tried again", async () => {
  await rm(path.join(root, "master"));
  await writeFile(path.join(root, "refuse"), "");
  assert.equal(await round(3), 3);
  assert.deepEqual(forwardStatus().active, []);
  await rm(path.join(root, "refuse"));
  assert.equal(await round(4), 4);
  assert.deepEqual(forwardStatus().active, [43117]);
});

test("forwarding turned off while a round runs stays off", async () => {
  await rm(path.join(root, "master"));
  await reconcile();
  setForwardEnabled(false);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(forwardStatus(), { enabled: false, active: [] });
  assert.equal(await forwards(), 4);
});
