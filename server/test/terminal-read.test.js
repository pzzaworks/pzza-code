import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { redactTerminalOutput } from "../lib/terminal-redaction.js";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const built = await build({ entryPoints: ["src/appControlTerminal.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { createTerminalAppController } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const read = (lines, args = {}) => createTerminalAppController({ state: () => ({ connected: true }), lines: async () => lines }).execute("terminal_read_output", args);

const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
const end = ["-----END", "PRIVATE KEY-----"].join(" ");

test("a read gives the newest lines, and says which ones of the history they are", async () => {
  const lines = Array.from({ length: 500 }, (_, index) => `line ${index}`);
  const newest = await read(lines);
  assert.deepEqual([newest.startLine, newest.nextLine, newest.totalLines], [400, 500, 500]);
  assert.match(newest.text, /^line 400\n[^]*\nline 499$/);
  assert.equal((await read(lines, { startLine: 3, lines: 2 })).text, "line 3\nline 4");
  await assert.rejects(read(lines, { startLine: 501 }), /outside/);
  assert.equal((await read([])).text, "");
});

test("of a very large history the newest part is read instead of nothing", async () => {
  const lines = Array.from({ length: 10_000 }, (_, index) => `${index} ${"wide ".repeat(120)}`);
  const newest = await read(lines, { lines: 1 });
  assert.match(newest.text, /^9999 wide/);
  const early = await read(lines, { startLine: 0, lines: 1 });
  assert.ok(early.startLine > 0);
  assert.ok(early.text.startsWith(`${early.startLine} wide`), "the line number given is the line read");
});

test("a private key is masked to its end, and one whose end is missing does not hide all that follows", () => {
  const whole = redactTerminalOutput(["before", begin, "short", end, "after"].join("\n")).text.split("\n");
  assert.deepEqual(whole, ["before", "[REDACTED]", "[REDACTED]", "[REDACTED]", "after"]);
  const cut = redactTerminalOutput([begin, ...Array.from({ length: 400 }, (_, index) => `row ${index}`)].join("\n")).text.split("\n");
  assert.equal(cut.length, 401);
  assert.equal(cut[200], "[REDACTED]");
  assert.equal(cut.at(-1), "row 399");
});
