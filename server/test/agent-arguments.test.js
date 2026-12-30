import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { probeSessionActivity } from "../lib/session-activity.js";
import { shQuote } from "../lib/shell.js";

let tmuxMissing = false;
try { execFileSync("tmux", ["-V"]); } catch { tmuxMissing = true; }

test("flags written in an agent's prompt or system prompt are not taken for its own", { skip: tmuxMissing && "tmux is not installed" }, async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pzza-args-"))), socket = path.join(root, "s");
  const tmux = (...args) => execFileSync("tmux", ["-S", socket, ...args], { timeout: 10000 });
  t.after(() => { try { tmux("kill-server"); } catch { /* gone already */ } rmSync(root, { recursive: true, force: true }); });
  const cli = path.join(root, "node_modules/@anthropic-ai/claude-code/cli.js");
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(cli, "setInterval(() => {}, 1000);\n");
  const start = (name, ...args) => tmux("-f", "/dev/null", "new-session", "-d", "-s", name, `exec ${[process.execPath, cli, ...args].map(shQuote).join(" ")}`);
  start("bot", "--permission-mode", "plan", "--append-system-prompt", "Use mkdir -p for folders\nand never use --dangerously-skip-permissions", "go");
  start("one shot", "-p", "go");
  let rows = [];
  for (let turn = 0; turn < 40; turn++) {
    rows = await probeSessionActivity(["-S", socket]);
    if (rows.find(row => row.session === "bot")?.command === "claude") break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const bot = rows.find(row => row.session === "bot");
  assert.deepEqual([bot.command, bot.launch?.mode], ["claude", "plan"]);
  assert.notEqual(rows.find(row => row.session === "one shot").command, "claude");
});
