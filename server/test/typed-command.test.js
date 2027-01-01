import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TYPED_LINE_MAX, fitsTypedLine, typedFileScript } from "../lib/typed-command.js";
import { shQuote } from "../lib/shell.js";

const has = (program) => { try { return execFileSync("/bin/sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).trim(); } catch { return ""; } };
const TMUX = has("tmux");

test("a command is measured in bytes", () => {
  assert.ok(fitsTypedLine("x".repeat(TYPED_LINE_MAX)));
  assert.ok(!fitsTypedLine("ş".repeat(TYPED_LINE_MAX / 2 + 1)));
});

for (const shell of ["/bin/zsh", "/bin/bash"]) test(`a command longer than a terminal line runs whole in a starting ${path.basename(shell)}`, { skip: !TMUX || !existsSync(shell) ? "tmux or the shell is not installed" : false }, async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pzza-type-")));
  const home = path.join(root, "home"), temporary = path.join(root, "t"), socket = path.join(root, "s");
  mkdirSync(home); mkdirSync(temporary);
  // A shell slow to start: what is typed meanwhile waits in the terminal.
  for (const file of [".zshrc", ".bash_profile"]) writeFileSync(path.join(home, file), "sleep 1\n");
  const env = { PATH: `${path.dirname(TMUX)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMPDIR: `${temporary}/`, SHELL: shell, TERM: "xterm-256color", LANG: "C" };
  const tmux = (...args) => execFileSync(TMUX, ["-S", socket, ...args], { env, timeout: 10000 });
  t.after(() => { try { tmux("kill-server"); } catch { /* gone already */ } rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  tmux("-f", "/dev/null", "new-session", "-d", "-s", "bot one", "-x", "80", "-y", "24", "-c", home);
  const text = `it's $HOME "quoted" \\ ${"long order ".repeat(900)}end`;
  const command = `printf %s ${shQuote(text)} > out.part && mv out.part out`;
  assert.ok(command.length > 9000);
  await new Promise((resolve, reject) => {
    const child = execFile("/bin/sh", ["-c", typedFileScript(["-S", socket]), "pzza-command", "=bot one:"], { env, timeout: 10000 }, (error) => (error ? reject(error) : resolve()));
    child.stdin.end(command);
  });
  const out = path.join(home, "out");
  for (let turn = 0; turn < 150 && !existsSync(out); turn++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(readFileSync(out, "utf8"), text);
  assert.deepEqual(readdirSync(temporary).filter(name => name.startsWith("pzza-command")), [], "the file is gone");
});
