import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { browserOnHere } from "../lib/agent-browser.js";
import { bringBack, filesNamedIn, portablePaths, readBotFiles, sizesOf, takeAlong } from "../lib/bot-files.js";

const HOME = "/Users/dev";

test("files to take along are kept under the home folder, each once", () => {
  assert.deepEqual(readBotFiles(undefined, HOME), []);
  assert.deepEqual(readBotFiles(["/Users/dev/Projects/app/", "~/Projects/app/drafts", "~/Notes//today.md", "~/Notes/today.md"], HOME), ["~/Projects/app", "~/Notes/today.md"]);
  for (const bad of ["~", "~/", "/Users/dev", "/Users/dev/", "/etc/passwd", "/Users/developer/x", "~/a/../..", "~/a/../../b", "~/.ssh", "~/.config/app", "~/./.ssh", "notes", "", 3, "~/a\nb"]) {
    assert.throws(() => readBotFiles([bad], HOME), (error) => error.status === 400, String(bad));
  }
  assert.throws(() => readBotFiles(Array.from({ length: 21 }, (_, at) => `~/f${at}`), HOME), /at most 20/);
});

test("a text names this home folder as ~, and nothing that only looks like it", () => {
  assert.equal(portablePaths("Read /Users/dev/a.md, then '/Users/dev/b c' in /Users/dev.", HOME), "Read ~/a.md, then '~/b c' in /Users/dev.");
  assert.equal(portablePaths("/Users/developer/a /Volumes/Users/dev/a", HOME), "/Users/developer/a /Volumes/Users/dev/a");
});

test("the files a text names are offered when they are there", (t) => {
  const home = folder(t);
  fs.mkdirSync(path.join(home, "Projects/app/drafts"), { recursive: true });
  fs.mkdirSync(path.join(home, ".ssh"));
  fs.writeFileSync(path.join(home, "Projects/app/rules.md"), "x");
  assert.deepEqual(filesNamedIn(`Read ${home}/Projects/app/rules.md. D = ~/Projects/app/drafts, E = D/x. Not ~/Projects/gone or ~/.ssh or https://example.com/~/Projects/app`, home), ["~/Projects/app/rules.md", "~/Projects/app/drafts"]);
});

function folder(t) {
  const made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pzza-files-")));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}

/** Two home folders, with an ssh between them that only changes into the other one. */
function twoDevices(t) {
  const root = folder(t);
  const home = path.join(root, "here"), there = path.join(root, "there"), bin = path.join(root, "bin"), kept = path.join(root, "kept");
  for (const made of [home, there, bin]) fs.mkdirSync(made);
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh
while [ $# -gt 0 ]; do case $1 in -o) shift 2 ;; --) shift ;; *) break ;; esac; done
shift
cd "${there}" && HOME="${there}" exec sh -c "$*"
`, { mode: 0o755 });
  const start = (command, args, options) => spawn(command, args, { ...options, env: { ...options.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
  const write = (base, file, text, at) => {
    const full = path.join(base, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    if (at) fs.utimesSync(full, at, at);
  };
  const read = (base, file) => { try { return fs.readFileSync(path.join(base, file), "utf8"); } catch { return null; } };
  return { home, there, kept, write, read, options: { home, kept, start } };
}
const hasRsync = process.env.PATH.split(":").some(dir => fs.existsSync(path.join(dir, "rsync")));
const HOUR = 3600;
const settled = () => new Promise(resolve => setTimeout(resolve, 1100));

test("a bot's files go to its device and what it changed comes back", { skip: !hasRsync && "rsync is not installed" }, async (t) => {
  const { home, there, kept, write, read, options } = twoDevices(t);
  const files = ["~/Work it/drafts", "~/notes.md"];
  const old = Date.now() / 1000 - HOUR;
  write(home, "Work it/drafts/it's one.txt", "one", old);
  write(home, "Work it/drafts/deep/two.txt", "two", old);
  write(home, "Work it/drafts/node_modules/big.js", "x", old);
  write(home, "Work it/private.txt", "stays", old);
  write(home, "notes.md", "notes", old);

  assert.equal(await bringBack("box", "bot", files, options), 0, "nothing was ever copied there");
  await takeAlong("box", "bot", files, options);
  assert.deepEqual(["Work it/drafts/it's one.txt", "Work it/drafts/deep/two.txt", "notes.md", "Work it/drafts/node_modules/big.js", "Work it/private.txt"].map(file => read(there, file)), ["one", "two", "notes", null, null]);

  await settled();
  write(there, "Work it/drafts/deep/two.txt", "two, better");
  // A copy that kept its old time is a change too.
  write(there, "Work it/drafts/moved in.txt", "old but new here", old - HOUR);
  write(there, "Work it/other.txt", "not among its files");
  assert.equal(await bringBack("box", "bot", files, options), 2);
  assert.deepEqual([read(home, "Work it/drafts/deep/two.txt"), read(home, "Work it/drafts/moved in.txt"), read(home, "Work it/other.txt")], ["two, better", "old but new here", null]);
  const [day] = fs.readdirSync(path.join(kept, "bot"));
  assert.equal(read(path.join(kept, "bot", day), "Work it/drafts/deep/two.txt"), "two", "the version it replaced is kept");

  // Newer here wins over a change there, in both directions.
  write(there, "notes.md", "notes from there", Date.now() / 1000 - 60);
  write(home, "notes.md", "notes from here");
  await takeAlong("box", "bot", files, options);
  assert.deepEqual([read(home, "notes.md"), read(there, "notes.md")], ["notes from here", "notes from here"]);

  fs.mkdirSync(path.join(kept, "bot", "2020-01-01"));
  await settled();
  write(there, "notes.md", "again");
  await bringBack("box", "bot", files, options);
  assert.equal(fs.existsSync(path.join(kept, "bot", "2020-01-01")), false, "replaced versions are not kept for ever");
  assert.equal(read(home, "notes.md"), "again");
  await assert.rejects(takeAlong("box", "bot", ["~/gone"], options), /no longer on this device/);
  assert.equal((await sizesOf(["~/notes.md", "~/gone"], options)).map(({ kb }) => kb === null).join(), "false,true");
});

test("a copy that is stopped or refused says so", { skip: !hasRsync && "rsync is not installed" }, async (t) => {
  const { home, write, options } = twoDevices(t);
  write(home, "notes.md", "notes");
  const control = new AbortController();
  control.abort();
  await assert.rejects(takeAlong("box", "bot", ["~/notes.md"], { ...options, signal: control.signal }), { name: "AbortError" });
  const refuse = (command, args, opts) => (command === "ssh" ? options.start("sh", ["-c", "exit 255"], opts) : options.start(command, args, opts));
  await assert.rejects(bringBack("box", "bot", ["~/notes.md"], { ...options, start: refuse }), /does not answer/);
});

test("the browser choice of this device is read from any of its accounts", (t) => {
  const home = folder(t);
  assert.equal(browserOnHere(home), false);
  fs.writeFileSync(path.join(home, ".claude.json"), "not json");
  fs.mkdirSync(path.join(home, ".claude-two"));
  fs.writeFileSync(path.join(home, ".claude-two/.claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: false }));
  assert.equal(browserOnHere(home), false);
  fs.writeFileSync(path.join(home, ".claude-two/.claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: true }));
  assert.equal(browserOnHere(home), true);
});
