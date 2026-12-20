import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { MAX_SCROLL_ROWS, PaneModeRequestError, paneScroll, paneScrollCommand, paneScrollRequest, parseScroll } from "../lib/pane-mode.js";

const run = (command, args, options = {}) => promisify(execFile)(command, args, { timeout: 5000, ...options });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("pane scroll requests are validated strictly and commands keep the target literal", () => {
  assert.deepEqual(paneScrollRequest({ name: "work" }), { name: "work", window: undefined, host: undefined, to: undefined });
  assert.deepEqual(paneScrollRequest({ name: "work", window: 1, host: "devbox", to: 0 }), { name: "work", window: 1, host: "devbox", to: 0 });
  assert.deepEqual(paneScrollRequest({ name: "work", to: null }), { name: "work", window: undefined, host: undefined, to: undefined });
  for (const body of [{ name: "a:b" }, { name: "work", to: -1 }, { name: "work", to: 1.5 }, { name: "work", to: "3" }, { name: "work", to: MAX_SCROLL_ROWS + 1 }]) {
    assert.throws(() => paneScrollRequest(body), PaneModeRequestError, JSON.stringify(body));
  }
  assert.equal(
    paneScrollCommand("it's $(touch x)", 3, "devbox", undefined),
    "tmux -u display-message -p -t '=it'\\''s $(touch x):3' '#{history_size}\t#{pane_height}\t#{pane_mode}\t#{scroll_position}\t#{alternate_on}'",
  );
  assert.match(paneScrollCommand("work", undefined, "devbox", 0), /^tmux -u send-keys -X -t '=work:' cancel 2>\/dev\/null; tmux -u display-message /);
  assert.match(paneScrollCommand("work", undefined, "devbox", 12), /^tmux -u copy-mode -t '=work:' \\; send-keys -X -t '=work:' goto-line 12 \\; display-message /);
  assert.deepEqual(parseScroll("281\t20\tcopy-mode\t50\t0\n"), { history: 281, height: 20, position: 50, alternate: false });
  assert.deepEqual(parseScroll("281\t20\t\t\t1\n"), { history: 281, height: 20, position: 0, alternate: true });
  assert.deepEqual(parseScroll("10\t20\tcopy-mode\t50\t0\n"), { history: 10, height: 20, position: 10, alternate: false });
  assert.deepEqual(parseScroll("281\t20\ttree-mode\t\t0\n"), { history: 281, height: 20, position: 0, alternate: false });
  for (const bad of ["", "281_20___", "281\t20\tcopy-mode\t1", "a\t20\t\t\t0"]) assert.throws(() => parseScroll(bad), Error, bad);
});

test("the agent scrolls a pane through its history and back to the bottom", { timeout: 20000 }, async (t) => {
  const root = await mkdtemp("/tmp/pzza-pane-scroll-");
  const socket = path.join(root, "s");
  const tmux = (...args) => run("tmux", ["-N", "-S", socket, ...args]);
  const previous = process.env.PZZA_TMUX_SOCKET;
  process.env.PZZA_TMUX_SOCKET = socket;
  t.after(async () => {
    if (previous === undefined) delete process.env.PZZA_TMUX_SOCKET;
    else process.env.PZZA_TMUX_SOCKET = previous;
    await tmux("kill-server").catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await run("tmux", ["-f", "/dev/null", "-S", socket, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24", "/bin/sh"],
    { env: { ...process.env, ENV: "/dev/null", PS1: "$ ", TMUX: "" } });
  await tmux("send-keys", "-t", "=work:", "-l", "i=0; while [ $i -lt 200 ]; do echo row$i; i=$((i+1)); done");
  await tmux("send-keys", "-t", "=work:", "Enter");
  const end = Date.now() + 5000;
  while (!(await tmux("capture-pane", "-p", "-t", "=work:")).stdout.includes("row199")) {
    if (Date.now() > end) throw new Error("The rows never appeared");
    await pause(50);
  }
  const mode = async () => (await tmux("display-message", "-p", "-t", "=work:", "#{pane_mode}")).stdout.trim();

  const start = await paneScroll({ name: "work", host: "" });
  assert.ok(start.history > 150, JSON.stringify(start));
  assert.equal(start.height, 24);
  assert.equal(start.position, 0);
  assert.equal((await paneScroll({ name: "work", host: "", to: 40 })).position, 40);
  assert.equal(await mode(), "copy-mode");
  assert.equal((await paneScroll({ name: "work", host: "" })).position, 40);
  assert.equal((await paneScroll({ name: "work", host: "", to: MAX_SCROLL_ROWS })).position, start.history);
  assert.deepEqual(await paneScroll({ name: "work", host: "", to: 0 }), start);
  assert.equal(await mode(), "");
  // Already at the bottom with no mode: still a plain read.
  assert.deepEqual(await paneScroll({ name: "work", host: "", to: 0 }), start);
  await assert.rejects(paneScroll({ name: "missing", host: "" }));
});
