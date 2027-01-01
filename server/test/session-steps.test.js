import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recordReader } from "../lib/agent-conversations.js";
import { checkedSteps, stepsAfter } from "../lib/session-steps.js";
import { stepsBody, validStepsBody } from "../lib/session-steps-query.js";

const tool = (name, input = {}) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } }) + "\n";
const failed = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "no" }] } }) + "\n";
const compacted = JSON.stringify({ type: "user", isCompactSummary: true, message: { content: "So far" } }) + "\n";

test("only what an agent did since the last look is told, once", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-steps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "record.jsonl"), read = recordReader("claude");
  fs.writeFileSync(file, tool("Edit", { file_path: "/a" }));
  const first = await stepsAfter(file, undefined, read);
  assert.deepEqual(first.steps, [], "what came before is history");
  const next = tool("Bash", { command: "npm test" });
  fs.appendFileSync(file, tool("Read", { file_path: "/a" }) + failed + tool("Task", { description: "look" }) + tool("TodoWrite", { todos: [] }) + compacted + next.slice(0, 20));
  const second = await stepsAfter(file, first.cursor, read);
  assert.deepEqual(second.steps, ["look", "slip", "helper", "pack"]);
  assert.deepEqual((await stepsAfter(file, second.cursor, read)).steps, [], "a half written line waits");
  fs.appendFileSync(file, next.slice(20));
  assert.deepEqual((await stepsAfter(file, second.cursor, read)).steps, ["run"]);
  const other = path.join(dir, "other.jsonl");
  fs.writeFileSync(other, tool("Edit") + tool("Edit"));
  assert.deepEqual((await stepsAfter(other, second.cursor, read)).steps, [], "another conversation starts at its end");
  assert.equal(await stepsAfter(path.join(dir, "gone"), undefined, read), null);
});

test("Codex steps are read from its own records", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-steps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rollout.jsonl"), read = recordReader("codex");
  fs.writeFileSync(file, "");
  const { cursor } = await stepsAfter(file, undefined, read);
  const call = (name, input) => JSON.stringify({ type: "response_item", payload: { type: "function_call", name, arguments: JSON.stringify(input) } }) + "\n";
  fs.appendFileSync(file, call("exec_command", { cmd: "ls" }) + call("apply_patch", { input: "*** Update File: a.ts\n" }));
  assert.deepEqual((await stepsAfter(file, cursor, read)).steps, ["run", "edit"]);
  assert.equal(recordReader("goose"), undefined);
});

test("requests have one form, and a device's answer is not trusted", () => {
  const body = { of: [{ session: "api", window: 1, after: "0123456789ab:42" }, { session: "web" }] };
  assert.deepEqual(stepsBody(body), body);
  assert.equal(validStepsBody(body), true);
  assert.equal(validStepsBody({ ...body, host: "elsewhere" }), false);
  for (const of of [undefined, [], [{}], [{ session: "a", after: "../../etc" }], Array.from({ length: 33 }, () => ({ session: "a" }))]) assert.throws(() => stepsBody({ of }));
  assert.deepEqual(checkedSteps({ steps: [{ cursor: "0123456789ab:1", steps: ["edit", "<b>"], path: "/x" }, { cursor: 4 }] }, 3), { steps: [{ cursor: "0123456789ab:1", steps: ["edit"] }, null, null] });
});
