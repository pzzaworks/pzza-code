import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/tasks/lineAgents.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { lineAgent, moveLineAgents, pickLineAgent, taskLines } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const main = { id: "claude", mode: "default" }, other = { id: "codex", mode: "auto" };

test("a picked agent stays with its line when lines come and go around it", () => {
  const lines = ["a", "b", "c"];
  assert.deepEqual(moveLineAgents({ 1: other }, lines, ["new", "a", "b", "c"]), { 2: other });
  assert.deepEqual(moveLineAgents({ 1: other }, lines, ["b", "c"]), { 0: other });
  assert.deepEqual(moveLineAgents({ 1: other }, lines, ["a", "b", "new", "c"]), { 1: other });
  assert.deepEqual(moveLineAgents({ 1: other }, lines, ["a", "c"]), {}, "a removed line takes its pick along");
  assert.deepEqual(moveLineAgents({ 1: other }, lines, ["a", "b edited", "c"]), { 1: other });
  assert.deepEqual(moveLineAgents({ 1: other }, lines, []), {});
  assert.deepEqual(moveLineAgents({ 0: other }, ["a"], ["a", "b"]), { 0: other });
  assert.deepEqual(taskLines(" a \r\n\n b"), ["a", "b"]);
});

test("another account of the default agent is kept and follows the default's mode", () => {
  const picks = pickLineAgent({}, 0, main, { ...main, account: "/Users/dev/.second" });
  assert.deepEqual(lineAgent(picks, 0, { ...main, mode: "plan" }), { id: "claude", mode: "plan", account: "/Users/dev/.second" });
  assert.deepEqual(pickLineAgent(picks, 0, main, main), {}, "back on the default account");
  const second = { ...main, account: "/Users/dev/.second" };
  assert.deepEqual(lineAgent(pickLineAgent({}, 0, second, main), 0, second), main, "the default account where every task has another");
});

test("choosing the default agent again follows it from then on", () => {
  const picks = pickLineAgent({}, 1, main, other);
  assert.deepEqual(lineAgent(picks, 1, main), other);
  const back = pickLineAgent(picks, 1, main, main);
  assert.deepEqual(back, {});
  assert.deepEqual(lineAgent(back, 1, other), other);
});
